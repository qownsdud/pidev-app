import path from "node:path";
import { pruneToAstSignatures } from "./astSignaturePruner.ts";

export interface LineRange {
  startLine: number; // 1-based inclusive
  endLine: number;   // 1-based inclusive
}

export interface TargetSliceResult {
  wasSliced: boolean;
  renderedBlock: string;
  originalBytes: number;
  slicedBytes: number;
  savedRatio: number;
  includedRanges: LineRange[];
}

interface CodeChunkBlock {
  name: string;
  startLine: number; // 1-based
  endLine: number;   // 1-based
  text: string;
}

const LARGE_FILE_LINE_THRESHOLD = 240;
const LARGE_FILE_BYTE_THRESHOLD = 9_500;

function extractQueryKeywords(userMessage: string): {
  primaryIdentifiers: string[];
  subKeywords: string[];
  explicitRanges: LineRange[];
} {
  const explicitRanges: LineRange[] = [];
  // Match `L120-L180`, `L120`, `120번 줄`, `:120`
  for (const m of userMessage.matchAll(/(?:\bL|:)(\d{1,5})(?:\s*[-~]\s*L?(\d{1,5}))?\b/gi)) {
    const s = Number(m[1]);
    const e = m[2] ? Number(m[2]) : s;
    if (s >= 1 && e >= s) {
      explicitRanges.push({ startLine: Math.max(1, s - 25), endLine: e + 25 });
    }
  }
  for (const m of userMessage.matchAll(/(\d{1,5})\s*(?:번\s*줄|라인|행)/g)) {
    const ln = Number(m[1]);
    if (ln >= 1) {
      explicitRanges.push({ startLine: Math.max(1, ln - 25), endLine: ln + 25 });
    }
  }

  const rawTokens = userMessage.match(/[A-Za-z_$][A-Za-z0-9_$]{2,}|[가-힣]{2,}/g) || [];
  const stop = new Set([
    "the", "and", "for", "with", "this", "that", "from", "into", "file", "code",
    "function", "class", "method", "const", "export", "import", "return", "async",
    "fix", "bug", "add", "update", "logic",
    "파일", "코드", "함수", "수정", "변경", "추가", "삭제", "해줘", "부분", "에서",
  ]);
  const primary = new Set<string>();
  const subs = new Set<string>();
  for (const t of rawTokens) {
    const low = t.toLowerCase();
    if (!stop.has(low)) primary.add(low);
    for (const sub of t.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[_\s-]+/)) {
      const sl = sub.toLowerCase();
      if (sl.length >= 3 && !stop.has(sl) && sl !== low) subs.add(sl);
    }
  }
  return {
    primaryIdentifiers: Array.from(primary).slice(0, 20),
    subKeywords: Array.from(subs).slice(0, 20),
    explicitRanges,
  };
}

function segmentFileIntoBlocks(lines: string[], ext: string): CodeChunkBlock[] {
  const blocks: CodeChunkBlock[] = [];
  const total = lines.length;
  if (total === 0) return blocks;

  const isBoundary = (line: string, idx: number): string | null => {
    const trimmed = line.trim();
    if (!trimmed) return null;
    if (ext === ".py") {
      const m = line.match(/^(?:async\s+def|def|class)\s+([A-Za-z0-9_]+)/);
      return m ? m[1] : null;
    }
    if (ext === ".html" || ext === ".vue" || ext === ".svelte") {
      const idM = line.match(/\bid=["']([^"']+)["']/);
      if (idM) return idM[1];
      const fnM = line.match(/^\s*(?:async\s+)?function\s+([A-Za-z0-9_$]+)/);
      if (fnM) return fnM[1];
      if (/^\s*<(?:script|style|div\s+class=["']modal)/i.test(line)) return `tag@${idx + 1}`;
      return null;
    }
    // TS / JS / Rust / Go / Java / C++ top-level or 2-space indented method boundaries
    const fnMatch = line.match(
      /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|pub\s+fn|fn|func|struct|impl)\s+([A-Za-z0-9_$]+)/
    );
    if (fnMatch) return fnMatch[1];
    const arrowMatch = line.match(
      /^(?:export\s+)?(?:const|let)\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?\(/
    );
    if (arrowMatch) return arrowMatch[1];
    const methodMatch = line.match(
      /^ {2,4}(?:public\s+|private\s+|protected\s+|static\s+|async\s+)*([A-Za-z0-9_$]+)\s*\([^;]*\{\s*$/
    );
    if (
      methodMatch &&
      !["if", "for", "while", "switch", "catch", "function"].includes(methodMatch[1])
    ) {
      return methodMatch[1];
    }
    return null;
  };

  // Build coarse chunks (~45-90 lines or symbol-bounded) per LongCodeZip Stage-1
  let curStart = 1;
  let curName = "header";
  for (let i = 0; i < total; i++) {
    const bName = isBoundary(lines[i], i);
    const curLen = i + 1 - curStart;
    if ((bName && curLen >= 14) || curLen >= 80) {
      const endLine = i;
      if (endLine >= curStart) {
        blocks.push({
          name: curName,
          startLine: curStart,
          endLine,
          text: lines.slice(curStart - 1, endLine).join("\n"),
        });
      }
      curStart = i + 1;
      curName = bName || `chunk_${curStart}`;
    } else if (bName && curName === "header" && curLen < 14) {
      curName = bName;
    }
  }
  if (curStart <= total) {
    blocks.push({
      name: curName,
      startLine: curStart,
      endLine: total,
      text: lines.slice(curStart - 1).join("\n"),
    });
  }
  return blocks;
}

function mergeLineRanges(ranges: LineRange[], maxLine: number, padLines = 15): LineRange[] {
  if (ranges.length === 0) return [];
  const clamped = ranges
    .map((r) => ({
      startLine: Math.max(1, r.startLine - padLines),
      endLine: Math.min(maxLine, r.endLine + padLines),
    }))
    .sort((a, b) => a.startLine - b.startLine);

  const merged: LineRange[] = [clamped[0]];
  for (let i = 1; i < clamped.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = clamped[i];
    if (cur.startLine <= prev.endLine + 12) {
      prev.endLine = Math.max(prev.endLine, cur.endLine);
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/**
 * Implements `LongCodeZip` (Oct 2025) + `SWE-Pruner` (2026) goal-directed target file slicing:
 * - Small/medium files (<=240 lines & <=9.5KB) remain 100% intact for prefix cache stability.
 * - Large target files (>240 lines) are compressed into:
 *     (A) File-wide AST structural outline (imports, types, signatures)
 *     (B) Exact relevant symbol/function hunk windows (raw clean lines for unified diff accuracy)
 *   reducing 2,500-6,000 line files by 75%-95% while keeping `[NEED_FILES: path:Lstart-Lend]` fallback.
 */
export function sliceLargeTargetFile(
  relPath: string,
  contentLf: string,
  userMessage: string,
  opts: {
    forceFullFile?: boolean;
    requestedRanges?: LineRange[];
    maxWindowBudgetBytes?: number;
  } = {}
): TargetSliceResult {
  const normalized = contentLf.replace(/\r\n?/g, "\n");
  const originalBytes = Buffer.byteLength(normalized, "utf8");
  const lines = normalized.split("\n");
  const totalLines = lines.length;
  const ext = path.extname(relPath).toLowerCase();
  const lang = ext.replace(/^\./, "") || "text";
  const backticks = normalized.includes("```") ? "````" : "```";

  if (
    opts.forceFullFile ||
    (totalLines <= LARGE_FILE_LINE_THRESHOLD && originalBytes <= LARGE_FILE_BYTE_THRESHOLD)
  ) {
    const body = normalized.endsWith("\n") ? normalized : normalized + "\n";
    const renderedBlock = `### File: \`${relPath}\`\n${backticks}${lang}\n${body}${backticks}`;
    return {
      wasSliced: false,
      renderedBlock,
      originalBytes,
      slicedBytes: Buffer.byteLength(renderedBlock, "utf8"),
      savedRatio: 0,
      includedRanges: [{ startLine: 1, endLine: totalLines }],
    };
  }

  const { primaryIdentifiers, subKeywords, explicitRanges } = extractQueryKeywords(userMessage);
  const blocks = segmentFileIntoBlocks(lines, ext);
  const selectedRawRanges: LineRange[] = [
    ...(opts.requestedRanges || []),
    ...explicitRanges,
  ];

  const scored = blocks.map((blk) => {
    let score = 0;
    const nameLow = blk.name.toLowerCase();
    const textLow = blk.text.toLowerCase();
    for (const id of primaryIdentifiers) {
      if (nameLow === id) score += 500;
      else if (nameLow.includes(id)) score += 240;
      if (textLow.includes(id)) score += 110;
    }
    for (const sub of subKeywords) {
      if (nameLow.includes(sub)) score += 25;
      else if (textLow.includes(sub)) score += 10;
    }
    return { blk, score };
  });

  scored.sort((a, b) => b.score - a.score || a.blk.startLine - b.blk.startLine);

  const topScore = scored[0]?.score ?? 0;
  const minThreshold = topScore > 0 ? Math.max(30, Math.floor(topScore * 0.4)) : 1;

  const windowBudget = opts.maxWindowBudgetBytes ?? 14_000;
  let accBytes = 0;
  let pickedCount = 0;

  // Always include top-of-file imports/constants header (lines 1..min(30, totalLines))
  selectedRawRanges.push({ startLine: 1, endLine: Math.min(30, totalLines) });

  for (const item of scored) {
    if (accBytes >= windowBudget || pickedCount >= 4) break;
    if (item.score < minThreshold) break;
    selectedRawRanges.push({
      startLine: item.blk.startLine,
      endLine: item.blk.endLine,
    });
    accBytes += Buffer.byteLength(item.blk.text, "utf8");
    pickedCount++;
  }

  const mergedRanges = mergeLineRanges(selectedRawRanges, totalLines, 14);
  const coveredLines = mergedRanges.reduce((s, r) => s + (r.endLine - r.startLine + 1), 0);

  // If slices cover >= 72% of the file anyway, send full file rather than adding outline overhead
  if (coveredLines >= totalLines * 0.72) {
    const body = normalized.endsWith("\n") ? normalized : normalized + "\n";
    const renderedBlock = `### File: \`${relPath}\`\n${backticks}${lang}\n${body}${backticks}`;
    return {
      wasSliced: false,
      renderedBlock,
      originalBytes,
      slicedBytes: Buffer.byteLength(renderedBlock, "utf8"),
      savedRatio: 0,
      includedRanges: [{ startLine: 1, endLine: totalLines }],
    };
  }

  const astOutline = pruneToAstSignatures(relPath, normalized);
  const rangeSnippets = mergedRanges.map((r) => {
    const sliceText = lines.slice(r.startLine - 1, r.endLine).join("\n");
    return `#### Excerpt \`${relPath}\` (Lines ${r.startLine}-${r.endLine} of ${totalLines})\n${backticks}${lang}\n${sliceText}\n${backticks}`;
  });

  const outlineCap =
    astOutline.outline.length > 3500
      ? astOutline.outline.slice(0, 3500) + "\n/* ... outline truncated ... */"
      : astOutline.outline;

  const parts = [
    `### Target File (Smart-Sliced: ${coveredLines}/${totalLines} lines): \`${relPath}\``,
    outlineCap ? `#### Structural Map of \`${relPath}\`\n\`\`\`${lang}\n${outlineCap}\n\`\`\`` : "",
    ...rangeSnippets,
    `*(Need other lines of \`${relPath}\`? Output \`[NEED_FILES: ${relPath}:Lstart-Lend]\` or \`[NEED_FILES: ${relPath}]\`.)*`,
  ].filter(Boolean);

  const renderedBlock = parts.join("\n\n");
  const slicedBytes = Buffer.byteLength(renderedBlock, "utf8");
  const savedRatio =
    originalBytes > 0
      ? Math.max(0, Math.round(((originalBytes - slicedBytes) / originalBytes) * 100))
      : 0;

  return {
    wasSliced: true,
    renderedBlock,
    originalBytes,
    slicedBytes,
    savedRatio,
    includedRanges: mergedRanges,
  };
}
