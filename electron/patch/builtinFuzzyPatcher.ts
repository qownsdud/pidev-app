import {
  type NormalizedFilePatch,
  type SearchReplaceBlock,
  type UnifiedDiffHunk,
  type UnifiedDiffHunkLine,
  isWildcardEllipsisText,
  toLf,
} from "./patchNormalizer.ts";

interface SubHunk {
  expectedLine: number;
  lines: Array<{ kind: "context" | "add" | "del"; content: string }>;
  hasEdits: boolean;
}

interface MatchCandidate {
  startIdx: number;
  mode: "exact" | "trimmed" | "fuzzy";
  score: number;
}

function splitLinesPreservingTrailingState(contentLf: string): {
  lines: string[];
  hadTrailingNewline: boolean;
} {
  if (contentLf.length === 0) {
    return { lines: [], hadTrailingNewline: false };
  }
  const hadTrailingNewline = contentLf.endsWith("\n");
  const core = hadTrailingNewline ? contentLf.slice(0, -1) : contentLf;
  return {
    lines: core.length === 0 ? [""] : core.split("\n"),
    hadTrailingNewline,
  };
}

function joinLinesWithTrailingState(lines: string[], hadTrailingNewline: boolean): string {
  if (lines.length === 0) return "";
  const joined = lines.join("\n");
  return hadTrailingNewline ? joined + "\n" : joined;
}

function measureIndent(line: string, tabWidth = 4): {
  cols: number;
  usesTabs: boolean;
  rawPrefix: string;
} {
  let cols = 0;
  let usesTabs = false;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === " ") {
      cols += 1;
      i++;
    } else if (ch === "\t") {
      cols += tabWidth;
      usesTabs = true;
      i++;
    } else {
      break;
    }
  }
  return { cols, usesTabs, rawPrefix: line.slice(0, i) };
}

function buildIndentPrefix(cols: number, useTabs: boolean, tabWidth = 4): string {
  const safeCols = Math.max(0, Math.round(cols));
  if (!useTabs) return " ".repeat(safeCols);
  const tabs = Math.floor(safeCols / tabWidth);
  const rem = safeCols % tabWidth;
  return "\t".repeat(tabs) + " ".repeat(rem);
}

function computeLineSimilarity(a: string, b: string): number {
  const ta = a.trim();
  const tb = b.trim();
  if (ta === tb) return 1.0;
  if (!ta || !tb) return 0.0;

  // Bigram Sorensen-Dice coefficient
  if (ta.length < 2 || tb.length < 2) return ta === tb ? 1 : 0;
  const bigramsA = new Map<string, number>();
  for (let i = 0; i < ta.length - 1; i++) {
    const bg = ta.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) || 0) + 1);
  }
  let inter = 0;
  for (let i = 0; i < tb.length - 1; i++) {
    const bg = tb.slice(i, i + 2);
    const cnt = bigramsA.get(bg) || 0;
    if (cnt > 0) {
      inter++;
      bigramsA.set(bg, cnt - 1);
    }
  }
  return (2 * inter) / (ta.length - 1 + (tb.length - 1));
}

function findPatternMatch(
  fileLines: string[],
  patternLines: string[],
  opts: {
    minStartIdx?: number;
    maxEndIdx?: number;
    expectedIdx?: number;
    strictDeletedMask?: boolean[];
  } = {}
): MatchCandidate | null {
  const m = patternLines.length;
  if (m === 0) {
    return { startIdx: Math.max(0, opts.minStartIdx ?? 0), mode: "exact", score: 1 };
  }

  const minStart = Math.max(0, opts.minStartIdx ?? 0);
  const maxEnd = Math.min(fileLines.length, opts.maxEndIdx ?? fileLines.length);
  const maxStart = maxEnd - m;
  if (maxStart < minStart) return null;

  const expected = Math.max(minStart, Math.min(maxStart, opts.expectedIdx ?? minStart));

  // (a) Pass 1: Exact match
  let bestExact: number | null = null;
  let bestExactDist = Number.POSITIVE_INFINITY;
  for (let i = minStart; i <= maxStart; i++) {
    let ok = true;
    for (let j = 0; j < m; j++) {
      if (fileLines[i + j] !== patternLines[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const dist = Math.abs(i - expected);
      if (dist < bestExactDist) {
        bestExactDist = dist;
        bestExact = i;
      }
    }
  }
  if (bestExact !== null) {
    return { startIdx: bestExact, mode: "exact", score: 1 };
  }

  // (b) Pass 2: Trimmed / Indentation-insensitive match
  const trimmedPattern = patternLines.map((l) => l.trim());
  const hasNonEmpty = trimmedPattern.some((l) => l.length > 0);
  if (hasNonEmpty) {
    let bestTrimmed: number | null = null;
    let bestTrimmedDist = Number.POSITIVE_INFINITY;
    for (let i = minStart; i <= maxStart; i++) {
      let ok = true;
      for (let j = 0; j < m; j++) {
        if (fileLines[i + j].trim() !== trimmedPattern[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const dist = Math.abs(i - expected);
        if (dist < bestTrimmedDist) {
          bestTrimmedDist = dist;
          bestTrimmed = i;
        }
      }
    }
    if (bestTrimmed !== null) {
      return { startIdx: bestTrimmed, mode: "trimmed", score: 0.96 };
    }
  }

  // (c) Pass 3: Fuzzy context similarity match (deleted lines must match >= 0.92, overall >= 0.80)
  if (m >= 2) {
    let bestFuzzyIdx: number | null = null;
    let bestFuzzyScore = 0;
    let secondBestScore = 0;

    for (let i = minStart; i <= maxStart; i++) {
      let sum = 0;
      let valid = true;
      for (let j = 0; j < m; j++) {
        const sim = computeLineSimilarity(fileLines[i + j], patternLines[j]);
        if (opts.strictDeletedMask?.[j] && sim < 0.92) {
          valid = false;
          break;
        }
        sum += sim;
      }
      if (!valid) continue;
      const avg = sum / m;
      // Tiny proximity tie-breaker
      const proxBonus = Math.max(0, 0.01 * (1 - Math.abs(i - expected) / Math.max(1, fileLines.length)));
      const totalScore = avg + proxBonus;
      if (avg >= 0.80) {
        if (totalScore > bestFuzzyScore) {
          secondBestScore = bestFuzzyScore;
          bestFuzzyScore = totalScore;
          bestFuzzyIdx = i;
        } else if (totalScore > secondBestScore) {
          secondBestScore = totalScore;
        }
      }
    }

    if (bestFuzzyIdx !== null && bestFuzzyScore - secondBestScore >= 0.005) {
      return { startIdx: bestFuzzyIdx, mode: "fuzzy", score: bestFuzzyScore };
    }
  }

  return null;
}

function realignReplacementIndentation(
  matchedFileSlice: string[],
  oldPatternLines: string[],
  newReplacementLines: string[],
  matchMode: "exact" | "trimmed" | "fuzzy"
): string[] {
  if (matchMode === "exact" || newReplacementLines.length === 0) {
    return newReplacementLines;
  }

  const pairs: Array<{ fileCols: number; patchCols: number; usesTabs: boolean }> = [];
  for (let i = 0; i < Math.min(matchedFileSlice.length, oldPatternLines.length); i++) {
    if (!matchedFileSlice[i].trim() || !oldPatternLines[i].trim()) continue;
    const fm = measureIndent(matchedFileSlice[i]);
    const pm = measureIndent(oldPatternLines[i]);
    pairs.push({ fileCols: fm.cols, patchCols: pm.cols, usesTabs: fm.usesTabs });
  }

  if (pairs.length === 0) {
    return newReplacementLines;
  }

  const minFileCols = Math.min(...pairs.map((p) => p.fileCols));
  const minPatchCols = Math.min(...pairs.map((p) => p.patchCols));
  const useTabs = pairs.some((p) => p.usesTabs);

  let scale = 1;
  for (const p of pairs) {
    const fileRel = p.fileCols - minFileCols;
    const patchRel = p.patchCols - minPatchCols;
    if (fileRel > 0 && patchRel > 0) {
      const ratio = fileRel / patchRel;
      if (ratio >= 0.5 && ratio <= 4) {
        scale = ratio;
        break;
      }
    }
  }

  if (minFileCols === minPatchCols && scale === 1) {
    return newReplacementLines;
  }

  return newReplacementLines.map((line) => {
    if (!line.trim()) return "";
    const m = measureIndent(line);
    const relCols = m.cols - minPatchCols;
    const targetCols = Math.max(0, minFileCols + Math.round(relCols * scale));
    const stripped = line.slice(m.rawPrefix.length);
    return buildIndentPrefix(targetCols, useTabs) + stripped;
  });
}

function splitUnifiedHunkByEllipsis(hunk: UnifiedDiffHunk): SubHunk[] {
  const segments: Array<Array<{ kind: "context" | "add" | "del"; content: string }>> = [];
  let current: Array<{ kind: "context" | "add" | "del"; content: string }> = [];

  for (const ln of hunk.lines) {
    if (ln.kind === "ellipsis") {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
    } else {
      current.push({ kind: ln.kind, content: ln.content });
    }
  }
  if (current.length > 0) {
    segments.push(current);
  }

  let runningLine = Math.max(1, hunk.oldStart);
  return segments.map((seg) => {
    const sub: SubHunk = {
      expectedLine: runningLine,
      lines: seg,
      hasEdits: seg.some((l) => l.kind === "add" || l.kind === "del"),
    };
    const oldConsumed = seg.filter((l) => l.kind !== "add").length;
    runningLine += oldConsumed + 3;
    return sub;
  });
}

function applyUnifiedHunkToLines(
  fileLines: string[],
  hunk: UnifiedDiffHunk,
  minCursorIdx: number
): { ok: boolean; nextLines: string[]; nextCursor: number; error?: string } {
  const subHunks = splitUnifiedHunkByEllipsis(hunk);
  if (subHunks.length === 0) {
    return { ok: true, nextLines: fileLines, nextCursor: minCursorIdx };
  }

  let working = [...fileLines];
  let cursor = minCursorIdx;

  // Pre-resolve context-only lower anchors when an edit sub-hunk sits between upper & lower `...` anchors
  for (let sIdx = 0; sIdx < subHunks.length; sIdx++) {
    const sub = subHunks[sIdx];

    if (!sub.hasEdits) {
      // Pure context anchor before/after `...`: advance cursor past this anchor
      const anchorLines = sub.lines.map((l) => l.content);
      const anchorMatch = findPatternMatch(working, anchorLines, {
        minStartIdx: cursor,
        expectedIdx: sub.expectedLine - 1,
      });
      if (!anchorMatch) {
        return {
          ok: false,
          nextLines: fileLines,
          nextCursor: minCursorIdx,
          error: `생략(...) 앵커 컨텍스트를 찾지 못했습니다: "${anchorLines[0] || ""}"`,
        };
      }
      cursor = anchorMatch.startIdx + anchorLines.length;
      continue;
    }

    // Check if immediately followed by a pure context lower-bound anchor
    let maxEndIdx = working.length;
    if (sIdx + 1 < subHunks.length && !subHunks[sIdx + 1].hasEdits) {
      const nextAnchor = subHunks[sIdx + 1].lines.map((l) => l.content);
      const lowerMatch = findPatternMatch(working, nextAnchor, {
        minStartIdx: cursor,
        expectedIdx: subHunks[sIdx + 1].expectedLine - 1,
      });
      if (lowerMatch) {
        maxEndIdx = lowerMatch.startIdx;
      }
    }

    // Build old pattern & replacement sequence for this sub-hunk.
    // Note: within a contiguous sub-hunk, preserve untouched lines correctly even when fuzzy matched.
    const oldPattern: string[] = [];
    const strictMask: boolean[] = [];
    for (const ln of sub.lines) {
      if (ln.kind === "context" || ln.kind === "del") {
        oldPattern.push(ln.content);
        strictMask.push(ln.kind === "del");
      }
    }

    if (oldPattern.length === 0) {
      // Pure insertion hunk (e.g. empty file or @@ -0,0 +1,N @@)
      const insertAt = Math.min(working.length, Math.max(cursor, sub.expectedLine - 1));
      const added = sub.lines.filter((l) => l.kind === "add").map((l) => l.content);
      working.splice(insertAt, 0, ...added);
      cursor = insertAt + added.length;
      continue;
    }

    const match = findPatternMatch(working, oldPattern, {
      minStartIdx: 0, // Allow out-of-order hunk line numbers if needed, preferring >= cursor via expectedIdx
      maxEndIdx: maxEndIdx >= oldPattern.length ? maxEndIdx : working.length,
      expectedIdx: Math.max(cursor, sub.expectedLine - 1),
      strictDeletedMask: strictMask,
    });

    // If subHunks has multiple segments (from `...`), enforce monotonic order (>= cursor)
    const effectiveMatch =
      subHunks.length > 1 && match && match.startIdx < cursor
        ? findPatternMatch(working, oldPattern, {
            minStartIdx: cursor,
            maxEndIdx,
            expectedIdx: Math.max(cursor, sub.expectedLine - 1),
            strictDeletedMask: strictMask,
          })
        : match;

    if (!effectiveMatch) {
      return {
        ok: false,
        nextLines: fileLines,
        nextCursor: minCursorIdx,
        error: `헝크 매칭 실패 (${hunk.header})`,
      };
    }

    const matchedSlice = working.slice(
      effectiveMatch.startIdx,
      effectiveMatch.startIdx + oldPattern.length
    );

    // Construct raw replacement lines while keeping actual file context lines intact!
    const rawReplacement: string[] = [];
    let oldCursor = 0;
    const addedMask: boolean[] = [];
    for (const ln of sub.lines) {
      if (ln.kind === "context") {
        // Keep the file's actual context line (preserves file's original indentation & minor comments!)
        rawReplacement.push(matchedSlice[oldCursor]);
        addedMask.push(false);
        oldCursor++;
      } else if (ln.kind === "del") {
        oldCursor++;
      } else if (ln.kind === "add") {
        rawReplacement.push(ln.content);
        addedMask.push(true);
      }
    }

    // Realign indentation ONLY on newly added lines (`addedMask[k] === true`)
    const alignedAll = realignReplacementIndentation(
      matchedSlice,
      oldPattern,
      rawReplacement,
      effectiveMatch.mode
    );
    const finalReplacement = rawReplacement.map((origLine, idx) =>
      addedMask[idx] ? alignedAll[idx] : origLine
    );

    working.splice(effectiveMatch.startIdx, oldPattern.length, ...finalReplacement);
    cursor = effectiveMatch.startIdx + finalReplacement.length;
  }

  return { ok: true, nextLines: working, nextCursor: cursor };
}

function splitLinesByEllipsis(lines: string[]): string[][] {
  const segments: string[][] = [];
  let cur: string[] = [];
  for (const ln of lines) {
    if (isWildcardEllipsisText(ln.trim())) {
      segments.push(cur);
      cur = [];
    } else {
      cur.push(ln);
    }
  }
  segments.push(cur);
  return segments;
}

function applySearchReplaceBlockToLines(
  fileLines: string[],
  block: SearchReplaceBlock
): { ok: boolean; nextLines: string[]; error?: string } {
  const searchSegs = splitLinesByEllipsis(block.searchLines);
  const replaceSegs = splitLinesByEllipsis(block.replaceLines);

  // Case 1: Paired wildcard ellipsis in both SEARCH and REPLACE (skips middle code while updating anchors!)
  if (searchSegs.length > 1 && searchSegs.length === replaceSegs.length) {
    let working = [...fileLines];
    let cursor = 0;
    for (let i = 0; i < searchSegs.length; i++) {
      const sSeg = searchSegs[i];
      const rSeg = replaceSegs[i];
      if (sSeg.length === 0) continue;
      const match = findPatternMatch(working, sSeg, {
        minStartIdx: cursor,
        expectedIdx: cursor,
      });
      if (!match) {
        return {
          ok: false,
          nextLines: fileLines,
          error: `SEARCH/REPLACE 생략 구간 #${i + 1} 매칭 실패`,
        };
      }
      const matchedSlice = working.slice(match.startIdx, match.startIdx + sSeg.length);
      const aligned = realignReplacementIndentation(matchedSlice, sSeg, rSeg, match.mode);
      working.splice(match.startIdx, sSeg.length, ...aligned);
      cursor = match.startIdx + aligned.length;
    }
    return { ok: true, nextLines: working };
  }

  // Case 2: Wildcard ellipsis in SEARCH only (upper anchor ... lower anchor replaced as a whole span)
  if (searchSegs.length === 2 && replaceSegs.length === 1) {
    const [topSeg, botSeg] = searchSegs;
    const topMatch = findPatternMatch(fileLines, topSeg, { minStartIdx: 0 });
    if (!topMatch) {
      return { ok: false, nextLines: fileLines, error: "상단 SEARCH 앵커 매칭 실패" };
    }
    const botMatch = findPatternMatch(fileLines, botSeg, {
      minStartIdx: topMatch.startIdx + topSeg.length,
      expectedIdx: topMatch.startIdx + topSeg.length,
    });
    if (!botMatch) {
      return { ok: false, nextLines: fileLines, error: "하단 SEARCH 앵커 매칭 실패" };
    }
    const spanLen = botMatch.startIdx + botSeg.length - topMatch.startIdx;
    const matchedAnchorSlice = [...fileLines.slice(topMatch.startIdx, topMatch.startIdx + topSeg.length)];
    const aligned = realignReplacementIndentation(
      matchedAnchorSlice,
      topSeg,
      block.replaceLines,
      topMatch.mode
    );
    const working = [...fileLines];
    working.splice(topMatch.startIdx, spanLen, ...aligned);
    return { ok: true, nextLines: working };
  }

  // Case 3: Standard contiguous SEARCH / REPLACE
  const match = findPatternMatch(fileLines, block.searchLines, { minStartIdx: 0 });
  if (!match) {
    return { ok: false, nextLines: fileLines, error: "SEARCH 블록과 일치하는 코드를 찾지 못했습니다." };
  }
  const matchedSlice = fileLines.slice(match.startIdx, match.startIdx + block.searchLines.length);
  const aligned = realignReplacementIndentation(
    matchedSlice,
    block.searchLines,
    block.replaceLines,
    match.mode
  );
  const working = [...fileLines];
  working.splice(match.startIdx, block.searchLines.length, ...aligned);
  return { ok: true, nextLines: working };
}

export function applyBuiltinFuzzyPatch(
  patch: NormalizedFilePatch
): { ok: boolean; contentLf: string; error?: string } {
  if (patch.operation === "delete") {
    return { ok: true, contentLf: "" };
  }

  if (patch.format === "full-file" && patch.fullFileContentLf !== undefined) {
    return { ok: true, contentLf: toLf(patch.fullFileContentLf) };
  }

  if (patch.operation === "create") {
    if (patch.format === "unified-diff") {
      const createdLines: string[] = [];
      for (const hunk of patch.hunks) {
        for (const ln of hunk.lines as UnifiedDiffHunkLine[]) {
          if (ln.kind === "add" || ln.kind === "context") {
            createdLines.push(ln.content);
          }
        }
      }
      const content = createdLines.length > 0 ? createdLines.join("\n") + "\n" : "";
      return { ok: true, contentLf: content };
    }
    if (patch.format === "search-replace" && patch.searchReplaceBlocks.length > 0) {
      const content =
        patch.searchReplaceBlocks.map((b) => b.replaceLines.join("\n")).join("\n") + "\n";
      return { ok: true, contentLf: content };
    }
  }

  if (!patch.originalExisted) {
    return {
      ok: false,
      contentLf: "",
      error: `수정 대상 원본 파일이 존재하지 않습니다: ${patch.relPath}`,
    };
  }

  const { lines: initialLines, hadTrailingNewline } = splitLinesPreservingTrailingState(
    patch.originalContentLf
  );

  if (patch.format === "unified-diff") {
    if (patch.hunks.length === 0) {
      return {
        ok: false,
        contentLf: patch.originalContentLf,
        error: "유효한 @@ diff hunk가 없습니다.",
      };
    }

    let working = initialLines;
    let cursor = 0;
    for (const hunk of patch.hunks) {
      const res = applyUnifiedHunkToLines(working, hunk, cursor);
      if (!res.ok) {
        return {
          ok: false,
          contentLf: patch.originalContentLf,
          error: res.error || "퍼지 헝크 적용 실패",
        };
      }
      working = res.nextLines;
      cursor = res.nextCursor;
    }

    return {
      ok: true,
      contentLf: joinLinesWithTrailingState(working, hadTrailingNewline),
    };
  }

  if (patch.format === "search-replace") {
    let working = initialLines;
    for (const blk of patch.searchReplaceBlocks) {
      const res = applySearchReplaceBlockToLines(working, blk);
      if (!res.ok) {
        return {
          ok: false,
          contentLf: patch.originalContentLf,
          error: res.error || "SEARCH/REPLACE 퍼지 적용 실패",
        };
      }
      working = res.nextLines;
    }
    return {
      ok: true,
      contentLf: joinLinesWithTrailingState(working, hadTrailingNewline),
    };
  }

  return {
    ok: false,
    contentLf: patch.originalContentLf,
    error: "지원되지 않는 패치 형식입니다.",
  };
}
