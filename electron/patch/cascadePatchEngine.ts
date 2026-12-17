import fs from "node:fs";
import path from "node:path";
import type {
  FilePatchOutcome,
  PatchStageTag,
  WorkspaceSettings,
} from "../../src/types/pidevBridge.ts";
import { applyBuiltinFuzzyPatch } from "./builtinFuzzyPatcher.ts";
import { CheckpointManager } from "./checkpointManager.ts";
import { runMpatchOnFile } from "./mpatchRunner.ts";
import { runNeuralMergeFallback } from "./neuralMergeFallback.ts";
import {
  type NormalizedFilePatch,
  normalizePatches,
  restoreEol,
} from "./patchNormalizer.ts";

export interface CascadePatchResult {
  outcomes: FilePatchOutcome[];
  allApplied: boolean;
  hasManualMerge: boolean;
  unifiedAppliedDiff: string;
}

function buildCompactFileDiffSummary(outcome: FilePatchOutcome): string {
  if (outcome.operation === "delete") {
    return `--- a/${outcome.relPath}\n+++ /dev/null\n@@ -1 +0,0 @@\n-(deleted file)\n`;
  }
  if (outcome.operation === "create") {
    const lines = outcome.afterContent.split("\n");
    const body = lines.slice(0, 120).map((l) => `+${l}`).join("\n");
    return `--- /dev/null\n+++ b/${outcome.relPath}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`;
  }
  return outcome.rawPatchSnippet;
}

async function evaluateSingleFileCascade(
  patch: NormalizedFilePatch,
  settings: Pick<WorkspaceSettings, "ollamaBaseUrl" | "neuralMergeModel">
): Promise<FilePatchOutcome> {
  if (patch.operation === "delete") {
    return {
      relPath: patch.relPath,
      fullPath: patch.fullPath,
      operation: "delete",
      stage: "direct-delete",
      applied: true,
      needsManualMerge: false,
      beforeContent: patch.originalContentLf,
      afterContent: "",
      rawPatchSnippet: patch.rawPatchSnippet,
      eol: patch.originalEol,
    };
  }

  if (patch.operation === "create") {
    const created = applyBuiltinFuzzyPatch(patch);
    return {
      relPath: patch.relPath,
      fullPath: patch.fullPath,
      operation: "create",
      stage: "direct-new",
      applied: created.ok,
      needsManualMerge: !created.ok,
      beforeContent: "",
      afterContent: created.contentLf,
      rawPatchSnippet: patch.rawPatchSnippet,
      eol: "LF",
      error: created.error,
    };
  }

  // Step 2A: Primary patcher — Romelium/mpatch binary
  const mpatchRes = await runMpatchOnFile(patch);
  if (mpatchRes.ok && mpatchRes.contentLf !== undefined) {
    return {
      relPath: patch.relPath,
      fullPath: patch.fullPath,
      operation: "modify",
      stage: "mpatch",
      applied: true,
      needsManualMerge: false,
      beforeContent: patch.originalContentLf,
      afterContent: mpatchRes.contentLf,
      rawPatchSnippet: patch.rawPatchSnippet,
      eol: patch.originalEol,
    };
  }

  // Step 2B: Secondary patcher — Built-in Pure-TS Fuzzy Context / Indentation / Wildcard Matcher
  const fuzzyRes = applyBuiltinFuzzyPatch(patch);
  if (fuzzyRes.ok) {
    return {
      relPath: patch.relPath,
      fullPath: patch.fullPath,
      operation: "modify",
      stage: "fuzzy-ts",
      applied: true,
      needsManualMerge: false,
      beforeContent: patch.originalContentLf,
      afterContent: fuzzyRes.contentLf,
      rawPatchSnippet: patch.rawPatchSnippet,
      eol: patch.originalEol,
    };
  }

  // Step 3: Tertiary patcher — Local Neural Fast-Apply (Ollama Osmosis-Apply-1.7B)
  const neuralRes = await runNeuralMergeFallback(patch, {
    ollamaBaseUrl: settings.ollamaBaseUrl,
    model: settings.neuralMergeModel,
  });
  if (neuralRes.ok && neuralRes.contentLf !== undefined) {
    return {
      relPath: patch.relPath,
      fullPath: patch.fullPath,
      operation: "modify",
      stage: "neural-1.7b",
      applied: true,
      needsManualMerge: false,
      beforeContent: patch.originalContentLf,
      afterContent: neuralRes.contentLf,
      rawPatchSnippet: patch.rawPatchSnippet,
      eol: patch.originalEol,
    };
  }

  // Safe fallback: NEEDS_MANUAL_MERGE (never corrupts disk file; opens in Side-by-Side DiffReviewEditor)
  const stage: PatchStageTag = "manual-merge";
  return {
    relPath: patch.relPath,
    fullPath: patch.fullPath,
    operation: "modify",
    stage,
    applied: false,
    needsManualMerge: true,
    beforeContent: patch.originalContentLf,
    afterContent: patch.originalContentLf,
    rawPatchSnippet: patch.rawPatchSnippet,
    eol: patch.originalEol,
    error: `${fuzzyRes.error || "퍼지 매칭 실패"} | ${neuralRes.error || "신경망 병합 불가"}`,
  };
}

export async function previewCascadePatch(
  workspaceRoot: string,
  rawResponse: string,
  settings: Pick<WorkspaceSettings, "ollamaBaseUrl" | "neuralMergeModel">
): Promise<CascadePatchResult> {
  const normalized = normalizePatches(workspaceRoot, rawResponse);
  if (normalized.length === 0) {
    throw new Error("응답 텍스트에서 유효한 패치 블록([PIDEV-PATCH-V1], Unified Diff, SEARCH/REPLACE)을 찾지 못했습니다.");
  }

  const outcomes: FilePatchOutcome[] = [];
  for (const patch of normalized) {
    const out = await evaluateSingleFileCascade(patch, settings);
    outcomes.push(out);
  }

  const allApplied = outcomes.every((o) => o.applied && !o.needsManualMerge);
  const hasManualMerge = outcomes.some((o) => o.needsManualMerge);
  const unifiedAppliedDiff = outcomes.map(buildCompactFileDiffSummary).join("\n");

  return {
    outcomes,
    allApplied,
    hasManualMerge,
    unifiedAppliedDiff,
  };
}

export function commitEvaluatedOutcomesToDisk(
  workspaceRoot: string,
  shotId: string,
  outcomes: FilePatchOutcome[],
  checkpointManager: CheckpointManager
): { checkpointCreated: boolean } {
  const targetRelPaths = outcomes.map((o) => o.relPath);
  checkpointManager.createCheckpoint(workspaceRoot, shotId, targetRelPaths);

  for (const out of outcomes) {
    if (!out.applied || out.needsManualMerge) {
      // Never overwrite files marked NEEDS_MANUAL_MERGE
      continue;
    }

    if (out.operation === "delete") {
      if (fs.existsSync(out.fullPath)) {
        fs.unlinkSync(out.fullPath);
      }
    } else {
      fs.mkdirSync(path.dirname(out.fullPath), { recursive: true });
      const finalDiskText = restoreEol(out.afterContent, out.eol);
      const tmpFile = `${out.fullPath}.pidev-apply.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpFile, finalDiskText, "utf8");
      fs.renameSync(tmpFile, out.fullPath);
    }
  }

  return { checkpointCreated: true };
}

export async function executeCascadePatchWithCheckpoint(
  workspaceRoot: string,
  shotId: string,
  rawResponse: string,
  settings: Pick<WorkspaceSettings, "ollamaBaseUrl" | "neuralMergeModel">,
  checkpointManager: CheckpointManager
): Promise<CascadePatchResult & { checkpointCreated: boolean }> {
  const preview = await previewCascadePatch(workspaceRoot, rawResponse, settings);
  const { checkpointCreated } = commitEvaluatedOutcomesToDisk(
    workspaceRoot,
    shotId,
    preview.outcomes,
    checkpointManager
  );
  return {
    ...preview,
    checkpointCreated,
  };
}
