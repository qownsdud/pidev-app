import fs from "node:fs";
import type { EolStyle } from "../../src/types/pidevBridge.ts";
import { assertInsideWorkspace, detectBufferEol } from "../shared/workspaceStore.ts";

export class PatchSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PatchSecurityError";
  }
}

export interface UnifiedDiffHunkLine {
  kind: "context" | "add" | "del" | "ellipsis";
  content: string;
}

export interface UnifiedDiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header: string;
  lines: UnifiedDiffHunkLine[];
}

export interface SearchReplaceBlock {
  searchLines: string[];
  replaceLines: string[];
}

export interface NormalizedFilePatch {
  relPath: string;
  fullPath: string;
  operation: "modify" | "create" | "delete";
  format: "unified-diff" | "search-replace" | "full-file";
  hunks: UnifiedDiffHunk[];
  searchReplaceBlocks: SearchReplaceBlock[];
  fullFileContentLf?: string;
  rawPatchSnippet: string;
  originalExisted: boolean;
  originalContentLf: string;
  originalEol: EolStyle;
}

export function toLf(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function restoreEol(contentLf: string, eol: EolStyle): string {
  const lf = toLf(contentLf);
  return eol === "CRLF" ? lf.replace(/\n/g, "\r\n") : lf;
}

export function isWildcardEllipsisText(trimmed: string): boolean {
  if (trimmed === "...") return true;
  if (/^(?:\/\/|#|\/\*+|\*|--)\s*\.\.\.(?:\s*existing\s+code\s*\.\.\.|\s*rest\s+of\s+code\s*\.\.\.)?\s*(?:\*\/)?$/i.test(trimmed)) {
    return true;
  }
  return false;
}

function stripDiffPrefixPath(rawHeaderPath: string): string {
  let p = rawHeaderPath.trim().split(/\t/)[0].trim();
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
    p = p.slice(1, -1);
  }
  if (p === "/dev/null" || p === "dev/null") return "/dev/null";
  if (p.startsWith("a/") || p.startsWith("b/")) {
    p = p.slice(2);
  }
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function extractPatchEnvelopeOrFull(rawText: string): string {
  const lf = toLf(rawText);
  const blocks: string[] = [];
  const re = /(?:^|\n)[ \t]*\[PIDEV-PATCH-V1\][ \t]*\n([\s\S]*?)\n[ \t]*\[\/PIDEV-PATCH-V1\](?=[ \t]*(?:\n|$))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(lf)) !== null) {
    blocks.push(m[1]);
  }
  if (blocks.length > 0) {
    return blocks.join("\n\n");
  }
  return lf;
}

interface ExtractedFenceBlock {
  lang: string;
  infoRest: string;
  precedingHeadingPath: string | null;
  body: string;
}

function extractDeindentedCodeFences(textLf: string): ExtractedFenceBlock[] {
  const lines = textLf.split("\n");
  const blocks: ExtractedFenceBlock[] = [];
  let i = 0;

  const findPrecedingPathHint = (fenceLineIdx: number): string | null => {
    for (let k = fenceLineIdx - 1; k >= Math.max(0, fenceLineIdx - 4); k--) {
      const prev = lines[k].trim();
      if (!prev) continue;
      // Match e.g. `### File: src/foo.ts`, `**src/foo.ts**`, `` `src/foo.ts` ``, `File: src/foo.ts`
      const m = prev.match(
        /^(?:#+\s*)?(?:File\s*:\s*)?(?:\*\*|`)?([A-Za-z0-9_./\\-]+\.[A-Za-z0-9_+-]+)(?:\*\*|`)?:?$/i
      );
      if (m) return m[1].replace(/\\/g, "/").replace(/^\.\//, "");
    }
    return null;
  };

  while (i < lines.length) {
    const line = lines[i];
    const openMatch = line.match(/^([ \t]*)(`{3,}|~{3,})([^\n]*)$/);
    if (!openMatch) {
      i++;
      continue;
    }

    const indentPrefix = openMatch[1];
    const fenceChar = openMatch[2][0];
    const fenceLen = openMatch[2].length;
    const info = openMatch[3].trim();
    const firstSpace = info.search(/\s/);
    const lang = (firstSpace === -1 ? info : info.slice(0, firstSpace)).toLowerCase();
    const infoRest = firstSpace === -1 ? "" : info.slice(firstSpace + 1).trim();
    const precedingHeadingPath = findPrecedingPathHint(i);

    const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
    const bodyLines: string[] = [];
    i++;
    while (i < lines.length && !closeRe.test(lines[i])) {
      let contentLine = lines[i];
      if (indentPrefix && contentLine.startsWith(indentPrefix)) {
        contentLine = contentLine.slice(indentPrefix.length);
      }
      bodyLines.push(contentLine);
      i++;
    }
    if (i < lines.length && closeRe.test(lines[i])) {
      i++;
    }

    blocks.push({
      lang,
      infoRest,
      precedingHeadingPath,
      body: bodyLines.join("\n"),
    });
  }

  return blocks;
}

function parseUnifiedDiffFromText(
  diffTextLf: string
): Array<{
  oldPath: string;
  newPath: string;
  hunks: UnifiedDiffHunk[];
  rawSnippet: string;
}> {
  const lines = diffTextLf.split("\n");
  const results: Array<{
    oldPath: string;
    newPath: string;
    hunks: UnifiedDiffHunk[];
    rawSnippet: string;
  }> = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.startsWith("--- ") || i + 1 >= lines.length || !lines[i + 1].startsWith("+++ ")) {
      i++;
      continue;
    }

    const startLineIdx = i;
    const oldPath = stripDiffPrefixPath(line.slice(4));
    const newPath = stripDiffPrefixPath(lines[i + 1].slice(4));
    i += 2;

    const hunks: UnifiedDiffHunk[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (cur.startsWith("--- ") && i + 1 < lines.length && lines[i + 1].startsWith("+++ ")) {
        break;
      }
      if (cur.startsWith("diff --git ")) {
        break;
      }

      const hunkMatch = cur.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/);
      if (!hunkMatch) {
        i++;
        continue;
      }

      const oldStart = Number(hunkMatch[1]);
      const oldCount = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      const newStart = Number(hunkMatch[3]);
      const newCount = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      const header = cur;
      i++;

      const hunkLines: UnifiedDiffHunkLine[] = [];
      while (i < lines.length) {
        const hl = lines[i];
        if (hl.startsWith("@@ ") && /^@@\s+-\d+/.test(hl)) break;
        if (hl.startsWith("--- ") && i + 1 < lines.length && lines[i + 1].startsWith("+++ ")) break;
        if (hl.startsWith("diff --git ")) break;
        if (hl.startsWith("\\ No newline at end of file")) {
          i++;
          continue;
        }

        if (hl.startsWith("+")) {
          hunkLines.push({ kind: "add", content: hl.slice(1) });
        } else if (hl.startsWith("-")) {
          hunkLines.push({ kind: "del", content: hl.slice(1) });
        } else if (hl.startsWith(" ")) {
          const inner = hl.slice(1);
          if (isWildcardEllipsisText(inner.trim())) {
            hunkLines.push({ kind: "ellipsis", content: inner });
          } else {
            hunkLines.push({ kind: "context", content: inner });
          }
        } else if (hl === "") {
          // Empty context line where trailing space was stripped by markdown/clipboard
          hunkLines.push({ kind: "context", content: "" });
        } else if (isWildcardEllipsisText(hl.trim())) {
          hunkLines.push({ kind: "ellipsis", content: hl });
        } else {
          // Unprefixed context line inside hunk (common LLM minor formatting slip)
          hunkLines.push({ kind: "context", content: hl });
        }
        i++;
      }

      hunks.push({
        oldStart,
        oldCount,
        newStart,
        newCount,
        header,
        lines: hunkLines,
      });
    }

    results.push({
      oldPath,
      newPath,
      hunks,
      rawSnippet: lines.slice(startLineIdx, i).join("\n"),
    });
  }

  return results;
}

function parseSearchReplaceFromText(
  textLf: string,
  defaultPathHint: string | null = null
): Array<{
  targetRelPath: string;
  block: SearchReplaceBlock;
  rawSnippet: string;
}> {
  const lines = textLf.split("\n");
  const out: Array<{ targetRelPath: string; block: SearchReplaceBlock; rawSnippet: string }> = [];

  let currentFileHint = defaultPathHint;
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();

    if (!trimmed.startsWith("<<<<<<< SEARCH")) {
      const hintMatch = trimmed.match(
        /^(?:#+\s*)?(?:File\s*:\s*)?(?:\*\*|`)?([A-Za-z0-9_./\\-]+(?:\.[A-Za-z0-9_+-]+|Makefile|Dockerfile))(?:\*\*|`)?:?$/i
      );
      if (hintMatch && !trimmed.startsWith("```")) {
        currentFileHint = hintMatch[1].replace(/\\/g, "/").replace(/^\.\//, "").replace(/^[ab]\//, "");
      }
      i++;
      continue;
    }

    const blockStart = i;
    i++;
    const searchLines: string[] = [];
    while (i < lines.length && !lines[i].trim().startsWith("=======")) {
      searchLines.push(lines[i]);
      i++;
    }
    if (i >= lines.length) break;
    i++; // skip =======

    const replaceLines: string[] = [];
    while (i < lines.length && !lines[i].trim().startsWith(">>>>>>> REPLACE")) {
      replaceLines.push(lines[i]);
      i++;
    }
    if (i < lines.length) i++; // skip >>>>>>> REPLACE

    if (currentFileHint) {
      out.push({
        targetRelPath: currentFileHint,
        block: { searchLines, replaceLines },
        rawSnippet: lines.slice(blockStart, i).join("\n"),
      });
    }
  }

  return out;
}

function resolveSecurePatchPath(workspaceRoot: string, rawRelPath: string): {
  fullPath: string;
  normalizedRel: string;
} {
  try {
    const res = assertInsideWorkspace(workspaceRoot, rawRelPath);
    if (!res.normalizedRel) {
      throw new PatchSecurityError(`유효하지 않은 파일 경로입니다: ${rawRelPath}`);
    }
    return { fullPath: res.fullPath, normalizedRel: res.normalizedRel };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new PatchSecurityError(msg);
  }
}

function readOriginalFileState(fullPath: string): {
  existed: boolean;
  contentLf: string;
  eol: EolStyle;
} {
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    return { existed: false, contentLf: "", eol: "LF" };
  }
  const buf = fs.readFileSync(fullPath);
  const eol = detectBufferEol(buf);
  const contentLf = toLf(buf.toString("utf8"));
  return { existed: true, contentLf, eol };
}

export function normalizePatches(
  workspaceRoot: string,
  rawResponse: string
): NormalizedFilePatch[] {
  const scopedText = extractPatchEnvelopeOrFull(rawResponse);
  const fences = extractDeindentedCodeFences(scopedText);

  const byRelPath = new Map<string, NormalizedFilePatch>();

  const registerUnifiedDiff = (item: {
    oldPath: string;
    newPath: string;
    hunks: UnifiedDiffHunk[];
    rawSnippet: string;
  }): void => {
    const isCreate = item.oldPath === "/dev/null";
    const isDelete = item.newPath === "/dev/null";
    const targetRaw = isCreate ? item.newPath : item.oldPath;
    if (!targetRaw || targetRaw === "/dev/null") return;

    const { fullPath, normalizedRel } = resolveSecurePatchPath(workspaceRoot, targetRaw);
    if (!isCreate && !isDelete && item.newPath && item.newPath !== "/dev/null") {
      // Also security-check newPath in case of diff header mismatch
      resolveSecurePatchPath(workspaceRoot, item.newPath);
    }

    const orig = readOriginalFileState(fullPath);
    const operation: NormalizedFilePatch["operation"] = isDelete
      ? "delete"
      : isCreate || !orig.existed
        ? "create"
        : "modify";

    const existing = byRelPath.get(normalizedRel);
    if (existing && existing.format === "unified-diff") {
      existing.hunks.push(...item.hunks);
      existing.rawPatchSnippet += "\n" + item.rawSnippet;
      if (isDelete) existing.operation = "delete";
    } else {
      byRelPath.set(normalizedRel, {
        relPath: normalizedRel,
        fullPath,
        operation,
        format: "unified-diff",
        hunks: [...item.hunks],
        searchReplaceBlocks: [],
        rawPatchSnippet: item.rawSnippet,
        originalExisted: orig.existed,
        originalContentLf: orig.contentLf,
        originalEol: orig.eol,
      });
    }
  };

  const registerSearchReplace = (item: {
    targetRelPath: string;
    block: SearchReplaceBlock;
    rawSnippet: string;
  }): void => {
    const { fullPath, normalizedRel } = resolveSecurePatchPath(
      workspaceRoot,
      item.targetRelPath
    );
    const orig = readOriginalFileState(fullPath);
    const operation: NormalizedFilePatch["operation"] =
      !orig.existed && item.block.searchLines.every((l) => !l.trim())
        ? "create"
        : "modify";

    const existing = byRelPath.get(normalizedRel);
    if (existing && existing.format === "search-replace") {
      existing.searchReplaceBlocks.push(item.block);
      existing.rawPatchSnippet += "\n" + item.rawSnippet;
    } else {
      byRelPath.set(normalizedRel, {
        relPath: normalizedRel,
        fullPath,
        operation,
        format: "search-replace",
        hunks: [],
        searchReplaceBlocks: [item.block],
        rawPatchSnippet: item.rawSnippet,
        originalExisted: orig.existed,
        originalContentLf: orig.contentLf,
        originalEol: orig.eol,
      });
    }
  };

  // 1. Inspect extracted fenced blocks first (de-indented cleanly even inside markdown lists)
  if (fences.length > 0) {
    for (const fence of fences) {
      const diffs = parseUnifiedDiffFromText(fence.body);
      if (diffs.length > 0) {
        for (const d of diffs) registerUnifiedDiff(d);
        continue;
      }

      const fencePathHint =
        (fence.infoRest && /^[A-Za-z0-9_./\\-]+\.[A-Za-z0-9_+-]+$/.test(fence.infoRest)
          ? fence.infoRest.replace(/\\/g, "/").replace(/^\.\//, "")
          : null) || fence.precedingHeadingPath;

      const srBlocks = parseSearchReplaceFromText(fence.body, fencePathHint);
      if (srBlocks.length > 0) {
        for (const sr of srBlocks) registerSearchReplace(sr);
        continue;
      }

      // 3. Full-file fenced code block for new file creation (or explicit `[PIDEV-PATCH-V1]` full file block)
      if (fencePathHint && fence.lang !== "diff" && fence.lang !== "patch") {
        const { fullPath, normalizedRel } = resolveSecurePatchPath(workspaceRoot, fencePathHint);
        const orig = readOriginalFileState(fullPath);
        if (!orig.existed || rawResponse.includes("[PIDEV-PATCH-V1]")) {
          const bodyLf = fence.body.endsWith("\n") ? fence.body : fence.body + "\n";
          byRelPath.set(normalizedRel, {
            relPath: normalizedRel,
            fullPath,
            operation: orig.existed ? "modify" : "create",
            format: "full-file",
            hunks: [],
            searchReplaceBlocks: [],
            fullFileContentLf: bodyLf,
            rawPatchSnippet: fence.body,
            originalExisted: orig.existed,
            originalContentLf: orig.contentLf,
            originalEol: orig.eol,
          });
        }
      }
    }
  }

  // 2. If no fenced patches were found, parse unfenced unified diffs or SEARCH/REPLACE blocks
  if (byRelPath.size === 0) {
    const unfencedDiffs = parseUnifiedDiffFromText(scopedText);
    for (const d of unfencedDiffs) registerUnifiedDiff(d);

    if (byRelPath.size === 0) {
      const unfencedSr = parseSearchReplaceFromText(scopedText, null);
      for (const sr of unfencedSr) registerSearchReplace(sr);
    }
  }

  return Array.from(byRelPath.values());
}

export function serializePatchForMpatch(patch: NormalizedFilePatch): string {
  if (patch.format === "unified-diff") {
    const headerOld = patch.operation === "create" ? "--- /dev/null" : `--- a/${patch.relPath}`;
    const headerNew = patch.operation === "delete" ? "+++ /dev/null" : `+++ b/${patch.relPath}`;
    const hunkTexts = patch.hunks.map((h) => {
      const body = h.lines
        .map((ln) => {
          if (ln.kind === "add") return `+${ln.content}`;
          if (ln.kind === "del") return `-${ln.content}`;
          if (ln.kind === "ellipsis") return ` ...`;
          return ` ${ln.content}`;
        })
        .join("\n");
      return `${h.header}\n${body}`;
    });
    return `${headerOld}\n${headerNew}\n${hunkTexts.join("\n")}\n`;
  }

  if (patch.format === "search-replace") {
    const blocks = patch.searchReplaceBlocks.map(
      (b) =>
        `${patch.relPath}\n<<<<<<< SEARCH\n${b.searchLines.join("\n")}\n=======\n${b.replaceLines.join("\n")}\n>>>>>>> REPLACE`
    );
    return blocks.join("\n\n") + "\n";
  }

  return patch.rawPatchSnippet;
}

export function detectValidPatchForWorkspace(rawText: string, workspaceRoot: string | null): boolean {
  if (!rawText) return false;
  if (rawText.includes("[PIDEV-PATCH-V1]") && rawText.includes("[/PIDEV-PATCH-V1]")) {
    if (!workspaceRoot || !fs.existsSync(workspaceRoot)) return true;
    try {
      return normalizePatches(workspaceRoot, rawText).length > 0;
    } catch {
      return false;
    }
  }
  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) return false;
  const hasUnifiedMarkers =
    rawText.includes("--- ") && rawText.includes("+++ ") && rawText.includes("@@ ");
  const hasSearchReplace =
    rawText.includes("<<<<<<< SEARCH") &&
    rawText.includes("=======") &&
    rawText.includes(">>>>>>> REPLACE");
  if (!hasUnifiedMarkers && !hasSearchReplace) return false;

  try {
    const patches = normalizePatches(workspaceRoot, rawText);
    return patches.some((p) => p.originalExisted || p.operation === "create");
  } catch {
    return false;
  }
}
