import fs from "node:fs";
import path from "node:path";
import type { NeedFileRequest } from "../agy/agyEngine.ts";
import type { LineRange } from "./targetSymbolSlicer.ts";
import type { TaskComplexityTier } from "./tokenBudgetController.ts";

export interface ElasticVisionPolicy {
  /** Maximum `[NEED_FILES]` bounce rounds permitted in Eco gear (`1..3`). */
  maxBounces: number;
  /** Maximum total bytes allowed for explicitly promoted/requested target files. */
  promotedByteBudget: number;
  /** Maximum file entries shown in `workspaceTreeOverview` before directory folding. */
  treeMaxPaths: number;
  /** Whether 1-hop outline discovery should query live Serena LSP in addition to static imports. */
  useSerenaOneHop: boolean;
  /** Human-readable policy tag for diagnostics/telemetry. */
  policyLabel: string;
}

/**
 * Computes an adaptive context & bounce policy:
 * - Routine single-file/localized edits (`trivial`) keep strict 0-token 1-bounce compression.
 * - Multi-module / architectural / post-VerifyGate-failure tasks elastically expand bounce depth
 *   and promoted file budget while reusing Warm Stream KV cache (`cache_read_tokens`).
 */
export function computeElasticVisionPolicy(params: {
  tier: TaskComplexityTier;
  resolvedGear: "eco" | "agent";
  isRetryOrDelta?: boolean;
  hadRecentVerifyFailure?: boolean;
  targetFileCount: number;
}): ElasticVisionPolicy {
  const highDifficulty =
    params.tier === "complex" ||
    Boolean(params.isRetryOrDelta) ||
    Boolean(params.hadRecentVerifyFailure) ||
    params.resolvedGear === "agent" ||
    params.targetFileCount >= 4;

  if (highDifficulty) {
    return {
      maxBounces: 3,
      promotedByteBudget: 260_000,
      treeMaxPaths: 260,
      useSerenaOneHop: true,
      policyLabel: "elastic-expanded (maxBounces=3, 260KB)",
    };
  }

  if (params.tier === "standard" || params.targetFileCount >= 2) {
    return {
      maxBounces: 2,
      promotedByteBudget: 180_000,
      treeMaxPaths: 180,
      useSerenaOneHop: false,
      policyLabel: "elastic-standard (maxBounces=2, 180KB)",
    };
  }

  return {
    maxBounces: 1,
    promotedByteBudget: 120_000,
    treeMaxPaths: 120,
    useSerenaOneHop: false,
    policyLabel: "eco-tight (maxBounces=1, 120KB)",
  };
}

function rangesOverlapOrContain(existing: LineRange[], req: LineRange): boolean {
  return existing.some((r) => r.startLine <= req.startLine && r.endLine >= req.endLine);
}

/**
 * Deduplicates `[NEED_FILES]` requests across multi-bounce turns so the model cannot
 * re-request files/line-ranges already sent in full or enter an infinite bounce cycle.
 */
export function filterNewNeedFilesRequests(params: {
  requests: NeedFileRequest[];
  workspaceRoot: string;
  alreadyForcedFull: Set<string>;
  alreadyRequestedRanges: Map<string, LineRange[]>;
  warmSentHashes?: Map<string, string>;
}): NeedFileRequest[] {
  const accepted: NeedFileRequest[] = [];
  const realRoot = fs.existsSync(params.workspaceRoot)
    ? fs.realpathSync(params.workspaceRoot)
    : path.resolve(params.workspaceRoot);

  for (const raw of params.requests) {
    const cleanRel = raw.relPath.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!cleanRel || cleanRel.includes("..") || path.isAbsolute(cleanRel)) continue;

    let full: string;
    try {
      full = fs.realpathSync(path.resolve(realRoot, cleanRel));
      if (full !== realRoot && !full.startsWith(realRoot + path.sep)) continue;
      if (!fs.statSync(full).isFile()) continue;
    } catch {
      continue;
    }

    const normRel = path.relative(realRoot, full).replace(/\\/g, "/");
    const warmEntry = params.warmSentHashes?.get(normRel) || "";

    // Already sent 100% unsliced in this turn or warm stream
    if (params.alreadyForcedFull.has(normRel) || warmEntry.startsWith("full:")) {
      continue;
    }

    if (raw.startLine && raw.endLine) {
      const prevRanges = params.alreadyRequestedRanges.get(normRel) || [];
      if (rangesOverlapOrContain(prevRanges, { startLine: raw.startLine, endLine: raw.endLine })) {
        continue;
      }
      accepted.push({ relPath: normRel, startLine: raw.startLine, endLine: raw.endLine });
    } else {
      accepted.push({ relPath: normRel });
    }
  }

  return accepted;
}

/**
 * Builds a balanced workspace file map that never blindly cuts off later directories
 * (e.g. `src/`, `tests/`) behind earlier alphabetical directories (`assets/`, `docs/`).
 */
export function buildCompactDirectoryTreeOverview(relPaths: string[], maxPaths = 180): string {
  const sorted = Array.from(new Set(relPaths)).sort((a, b) => a.localeCompare(b));
  if (sorted.length === 0) return "";
  if (sorted.length <= maxPaths) return sorted.join("\n");

  const groups = new Map<string, string[]>();
  for (const p of sorted) {
    const slashIdx = p.indexOf("/");
    const topDir = slashIdx === -1 ? "." : p.slice(0, slashIdx);
    const bucket = groups.get(topDir) || [];
    bucket.push(p);
    groups.set(topDir, bucket);
  }

  const groupKeys = Array.from(groups.keys()).sort((a, b) => {
    if (a === ".") return -1;
    if (b === ".") return 1;
    return a.localeCompare(b);
  });

  const perGroupBase = Math.max(4, Math.floor(maxPaths / Math.max(1, groupKeys.length)));
  const selected: string[] = [];
  const overflowByGroup = new Map<string, string[]>();

  for (const key of groupKeys) {
    const list = groups.get(key)!;
    const take = key === "." ? Math.min(list.length, Math.max(12, perGroupBase)) : Math.min(list.length, perGroupBase);
    selected.push(...list.slice(0, take));
    if (list.length > take) {
      overflowByGroup.set(key, list.slice(take));
    }
  }

  // Distribute remaining budget round-robin across overflowing directories
  let progressed = true;
  while (selected.length < maxPaths && progressed) {
    progressed = false;
    for (const key of groupKeys) {
      if (selected.length >= maxPaths) break;
      const rem = overflowByGroup.get(key);
      if (rem && rem.length > 0) {
        selected.push(rem.shift()!);
        progressed = true;
      }
    }
  }

  selected.sort((a, b) => a.localeCompare(b));
  const summaryLines: string[] = [];
  for (const [key, rem] of overflowByGroup.entries()) {
    if (rem.length > 0) {
      summaryLines.push(`... ${key === "." ? "(root)" : key + "/"} (+${rem.length} more files)`);
    }
  }

  return [...selected, ...summaryLines].join("\n");
}
