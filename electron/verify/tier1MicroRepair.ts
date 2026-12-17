import fs from "node:fs";
import type {
  FilePatchOutcome,
  Tier1RepairAttempt,
  VerifyReport,
  WorkspaceSettings,
} from "../../src/types/pidevBridge.ts";
import { PATCH_OUTPUT_CONTRACT } from "../context/contextPackager.ts";
import { applyBuiltinFuzzyPatch } from "../patch/builtinFuzzyPatcher.ts";
import { runMpatchOnFile } from "../patch/mpatchRunner.ts";
import { checkOllamaModels, resolveInstalledOllamaModel } from "../patch/neuralMergeFallback.ts";
import { normalizePatches, restoreEol } from "../patch/patchNormalizer.ts";
import { assertInsideWorkspace } from "../shared/workspaceStore.ts";
import { runVerifyGate } from "./verifyGate.ts";

export const MAX_MICRO_RETRIES = 2;

export function isEligibleForTier1MicroRepair(
  report: VerifyReport,
  patchedRelPaths: string[]
): { eligible: boolean; affectedFiles: string[]; errorCount: number; reason: string } {
  if (report.passed) {
    return { eligible: false, affectedFiles: [], errorCount: 0, reason: "already-passed" };
  }

  const patchedSet = new Set(patchedRelPaths);
  const allErrors = report.serenaErrors;

  if (allErrors.length === 0) {
    // Non-zero exit code without parseable line errors: eligible only if <= 2 patched files
    if (patchedRelPaths.length > 0 && patchedRelPaths.length <= 2) {
      return {
        eligible: true,
        affectedFiles: patchedRelPaths,
        errorCount: 1,
        reason: "localized-command-failure",
      };
    }
    return {
      eligible: false,
      affectedFiles: [],
      errorCount: 4,
      reason: "unlocalized-command-failure",
    };
  }

  const outsidePatched = allErrors.some((d) => !patchedSet.has(d.relPath));
  if (outsidePatched) {
    return {
      eligible: false,
      affectedFiles: [],
      errorCount: allErrors.length,
      reason: "errors-outside-patched-files",
    };
  }

  if (allErrors.length > 3) {
    return {
      eligible: false,
      affectedFiles: [],
      errorCount: allErrors.length,
      reason: `too-many-errors (${allErrors.length} > 3)`,
    };
  }

  const affectedFiles = Array.from(new Set(allErrors.map((e) => e.relPath)));
  return {
    eligible: true,
    affectedFiles,
    errorCount: allErrors.length,
    reason: "localized-errors",
  };
}

async function requestMicroRepairDiff(
  workspaceRoot: string,
  affectedFiles: string[],
  report: VerifyReport,
  settings: WorkspaceSettings
): Promise<{ ok: boolean; provider: "ollama" | "custom-api"; model: string; responseText: string; error?: string }> {
  const fileBlocks: string[] = [];
  for (const rel of affectedFiles) {
    try {
      const { fullPath, normalizedRel } = assertInsideWorkspace(workspaceRoot, rel);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const txt = fs.readFileSync(fullPath, "utf8").replace(/\r\n?/g, "\n");
        fileBlocks.push(`### File: \`${normalizedRel}\`\n\`\`\`\n${txt}\n\`\`\``);
      }
    } catch {
      // skip
    }
  }

  const diagSummary = report.serenaErrors
    .map(
      (d) =>
        `- ${d.relPath}:${d.line}${d.symbol ? ` (${d.symbol})` : ""}: ${d.message}`
    )
    .join("\n");

  const prompt = [
    "Fix the following localized compilation/lint/test errors in the provided file(s).",
    "Modify ONLY what is required to resolve the errors.",
    "",
    "# Current File(s)",
    fileBlocks.join("\n\n"),
    "",
    "# Error Diagnostics",
    diagSummary || "(See command log below)",
    report.compressedLog ? `\n# Command Output\n\`\`\`\n${report.compressedLog}\n\`\`\`` : "",
    "",
    PATCH_OUTPUT_CONTRACT,
  ].join("\n");

  // 1. Custom OpenAI/Gemini-compatible API endpoint if configured by user
  const customEndpoint = (settings.customRepairEndpoint || "").trim();
  if (customEndpoint) {
    const model = (settings.customRepairApiModel || "gpt-4.1-mini").trim();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (settings.customRepairApiKey) {
      headers.Authorization = `Bearer ${settings.customRepairApiKey.trim()}`;
    }

    try {
      const res = await fetch(customEndpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model,
          temperature: 0,
          messages: [{ role: "user", content: prompt }],
        }),
        signal: AbortSignal.timeout(45_000),
      });
      if (!res.ok) {
        return {
          ok: false,
          provider: "custom-api",
          model,
          responseText: "",
          error: `Custom API HTTP ${res.status}`,
        };
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const text =
        data.choices?.[0]?.message?.content ||
        data.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("\n") ||
        "";
      return {
        ok: Boolean(text.trim()),
        provider: "custom-api",
        model,
        responseText: text,
        error: text.trim() ? undefined : "Empty response from Custom API",
      };
    } catch (err) {
      return {
        ok: false,
        provider: "custom-api",
        model,
        responseText: "",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // 2. Local Ollama coder model
  const baseUrl = (settings.ollamaBaseUrl || "http://127.0.0.1:11434").replace(/\/+$/, "");
  const requestedModel = (settings.tier1RepairModel || "qwen2.5-coder:7b").trim();
  const status = await checkOllamaModels(baseUrl, 2500);
  if (!status.running) {
    return {
      ok: false,
      provider: "ollama",
      model: requestedModel,
      responseText: "",
      error: "Ollama 서버가 구동 중이지 않습니다.",
    };
  }
  const matched = resolveInstalledOllamaModel(status.models, requestedModel);
  if (!matched) {
    return {
      ok: false,
      provider: "ollama",
      model: requestedModel,
      responseText: "",
      error: `Ollama 모델 '${requestedModel}' 미설치`,
    };
  }

  try {
    const res = await fetch(`${baseUrl}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: matched,
        prompt,
        stream: false,
        options: { temperature: 0 },
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        provider: "ollama",
        model: matched,
        responseText: "",
        error: `Ollama HTTP ${res.status}`,
      };
    }
    const data = (await res.json()) as { response?: string };
    const text = String(data.response || "");
    return {
      ok: Boolean(text.trim()),
      provider: "ollama",
      model: matched,
      responseText: text,
      error: text.trim() ? undefined : "Empty response from Ollama",
    };
  } catch (err) {
    return {
      ok: false,
      provider: "ollama",
      model: matched,
      responseText: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runTier1MicroRepairLoop(
  workspaceRoot: string,
  initialOutcomes: FilePatchOutcome[],
  initialReport: VerifyReport,
  settings: WorkspaceSettings
): Promise<{
  finalReport: VerifyReport;
  attempts: Tier1RepairAttempt[];
  updatedOutcomes: FilePatchOutcome[];
}> {
  const attempts: Tier1RepairAttempt[] = [];
  let currentReport = initialReport;
  const outcomesMap = new Map<string, FilePatchOutcome>();
  for (const o of initialOutcomes) outcomesMap.set(o.relPath, { ...o });

  if (!settings.tier1AutoRepair || currentReport.passed) {
    return {
      finalReport: currentReport,
      attempts,
      updatedOutcomes: Array.from(outcomesMap.values()),
    };
  }

  const patchedRelPaths = initialOutcomes
    .filter((o) => o.applied && o.operation !== "delete")
    .map((o) => o.relPath);

  for (let attempt = 1; attempt <= MAX_MICRO_RETRIES; attempt++) {
    const check = isEligibleForTier1MicroRepair(currentReport, patchedRelPaths);
    if (!check.eligible) {
      break;
    }

    const gen = await requestMicroRepairDiff(
      workspaceRoot,
      check.affectedFiles,
      currentReport,
      settings
    );
    if (!gen.ok) {
      attempts.push({
        attempt,
        provider: gen.provider,
        model: gen.model,
        patchedFiles: [],
        passed: false,
        summary: gen.error || "수리 패치 생성 실패",
      });
      break;
    }

    let normalized;
    try {
      normalized = normalizePatches(workspaceRoot, gen.responseText);
    } catch (err) {
      attempts.push({
        attempt,
        provider: gen.provider,
        model: gen.model,
        patchedFiles: [],
        passed: false,
        summary: err instanceof Error ? err.message : "패치 정규화 실패",
      });
      break;
    }

    const allowedSet = new Set(patchedRelPaths);
    const touchedInAttempt: string[] = [];

    for (const p of normalized) {
      // Micro-repair is strictly restricted to files touched in this Shot
      if (!allowedSet.has(p.relPath) || p.operation !== "modify") continue;

      const mpatchRes = await runMpatchOnFile(p);
      let nextContentLf: string | null = mpatchRes.ok ? mpatchRes.contentLf ?? null : null;
      if (nextContentLf === null) {
        const fuzzyRes = applyBuiltinFuzzyPatch(p);
        if (fuzzyRes.ok) nextContentLf = fuzzyRes.contentLf;
      }

      if (nextContentLf !== null) {
        fs.writeFileSync(p.fullPath, restoreEol(nextContentLf, p.originalEol), "utf8");
        touchedInAttempt.push(p.relPath);
        const prevOutcome = outcomesMap.get(p.relPath);
        if (prevOutcome) {
          prevOutcome.afterContent = nextContentLf;
        }
      }
    }

    if (touchedInAttempt.length === 0) {
      attempts.push({
        attempt,
        provider: gen.provider,
        model: gen.model,
        patchedFiles: [],
        passed: false,
        summary: "유효한 국소 수리 헝크가 적용되지 않았습니다.",
      });
      break;
    }

    currentReport = await runVerifyGate(workspaceRoot, patchedRelPaths, settings);
    attempts.push({
      attempt,
      provider: gen.provider,
      model: gen.model,
      patchedFiles: touchedInAttempt,
      passed: currentReport.passed,
      summary: currentReport.passed
        ? `시도 #${attempt}에서 자동 수리 및 검증 통과`
        : `시도 #${attempt} 후 에러 잔존 (${currentReport.serenaErrors.length}건)`,
    });

    if (currentReport.passed) {
      break;
    }
  }

  return {
    finalReport: currentReport,
    attempts,
    updatedOutcomes: Array.from(outcomesMap.values()),
  };
}
