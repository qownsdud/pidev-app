import { type NormalizedFilePatch, toLf } from "./patchNormalizer.ts";

export interface NeuralMergeOptions {
  ollamaBaseUrl?: string;
  model?: string;
  timeoutMs?: number;
}

function normalizeModelId(name: string): string {
  return name.trim().toLowerCase().replace(/:latest$/, "");
}

export async function checkOllamaModels(
  ollamaBaseUrl = "http://127.0.0.1:11434",
  timeoutMs = 2500
): Promise<{ running: boolean; models: string[]; error?: string }> {
  const base = ollamaBaseUrl.replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/api/tags`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return { running: false, models: [], error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as { models?: Array<{ name?: string; model?: string }> };
    const models = (data.models || [])
      .map((m) => String(m.name || m.model || "").trim())
      .filter(Boolean);
    return { running: true, models };
  } catch (err) {
    return {
      running: false,
      models: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function resolveInstalledOllamaModel(
  installedModels: string[],
  requestedModel: string
): string | null {
  const target = normalizeModelId(requestedModel);
  for (const m of installedModels) {
    const norm = normalizeModelId(m);
    if (norm === target || norm.endsWith("/" + target) || target.endsWith("/" + norm)) {
      return m;
    }
  }
  return null;
}

function unwrapMergedCodeOutput(rawOutput: string, hadTrailingNewline: boolean): string {
  let s = toLf(rawOutput).trim();

  // Unwrap <merged_code>...</merged_code> or <code>...</code> if model emitted XML tags
  const xmlMatch = s.match(/^<(?:merged_code|updated_code|code)>([\s\S]*?)<\/(?:merged_code|updated_code|code)>$/i);
  if (xmlMatch) {
    s = xmlMatch[1].trim();
  }

  // Unwrap outer markdown code fence if present
  const fenceMatch = s.match(/^`{3,}[^\n]*\n([\s\S]*?)\n`{3,}$/);
  if (fenceMatch) {
    s = fenceMatch[1];
  }

  if (hadTrailingNewline && !s.endsWith("\n")) {
    s += "\n";
  }
  return s;
}

export async function runNeuralMergeFallback(
  patch: NormalizedFilePatch,
  opts: NeuralMergeOptions = {}
): Promise<{ ok: boolean; contentLf?: string; modelUsed?: string; error?: string }> {
  const baseUrl = (opts.ollamaBaseUrl || "http://127.0.0.1:11434").replace(/\/+$/, "");
  const requestedModel = opts.model || "Osmosis/Osmosis-Apply-1.7B";
  const timeoutMs = opts.timeoutMs ?? 45_000;

  const status = await checkOllamaModels(baseUrl, 2500);
  if (!status.running) {
    return {
      ok: false,
      error: "로컬 Ollama 서버가 실행 중이지 않습니다 (수동 병합 모드로 전환).",
    };
  }

  const matchedModel = resolveInstalledOllamaModel(status.models, requestedModel);
  if (!matchedModel) {
    return {
      ok: false,
      error: `Ollama에 '${requestedModel}' 모델이 설치되어 있지 않습니다 (Doctor 모달에서 Pull 가능).`,
    };
  }

  const prompt = [
    "You are a deterministic code merge engine. Apply the <update> patch onto the <code> original file and output ONLY the complete updated file content with zero omissions or markdown prose.",
    `File path: ${patch.relPath}`,
    "<code>",
    patch.originalContentLf,
    "</code>",
    "<update>",
    patch.rawPatchSnippet,
    "</update>",
    "Output the complete merged file inside <merged_code>...</merged_code>:",
  ].join("\n");

  try {
    const res = await fetch(`${baseUrl}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: matchedModel,
        prompt,
        stream: false,
        options: {
          temperature: 0,
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      return { ok: false, error: `Ollama generate 실패 (HTTP ${res.status})` };
    }

    const data = (await res.json()) as { response?: string };
    const rawResp = String(data.response || "");
    if (!rawResp.trim()) {
      return { ok: false, error: "신경망 병합 모델이 빈 응답을 반환했습니다." };
    }

    const hadTrailingNewline = patch.originalContentLf.endsWith("\n");
    const mergedLf = unwrapMergedCodeOutput(rawResp, hadTrailingNewline);

    if (!mergedLf.trim()) {
      return { ok: false, error: "병합 결과가 비어 있어 안전을 위해 적용을 보류했습니다." };
    }

    if (
      /\.\.\.\s*existing\s+code\s*\.\.\./i.test(mergedLf) &&
      !/\.\.\.\s*existing\s+code\s*\.\.\./i.test(patch.originalContentLf)
    ) {
      return {
        ok: false,
        error: "병합 결과에 생략 플레이스홀더(... existing code ...)가 포함되어 보류했습니다.",
      };
    }

    return {
      ok: true,
      contentLf: mergedLf,
      modelUsed: matchedModel,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
