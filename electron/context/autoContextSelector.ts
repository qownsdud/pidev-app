import fs from "node:fs";
import path from "node:path";
import { pruneToAstSignatures } from "./astSignaturePruner.ts";
import { loadGitignoreMatcher } from "./contextPackager.ts";
import { buildCompactDirectoryTreeOverview } from "./elasticVisionController.ts";
import { expandSerenaOneHopRefs } from "./serenaGraph.ts";
import {
  getGitModifiedFiles,
  indexWorkspaceFiles,
} from "../shared/workspaceStore.ts";

export type ContextSelectionStrategy = "smart-auto" | "full-scope" | "minimal";

export interface EcoContextPlan {
  fullRelPaths: string[];
  outlineRelPaths: string[];
  workspaceTreeOverview: string;
  summary: string;
}

const KEY_MANIFEST_NAMES = new Set([
  "package.json",
  "tsconfig.json",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
  "README.md",
]);

const LOCKFILE_NAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
]);

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "into", "when", "where",
  "what", "how", "why", "can", "please", "make", "update", "change", "fix",
  "add", "remove", "file", "code", "function", "method", "class", "error",
  "파일", "코드", "수정", "추가", "삭제", "변경", "확인", "해줘", "있는", "에서", "으로",
]);

function extractPromptSearchTokens(message: string): string[] {
  if (!message) return [];
  const rawTokens = message.match(/[A-Za-z_][A-Za-z0-9_.-]{2,}|[가-힣]{2,}/g) || [];
  const expanded = new Set<string>();
  for (const tok of rawTokens) {
    const lower = tok.toLowerCase();
    if (!STOP_WORDS.has(lower)) {
      expanded.add(lower);
    }
    // Split camelCase / snake_case / path-like segments
    const parts = tok
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .split(/[_\-./\s]+/)
      .map((p) => p.toLowerCase())
      .filter((p) => p.length >= 3 && !STOP_WORDS.has(p));
    for (const p of parts) expanded.add(p);
  }
  return Array.from(expanded).slice(0, 32);
}

/**
 * Selects a 2-tier context slice inspired by `Agentless` + `RepoGraph` + `TZeroAlgorithm`:
 * - Tier 1 (`fullRelPaths`): Primary target files kept at 100% full text fidelity.
 * - Tier 2 (`outlineRelPaths`): 1-hop dependency & neighbor files compressed into AST signatures (~88% smaller).
 * - `workspaceTreeOverview`: Compact directory listing so the model can request `[NEED_FILES: ...]` if needed.
 */
export async function selectEcoContextPlan(params: {
  workspaceRoot: string;
  scopeCwd: string | null;
  focusFilePath?: string | null;
  userMessage: string;
  attachedFullPaths: string[];
  touchedRelPaths: string[];
  promotedRelPaths?: string[];
  fullByteBudget?: number;
  outlineByteBudget?: number;
  promotedByteCap?: number;
  treeMaxPaths?: number;
  useSerenaLsp?: boolean;
}): Promise<EcoContextPlan> {
  const { workspaceRoot } = params;
  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) {
    return {
      fullRelPaths: [],
      outlineRelPaths: [],
      workspaceTreeOverview: "",
      summary: "standalone conversation (no workspace files)",
    };
  }

  const realRoot = fs.realpathSync(workspaceRoot);
  const realScope =
    params.scopeCwd && fs.existsSync(params.scopeCwd)
      ? fs.realpathSync(params.scopeCwd)
      : realRoot;

  const scopeRelPrefix =
    realScope !== realRoot && realScope.startsWith(realRoot + path.sep)
      ? path.relative(realRoot, realScope).replace(/\\/g, "/") + "/"
      : "";

  const isGitIgnored = loadGitignoreMatcher(realRoot);
  const indexed = indexWorkspaceFiles(realRoot, { maxDepth: 7, maxFiles: 4000 });
  const textCandidates = indexed.files.filter(
    (f) => f.isTextCandidate && !isGitIgnored(f.relPath) && !LOCKFILE_NAMES.has(f.name)
  );

  const byRel = new Map(textCandidates.map((f) => [f.relPath, f]));
  const byFull = new Map(textCandidates.map((f) => [f.fullPath, f]));

  const fullBudget = params.fullByteBudget ?? 48_000; // ~12.5k tokens of primary full files
  const outlineBudget = params.outlineByteBudget ?? 22_000; // ~5.8k tokens covering ~180KB of neighbor APIs

  const fullSet = new Set<string>();
  let fullBytes = 0;

  const tryAddFull = (rel: string, allowExceedForExplicit = false): boolean => {
    const entry = byRel.get(rel);
    if (!entry || fullSet.has(rel)) return false;
    const explicitCap = params.promotedByteCap ?? Math.max(fullBudget * 2, 120_000);
    const cap = allowExceedForExplicit ? Math.max(fullBudget * 2, explicitCap) : fullBudget;
    if (fullBytes + entry.size > cap) return false;
    fullSet.add(rel);
    fullBytes += entry.size;
    return true;
  };

  // 0. Promoted files explicitly requested by the model via `[NEED_FILES: ...]`
  for (const rel of params.promotedRelPaths || []) {
    const clean = rel.replace(/\\/g, "/").replace(/^\.\//, "");
    tryAddFull(clean, true);
  }

  // 1. Focus file & workspace attachments (highest priority)
  if (params.focusFilePath) {
    const hit = byFull.get(params.focusFilePath);
    if (hit) tryAddFull(hit.relPath, true);
  }
  for (const full of params.attachedFullPaths) {
    const hit = byFull.get(full);
    if (hit) tryAddFull(hit.relPath, true);
  }

  // 2. Files explicitly named in user prompt
  const msgRaw = params.userMessage || "";
  const msgLower = msgRaw.toLowerCase();
  for (const f of textCandidates) {
    if (msgRaw.includes(f.relPath) || msgLower.includes(f.relPath.toLowerCase())) {
      tryAddFull(f.relPath, true);
    } else if (
      f.name.includes(".") &&
      f.name.length >= 4 &&
      msgLower.includes(f.name.toLowerCase()) &&
      (!scopeRelPrefix || f.relPath.startsWith(scopeRelPrefix))
    ) {
      tryAddFull(f.relPath, true);
    }
  }

  const hadExplicitSeeds = fullSet.size > 0;

  // 3. Score remaining candidates by BM25-like identifier overlap + conversation touch + git status
  const searchTokens = extractPromptSearchTokens(msgRaw);
  const gitModSet = new Set(getGitModifiedFiles(realRoot).files);
  const touchedSet = new Set(params.touchedRelPaths);

  const scored: Array<{ relPath: string; score: number; size: number }> = [];
  for (const f of textCandidates) {
    if (fullSet.has(f.relPath)) continue;
    let score = 0;
    const inScope = !scopeRelPrefix || f.relPath.startsWith(scopeRelPrefix);
    if (inScope) score += 40;
    if (touchedSet.has(f.relPath)) score += 320;
    if (gitModSet.has(f.relPath) && inScope) score += 220;

    const lowerRel = f.relPath.toLowerCase();
    const stem = path.basename(f.name, path.extname(f.name)).toLowerCase();
    let tokenMatches = 0;
    for (const tok of searchTokens) {
      if (stem === tok) score += 180;
      else if (lowerRel.includes(tok)) score += 85;
      tokenMatches++;
    }

    // Lightweight content identifier check for scoped files <= 80KB when searchTokens exist
    if (searchTokens.length > 0 && inScope && f.size <= 80_000) {
      try {
        const contentLower = fs.readFileSync(f.fullPath, "utf8").toLowerCase();
        let hits = 0;
        for (const tok of searchTokens) {
          if (tok.length >= 3 && contentLower.includes(tok)) {
            hits++;
          }
        }
        score += Math.min(hits, 6) * 45;
      } catch {
        // ignore
      }
    }
    void tokenMatches;

    if (KEY_MANIFEST_NAMES.has(f.name) && (inScope || !f.relPath.includes("/"))) {
      score += 65;
    }

    if (score > 0) {
      scored.push({ relPath: f.relPath, score, size: f.size });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));

  // Pick top-scoring primary files into `fullSet`:
  // If explicit target files were already identified, keep neighbors as lightweight AST outlines unless strongly matched (>= 220).
  let addedFromScore = 0;
  for (const item of scored) {
    if (fullBytes >= fullBudget) break;
    if (item.score >= 220 || (!hadExplicitSeeds && fullSet.size < 2 && addedFromScore < 2)) {
      if (tryAddFull(item.relPath, false)) {
        addedFromScore++;
      }
    }
  }

  // 4. Expand 1-Hop Static Import / Reference Graph around primary full files -> AST Signature Outlines!
  const outlineSet = new Set<string>();
  let outlineBytes = 0;

  const tryAddOutline = (rel: string): boolean => {
    if (fullSet.has(rel) || outlineSet.has(rel)) return false;
    const entry = byRel.get(rel);
    if (!entry || entry.size > 350_000) return false;
    try {
      const raw = fs.readFileSync(entry.fullPath, "utf8");
      const pruned = pruneToAstSignatures(rel, raw);
      if (pruned.outlineBytes === 0) return false;
      if (outlineBytes + pruned.outlineBytes > outlineBudget) return false;
      outlineSet.add(rel);
      outlineBytes += pruned.outlineBytes;
      return true;
    } catch {
      return false;
    }
  };

  const seeds = Array.from(fullSet);
  if (seeds.length > 0) {
    try {
      const hop = await expandSerenaOneHopRefs(realRoot, seeds, {
        useSerenaLsp: Boolean(params.useSerenaLsp),
      });
      for (const rel of hop.addedFiles) {
        tryAddOutline(rel);
      }
    } catch {
      // ignore
    }
  }

  // Fill remaining outline budget with next highest-ranked scoped neighbors & manifests
  for (const item of scored) {
    if (outlineBytes >= outlineBudget) break;
    tryAddOutline(item.relPath);
  }

  const fullRelPaths = Array.from(fullSet).sort((a, b) => a.localeCompare(b));
  const outlineRelPaths = Array.from(outlineSet).sort((a, b) => a.localeCompare(b));

  // Balanced workspace file map so model knows exact paths across all directories for `[NEED_FILES: ...]`
  const scopedTreePaths = textCandidates
    .filter((f) => !scopeRelPrefix || f.relPath.startsWith(scopeRelPrefix))
    .map((f) => f.relPath);
  const workspaceTreeOverview = buildCompactDirectoryTreeOverview(
    scopedTreePaths,
    params.treeMaxPaths ?? 140
  );

  return {
    fullRelPaths,
    outlineRelPaths,
    workspaceTreeOverview,
    summary: `원문 ${fullRelPaths.length}개 + AST 시그니처 ${outlineRelPaths.length}개`,
  };
}

export async function selectAutoContextFiles(params: {
  workspaceRoot: string;
  scopeCwd: string | null;
  focusFilePath?: string | null;
  userMessage: string;
  attachedFullPaths: string[];
  touchedRelPaths: string[];
  strategy: ContextSelectionStrategy;
}): Promise<{
  selectedRelPaths: string[];
  summary: string;
}> {
  const plan = await selectEcoContextPlan({
    workspaceRoot: params.workspaceRoot,
    scopeCwd: params.scopeCwd,
    focusFilePath: params.focusFilePath,
    userMessage: params.userMessage,
    attachedFullPaths: params.attachedFullPaths,
    touchedRelPaths: params.touchedRelPaths,
    fullByteBudget:
      params.strategy === "full-scope"
        ? 450_000
        : params.strategy === "minimal"
          ? 36_000
          : 56_000,
    outlineByteBudget: 0,
  });
  return {
    selectedRelPaths: plan.fullRelPaths,
    summary: `자동 선별 ${plan.fullRelPaths.length}개 파일 (${params.strategy})`,
  };
}
