import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ContextMetrics, ContextPackageResult } from "../../src/types/pidevBridge.ts";
import { pruneToAstSignatures } from "./astSignaturePruner.ts";
import { type LineRange, sliceLargeTargetFile } from "./targetSymbolSlicer.ts";
import {
  IGNORED_DIRS,
  assertInsideWorkspace,
  isBinaryBuffer,
  isTextCandidatePath,
} from "../shared/workspaceStore.ts";

export const PATCH_OUTPUT_CONTRACT = `# Output Format
Wrap ALL file modifications, creations, and deletions inside \`[PIDEV-PATCH-V1]\` and \`[/PIDEV-PATCH-V1]\`.
Inside that block, provide one fenced \`diff\` block per file using exact workspace-relative paths:
\`\`\`diff
--- a/path/to/file.ext
+++ b/path/to/file.ext
@@ -line,count +line,count @@
 unchanged context line
-removed line
+added line
\`\`\`
Rules:
1. New file: \`--- /dev/null\` and \`+++ b/path/to/new_file.ext\`.
2. Delete file: \`--- a/path/to/old_file.ext\` and \`+++ /dev/null\`.
3. Include at least 3 unchanged context lines before and after every hunk.
4. Never truncate code inside a modified hunk. If skipping unchanged lines between distant anchors, put \`...\` alone on its own line.`;

export const ECO_NEED_FILES_RULE = `5. Files under "AST Outlines" show signatures only. If you strictly need the full implementation body of an outlined or listed workspace file before editing it safely, output ONLY \`[NEED_FILES: path/to/file1.ext, path/to/file2.ext]\` and nothing else.`;

interface GitignoreRule {
  negated: boolean;
  dirOnly: boolean;
  regex: RegExp;
}

function globToRegexSource(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if ("+^$()|[]{}\\.".includes(ch)) {
      out += "\\" + ch;
    } else {
      out += ch;
    }
  }
  return out;
}

export function loadGitignoreMatcher(workspaceRoot: string): (relPath: string) => boolean {
  const gitignorePath = path.join(workspaceRoot, ".gitignore");
  if (!fs.existsSync(gitignorePath)) {
    return () => false;
  }

  let content = "";
  try {
    content = fs.readFileSync(gitignorePath, "utf8");
  } catch {
    return () => false;
  }

  const rules: GitignoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1).trim();
    }
    if (!line) continue;

    let dirOnly = false;
    if (line.endsWith("/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }

    const anchored = line.startsWith("/");
    if (anchored) line = line.slice(1);
    const hasSlash = line.includes("/");

    const src = globToRegexSource(line);
    const fullRegex =
      anchored || hasSlash
        ? new RegExp(`^${src}${dirOnly ? "(?:/|$)" : "(?:/.*|$)"}`)
        : new RegExp(`(?:^|/)${src}${dirOnly ? "(?:/|$)" : "(?:/.*|$)"}`);

    rules.push({ negated, dirOnly, regex: fullRegex });
  }

  return (relPath: string): boolean => {
    const clean = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
    let ignored = false;
    for (const rule of rules) {
      if (rule.regex.test(clean)) {
        ignored = !rule.negated;
      }
    }
    return ignored;
  };
}

function isIgnoredByBuiltins(relPath: string): boolean {
  const parts = relPath.replace(/\\/g, "/").split("/");
  for (let i = 0; i < parts.length - 1; i++) {
    if (IGNORED_DIRS.has(parts[i])) return true;
  }
  if (parts[0] === ".git") return true;
  return false;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  // Code + prose average ~3.7-4.0 chars per token across Gemini tokenizers
  return Math.ceil(Buffer.byteLength(text, "utf8") / 3.8);
}

function inferFenceLang(relPath: string): string {
  const ext = path.extname(relPath).toLowerCase().replace(/^\./, "");
  return ext || "text";
}

function formatFileEntryBlock(relPath: string, contentLf: string): string {
  const lang = inferFenceLang(relPath);
  const backticks = contentLf.includes("```") ? "````" : "```";
  const body = contentLf.endsWith("\n") ? contentLf : contentLf + "\n";
  return `### File: \`${relPath}\`\n${backticks}${lang}\n${body}${backticks}`;
}

interface ResolvedFileRecord {
  relPath: string;
  contentLf: string;
  byteLength: number;
  sha256: string;
}

export class ContextPackager {
  // workspaceRealRoot -> Map<relPath, sha256>
  private lastShotFileHashes = new Map<string, Map<string, string>>();

  getLastShotHashes(workspaceRoot: string): Map<string, string> {
    const realRoot = fs.realpathSync(workspaceRoot);
    return new Map(this.lastShotFileHashes.get(realRoot) || []);
  }

  clearWorkspaceCache(workspaceRoot: string): void {
    try {
      const realRoot = fs.realpathSync(workspaceRoot);
      this.lastShotFileHashes.delete(realRoot);
    } catch {
      this.lastShotFileHashes.delete(workspaceRoot);
    }
  }

  private resolveHistoryKey(realRoot: string, sessionScopeKey?: string): string {
    return sessionScopeKey ? `${sessionScopeKey}::${realRoot}` : realRoot;
  }

  private collectAndClassifyFiles(
    workspaceRoot: string,
    selectedRelPaths: string[],
    sessionScopeKey?: string
  ): {
    realRoot: string;
    historyKey: string;
    bucketA: ResolvedFileRecord[];
    bucketB: ResolvedFileRecord[];
    excludedFiles: string[];
  } {
    const realRoot = fs.realpathSync(workspaceRoot);
    const historyKey = this.resolveHistoryKey(realRoot, sessionScopeKey);
    const isGitIgnored = loadGitignoreMatcher(realRoot);
    const prevHashes = this.lastShotFileHashes.get(historyKey) || new Map<string, string>();

    const seen = new Set<string>();
    const bucketA: ResolvedFileRecord[] = [];
    const bucketB: ResolvedFileRecord[] = [];
    const excludedFiles: string[] = [];

    for (const rawRel of selectedRelPaths) {
      let fullPath: string;
      let normalizedRel: string;
      try {
        const res = assertInsideWorkspace(realRoot, rawRel);
        fullPath = res.fullPath;
        normalizedRel = res.normalizedRel;
      } catch {
        excludedFiles.push(rawRel);
        continue;
      }

      if (!normalizedRel || seen.has(normalizedRel)) continue;
      seen.add(normalizedRel);

      if (isIgnoredByBuiltins(normalizedRel) || isGitIgnored(normalizedRel)) {
        excludedFiles.push(normalizedRel);
        continue;
      }

      if (!isTextCandidatePath(fullPath)) {
        excludedFiles.push(normalizedRel);
        continue;
      }

      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        excludedFiles.push(normalizedRel);
        continue;
      }

      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) {
        excludedFiles.push(normalizedRel);
        continue;
      }

      let buf: Buffer;
      try {
        buf = fs.readFileSync(fullPath);
      } catch {
        excludedFiles.push(normalizedRel);
        continue;
      }

      if (isBinaryBuffer(buf)) {
        excludedFiles.push(normalizedRel);
        continue;
      }

      const contentLf = buf.toString("utf8").replace(/\r\n?/g, "\n");
      const byteLength = Buffer.byteLength(contentLf, "utf8");
      const sha256 = crypto.createHash("sha256").update(contentLf, "utf8").digest("hex");

      const rec: ResolvedFileRecord = {
        relPath: normalizedRel,
        contentLf,
        byteLength,
        sha256,
      };

      if (prevHashes.get(normalizedRel) === sha256) {
        bucketA.push(rec);
      } else {
        bucketB.push(rec);
      }
    }

    // Deterministic ascending localeCompare sort inside each bucket
    bucketA.sort((a, b) => a.relPath.localeCompare(b.relPath));
    bucketB.sort((a, b) => a.relPath.localeCompare(b.relPath));
    excludedFiles.sort((a, b) => a.localeCompare(b));

    return { realRoot, historyKey, bucketA, bucketB, excludedFiles };
  }

  previewMetrics(
    workspaceRoot: string,
    selectedRelPaths: string[],
    taskPrompt = ""
  ): ContextMetrics {
    if (!workspaceRoot || !fs.existsSync(workspaceRoot)) {
      return {
        selectedCount: 0,
        bucketACount: 0,
        bucketBCount: 0,
        totalBytes: 0,
        bucketABytes: 0,
        bucketBBytes: 0,
        cacheRatio: 0,
        tokenEstimate: estimateTokens(PATCH_OUTPUT_CONTRACT + "\n\n" + taskPrompt),
        excludedFiles: [],
      };
    }

    const { bucketA, bucketB, excludedFiles } = this.collectAndClassifyFiles(
      workspaceRoot,
      selectedRelPaths
    );

    const bucketABytes = bucketA.reduce((acc, f) => acc + f.byteLength, 0);
    const bucketBBytes = bucketB.reduce((acc, f) => acc + f.byteLength, 0);
    const totalBytes = bucketABytes + bucketBBytes;
    const cacheRatio =
      totalBytes > 0 ? Math.round((bucketABytes / totalBytes) * 1000) / 10 : 0;

    const contractBytes = Buffer.byteLength(PATCH_OUTPUT_CONTRACT, "utf8");
    const taskBytes = Buffer.byteLength(taskPrompt, "utf8");
    const overheadBytes = (bucketA.length + bucketB.length) * 42 + 96;
    const tokenEstimate = Math.ceil(
      (totalBytes + contractBytes + taskBytes + overheadBytes) / 3.8
    );

    return {
      selectedCount: bucketA.length + bucketB.length,
      bucketACount: bucketA.length,
      bucketBCount: bucketB.length,
      totalBytes,
      bucketABytes,
      bucketBBytes,
      cacheRatio,
      tokenEstimate,
      excludedFiles,
    };
  }

  packageShot(
    workspaceRoot: string,
    selectedRelPaths: string[],
    taskPrompt: string,
    opts: { shotId?: string; commitHistory?: boolean } = {}
  ): ContextPackageResult {
    const shotId = opts.shotId || `shot-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const commitHistory = opts.commitHistory !== false;

    const { realRoot, bucketA, bucketB, excludedFiles } = this.collectAndClassifyFiles(
      workspaceRoot,
      selectedRelPaths
    );

    const sections: string[] = [];

    // Bucket A: Frozen Prefix (byte-for-byte deterministic at token index 0!)
    if (bucketA.length > 0) {
      sections.push(
        "# Workspace Files (Frozen Prefix)\n\n" +
          bucketA.map((f) => formatFileEntryBlock(f.relPath, f.contentLf)).join("\n\n")
      );
    }

    // Bucket B: Active Delta (modified or newly checked files)
    if (bucketB.length > 0) {
      sections.push(
        "# Workspace Files (Active Delta)\n\n" +
          bucketB.map((f) => formatFileEntryBlock(f.relPath, f.contentLf)).join("\n\n")
      );
    }

    // Bucket C: ~250-token Patch Contract + User Task Prompt at the very end
    sections.push(PATCH_OUTPUT_CONTRACT);
    sections.push(`# Task\n${taskPrompt.trim()}`);

    const payload = sections.join("\n\n");

    const bucketABytes = bucketA.reduce((acc, f) => acc + f.byteLength, 0);
    const bucketBBytes = bucketB.reduce((acc, f) => acc + f.byteLength, 0);
    const totalBytes = bucketABytes + bucketBBytes;
    const cacheRatio =
      totalBytes > 0 ? Math.round((bucketABytes / totalBytes) * 1000) / 10 : 0;

    const fileHashes: Record<string, string> = {};
    const nextHashMap = new Map<string, string>();
    for (const f of [...bucketA, ...bucketB]) {
      fileHashes[f.relPath] = f.sha256;
      nextHashMap.set(f.relPath, f.sha256);
    }

    if (commitHistory) {
      this.lastShotFileHashes.set(realRoot, nextHashMap);
    }

    return {
      shotId,
      payload,
      metrics: {
        selectedCount: bucketA.length + bucketB.length,
        bucketACount: bucketA.length,
        bucketBCount: bucketB.length,
        totalBytes,
        bucketABytes,
        bucketBBytes,
        cacheRatio,
        tokenEstimate: estimateTokens(payload),
        excludedFiles,
      },
      bucketAFiles: bucketA.map((f) => f.relPath),
      bucketBFiles: bucketB.map((f) => f.relPath),
      fileHashes,
    };
  }

  /**
   * Packages an ultra-low-quota `Eco 1-Shot` turn combining:
   * 1. Warm-session delta deduplication (files already sent unchanged into the active warm `agy`
   *    stream session are NOT duplicated, maximizing `cache_read_tokens`).
   * 2. 3-Bucket Prefix Cache ordering (Bucket A Frozen Full -> Bucket B Delta Full -> AST Outlines -> Contract + Task).
   * 3. `TZeroAlgorithm`/`RepoGraph` AST signature compression on neighbor files.
   */
  packageEcoTurn(params: {
    workspaceRoot: string;
    sessionScopeKey?: string;
    fullRelPaths: string[];
    outlineRelPaths: string[];
    workspaceTreeOverview?: string;
    warmSessionSentHashes?: Map<string, string>;
    includeTreeOverview?: boolean;
    includePatchContract?: boolean;
    allowNeedFilesBounce?: boolean;
    userMessageForSlicing?: string;
    forceUnslicedRelPaths?: Set<string>;
    requestedLineRanges?: Map<string, LineRange[]>;
    efficiencyDirective?: string;
    taskPrompt: string;
  }): {
    payload: string;
    tokenEstimate: number;
    rawEquivalentTokens: number;
    savedPercent: number;
    transmittedFullFiles: string[];
    transmittedSlicedFiles: string[];
    transmittedOutlineFiles: string[];
    reusedWarmSessionFiles: string[];
    updatedWarmHashes: Map<string, string>;
  } {
    const nextWarmHashes = new Map<string, string>(params.warmSessionSentHashes || []);
    const { historyKey, bucketA, bucketB } = this.collectAndClassifyFiles(
      params.workspaceRoot,
      params.fullRelPaths,
      params.sessionScopeKey
    );
    const { bucketA: outlineA, bucketB: outlineB } = this.collectAndClassifyFiles(
      params.workspaceRoot,
      params.outlineRelPaths,
      params.sessionScopeKey
    );

    const sections: string[] = [];
    const transmittedFullFiles: string[] = [];
    const transmittedSlicedFiles: string[] = [];
    const transmittedOutlineFiles: string[] = [];
    const reusedWarmSessionFiles: string[] = [];

    let rawUnprunedBytes = 0;
    let actualContextBytes = 0;

    // 0. Compact workspace file tree (sent only on Turn 1 of a warm session!)
    if (params.includeTreeOverview && params.workspaceTreeOverview) {
      sections.push(
        `# Workspace File Map\n\`\`\`text\n${params.workspaceTreeOverview}\n\`\`\``
      );
    }

    const renderTargetRecord = (f: ResolvedFileRecord): { block: string; warmKey: string; sliced: boolean } => {
      const forceFull = Boolean(params.forceUnslicedRelPaths?.has(f.relPath));
      const reqRanges = params.requestedLineRanges?.get(f.relPath);
      const slicedRes = sliceLargeTargetFile(
        f.relPath,
        f.contentLf,
        params.userMessageForSlicing || params.taskPrompt,
        {
          forceFullFile: forceFull,
          requestedRanges: reqRanges,
        }
      );
      if (!slicedRes.wasSliced) {
        return {
          block: slicedRes.renderedBlock,
          warmKey: `full:${f.sha256}`,
          sliced: false,
        };
      }
      const rangeSig = slicedRes.includedRanges.map((r) => `${r.startLine}-${r.endLine}`).join(",");
      return {
        block: slicedRes.renderedBlock,
        warmKey: `slice:${f.sha256}:${rangeSig}`,
        sliced: true,
      };
    };

    // 1. Primary Target Files (Bucket A Frozen -> Bucket B Active Delta), with LongCodeZip/SWE-Pruner slicing on large files
    const frozenBlocks: string[] = [];
    for (const f of bucketA) {
      rawUnprunedBytes += f.byteLength;
      const existingWarm = params.warmSessionSentHashes?.get(f.relPath);
      if (existingWarm === `full:${f.sha256}`) {
        reusedWarmSessionFiles.push(f.relPath);
        continue;
      }
      const rendered = renderTargetRecord(f);
      if (existingWarm === rendered.warmKey) {
        reusedWarmSessionFiles.push(f.relPath);
        continue;
      }
      frozenBlocks.push(rendered.block);
      nextWarmHashes.set(f.relPath, rendered.warmKey);
      transmittedFullFiles.push(f.relPath);
      if (rendered.sliced) transmittedSlicedFiles.push(f.relPath);
    }

    const deltaBlocks: string[] = [];
    for (const f of bucketB) {
      rawUnprunedBytes += f.byteLength;
      const existingWarm = params.warmSessionSentHashes?.get(f.relPath);
      if (existingWarm === `full:${f.sha256}`) {
        reusedWarmSessionFiles.push(f.relPath);
        continue;
      }
      const rendered = renderTargetRecord(f);
      if (existingWarm === rendered.warmKey) {
        reusedWarmSessionFiles.push(f.relPath);
        continue;
      }
      deltaBlocks.push(rendered.block);
      nextWarmHashes.set(f.relPath, rendered.warmKey);
      transmittedFullFiles.push(f.relPath);
      if (rendered.sliced) transmittedSlicedFiles.push(f.relPath);
    }

    if (frozenBlocks.length > 0) {
      const block = "# Primary Target Files (Frozen Prefix)\n\n" + frozenBlocks.join("\n\n");
      sections.push(block);
      actualContextBytes += Buffer.byteLength(block, "utf8");
    }

    if (deltaBlocks.length > 0) {
      const block = "# Primary Target Files (Active Delta)\n\n" + deltaBlocks.join("\n\n");
      sections.push(block);
      actualContextBytes += Buffer.byteLength(block, "utf8");
    }

    // Update session-scoped workspace lastShotFileHashes for Bucket A/B continuity
    const prevWsHashes = new Map(this.lastShotFileHashes.get(historyKey) || []);
    for (const f of [...bucketA, ...bucketB]) {
      prevWsHashes.set(f.relPath, f.sha256);
    }
    this.lastShotFileHashes.set(historyKey, prevWsHashes);

    // 2. Neighbor AST Outlines (skipping any file already sent in full OR unchanged outline in warm session)
    const outlineBlocks: string[] = [];
    for (const f of [...outlineA, ...outlineB].sort((a, b) => a.relPath.localeCompare(b.relPath))) {
      rawUnprunedBytes += f.byteLength;
      const existingWarm = nextWarmHashes.get(f.relPath);
      if (existingWarm === `full:${f.sha256}` || existingWarm === `outline:${f.sha256}`) {
        reusedWarmSessionFiles.push(f.relPath);
        continue;
      }
      const pruned = pruneToAstSignatures(f.relPath, f.contentLf);
      if (!pruned.outline) continue;
      const lang = inferFenceLang(f.relPath);
      outlineBlocks.push(
        `### Outline (signatures only): \`${f.relPath}\`\n\`\`\`${lang}\n${pruned.outline}\n\`\`\``
      );
      actualContextBytes += pruned.outlineBytes;
      transmittedOutlineFiles.push(f.relPath);
      if (!existingWarm?.startsWith("full:")) {
        nextWarmHashes.set(f.relPath, `outline:${f.sha256}`);
      }
    }

    if (outlineBlocks.length > 0) {
      sections.push("# Dependency & Neighbor AST Outlines (Signatures Only)\n\n" + outlineBlocks.join("\n\n"));
    }

    if (reusedWarmSessionFiles.length > 0) {
      sections.push(
        `> Cached in active session (unchanged on disk): ${Array.from(new Set(reusedWarmSessionFiles)).join(", ")}`
      );
    }

    // 3. Patch Contract (sent in full on Turn 1 or stateless runs; compact reminder on Turn 2+ of warm session)
    if (params.includePatchContract !== false) {
      const isFollowUpWarmTurn = (params.warmSessionSentHashes?.size || 0) > 0;
      if (isFollowUpWarmTurn) {
        sections.push(
          `Reminder: For file edits, wrap unified diffs in \`[PIDEV-PATCH-V1]...[/PIDEV-PATCH-V1]\` (3 context lines).` +
            (params.allowNeedFilesBounce ? ` Need an outlined file's full body first? Output ONLY \`[NEED_FILES: rel/path]\`.` : "")
        );
      } else {
        sections.push(
          params.allowNeedFilesBounce
            ? `${PATCH_OUTPUT_CONTRACT}\n${ECO_NEED_FILES_RULE}`
            : PATCH_OUTPUT_CONTRACT
        );
      }
    }

    if (params.efficiencyDirective) {
      sections.push(params.efficiencyDirective);
    }
    sections.push(`# Task\n${params.taskPrompt.trim()}`);

    const payload = sections.join("\n\n");
    const tokenEstimate = estimateTokens(payload);
    const rawEquivalentTokens = Math.max(
      tokenEstimate,
      Math.ceil((rawUnprunedBytes + Buffer.byteLength(params.taskPrompt, "utf8") + 1200) / 3.8)
    );
    const savedPercent =
      rawUnprunedBytes > 0
        ? Math.max(0, Math.min(99, Math.round(((rawUnprunedBytes - actualContextBytes) / rawUnprunedBytes) * 100)))
        : 0;

    return {
      payload,
      tokenEstimate,
      rawEquivalentTokens,
      savedPercent,
      transmittedFullFiles,
      transmittedSlicedFiles,
      transmittedOutlineFiles,
      reusedWarmSessionFiles: Array.from(new Set(reusedWarmSessionFiles)),
      updatedWarmHashes: nextWarmHashes,
    };
  }
}
