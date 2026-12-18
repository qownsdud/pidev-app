import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  DoctorCheckItem,
  DoctorReport,
  OllamaPullProgress,
} from "../../src/types/pidevBridge.ts";
import type { AgyQuotaSnapshot } from "../agy/agyQuotaService.ts";
import { AgyQuotaService } from "../agy/agyQuotaService.ts";
import { buildClaudeDoctorCheck } from "../auditor/auditorRoutes.ts";
import { checkOllamaModels, resolveInstalledOllamaModel } from "../patch/neuralMergeFallback.ts";
import {
  enrichProcessPath,
  findExecutable,
  getPaths,
} from "../shared/paths.ts";

const SERENA_SAFE_MJS_CONTENT = `#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const home = fs.realpathSync(os.homedir());
const emptyWs = path.join(home, ".cache", "open-harness", "empty-workspace");
const isWin = process.platform === "win32";

function isUnsafe(dir) {
  let r;
  try { r = fs.realpathSync(path.resolve(dir)); } catch { r = path.resolve(dir); }
  if (r === path.parse(r).root || r === home) return true;
  if (!isWin) return r === "/home" || r === "/tmp";
  return r.toLowerCase() === path.dirname(home).toLowerCase() || r.toLowerCase() === os.tmpdir().toLowerCase();
}

const exe = isWin ? "serena.exe" : "serena";
const candidates = [
  path.join(home, ".local", "bin", exe),
  exe,
];
const serenaBin = candidates.find((c) => c === exe || fs.existsSync(c)) || exe;
const projectArgs = isUnsafe(process.cwd())
  ? (fs.mkdirSync(emptyWs, { recursive: true }), ["--project", emptyWs])
  : ["--project-from-cwd"];

const child = spawn(
  serenaBin,
  [
    "start-mcp-server",
    "--context", "ide-assistant",
    "--agent-interface", "tools",
    "--open-web-dashboard", "False",
    "--enable-web-dashboard", "False",
    "--enable-gui-log-window", "False",
    ...projectArgs,
    ...process.argv.slice(2),
  ],
  { stdio: "inherit", env: process.env, windowsHide: true }
);
child.on("error", (err) => {
  process.stderr.write("serena-safe-mcp: " + err.message + "\\n");
  process.exit(1);
});
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => { if (!child.killed) child.kill(sig); });
}
child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 0)));
`;

function probeBinaryVersion(name: string, args = ["--version"]): {
  found: boolean;
  binPath: string | null;
  version: string;
} {
  const binPath = findExecutable(name);
  if (!binPath) {
    return { found: false, binPath: null, version: "not installed" };
  }
  const res = spawnSync(binPath, args, {
    encoding: "utf8",
    timeout: 8000,
    windowsHide: true,
    shell: process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binPath),
  });
  const out = ((res.stdout || "") + "\n" + (res.stderr || "")).trim();
  const firstLine = out.split(/\r?\n/)[0]?.trim() || binPath;
  return {
    found: res.status === 0 || Boolean(firstLine),
    binPath,
    version: firstLine,
  };
}

export function runEnvironmentSetup({ centralSerena = true } = {}): {
  ok: boolean;
  actions: string[];
} {
  enrichProcessPath();
  const paths = getPaths();
  const actions: string[] = [];

  fs.mkdirSync(paths.openHarnessCfg, { recursive: true });
  fs.mkdirSync(paths.emptyWorkspace, { recursive: true });
  fs.mkdirSync(paths.serenaDir, { recursive: true });

  // 1. Write standalone Serena safe wrapper (with execute_shell_command disabled)
  fs.writeFileSync(paths.serenaSafeScript, SERENA_SAFE_MJS_CONTENT, {
    encoding: "utf8",
    mode: 0o755,
  });
  actions.push(`wrote ${paths.serenaSafeScript}`);

  // 2. Write Serena LSP central configuration
  const serenaLocationLine = centralSerena
    ? `project_serena_folder_location: "${path.join(paths.serenaProjectsDir, "$projectFolderName").replace(/\\/g, "/")}"\n`
    : "";
  const serenaYml = `language_backend: LSP
agent_interface: tools
gui_log_window: false
web_dashboard: false
web_dashboard_open_on_launch: false
${serenaLocationLine}excluded_tools:
  - execute_shell_command
ignored_paths:
  - build
  - install
  - log
  - dist
  - dist-electron
  - release
  - .venv
  - node_modules
  - __pycache__
  - .git
projects: []
`;
  fs.writeFileSync(paths.serenaConfigYml, serenaYml, "utf8");
  actions.push(`wrote ${paths.serenaConfigYml}`);

  return { ok: true, actions };
}

export async function runDoctorDiagnostics(opts: {
  quotaSnapshot?: AgyQuotaSnapshot;
  ollamaBaseUrl?: string;
  neuralMergeModel?: string;
} = {}): Promise<DoctorReport> {
  enrichProcessPath();
  const paths = getPaths();
  const checks: DoctorCheckItem[] = [];

  // 1. Node 24
  const nodeVer = process.versions.node;
  const [maj, min] = nodeVer.split(".").map(Number);
  const nodeOk = maj > 24 || (maj === 24 && min >= 15);
  checks.push({
    id: "node",
    name: "Node 24",
    ok: nodeOk,
    detail: `v${nodeVer} (requires >=24.15.0)`,
  });

  // 2. Antigravity CLI (`agy`) & Google AI Pro Auth/Quota
  const agy = probeBinaryVersion("agy");
  checks.push({
    id: "agy",
    name: "Antigravity CLI (agy)",
    ok: agy.found,
    detail: agy.found
      ? `${agy.version} (${agy.binPath}) — Eco 1-Shot & Deep Agent 인앱 엔진`
      : "미설치 (~/.gemini/bin/agy 확인 필요)",
  });

  const quota =
    opts.quotaSnapshot ||
    (agy.found ? await new AgyQuotaService().getQuotaSnapshot(false) : null);

  if (quota) {
    checks.push({
      id: "agy-quota",
      name: "Google AI 인증 & 쿼터",
      ok: quota.loggedIn,
      warn: !quota.loggedIn,
      detail: quota.loggedIn
        ? quota.summaryLabel
        : quota.error || "로그인이 필요합니다 (좌측 하단 Login 클릭 또는 터미널 `agy acp --login`)",
    });
  }

  // 3. uv
  const uv = probeBinaryVersion("uv");
  checks.push({
    id: "uv",
    name: "uv",
    ok: uv.found,
    detail: uv.found ? uv.version : "미설치 (install.sh 실행 권장)",
  });

  // 4. Serena LSP
  const serena = probeBinaryVersion("serena");
  const hasSerenaCfg = fs.existsSync(paths.serenaConfigYml);
  checks.push({
    id: "serena",
    name: "Serena LSP",
    ok: serena.found,
    warn: serena.found && !hasSerenaCfg,
    detail: serena.found
      ? `${serena.version}${hasSerenaCfg ? " (central config OK)" : " (Run Setup 권장)"}`
      : "미설치 — 정적 AST 참조 그래프 및 검증 커맨드로 폴백 동작",
  });

  // 5. RTK
  const rtk = probeBinaryVersion("rtk");
  checks.push({
    id: "rtk",
    name: "RTK",
    ok: rtk.found,
    warn: !rtk.found,
    detail: rtk.found
      ? rtk.version
      : "미설치 — 내장 ANSI 제거/중복 라인 폴딩 압축기로 폴백 동작",
  });

  // 6. mpatch
  const mpatch = probeBinaryVersion("mpatch");
  checks.push({
    id: "mpatch",
    name: "mpatch",
    ok: mpatch.found,
    warn: !mpatch.found,
    detail: mpatch.found
      ? `${mpatch.version} (${mpatch.binPath})`
      : "미설치 — 2차 내장 Pure-TS 퍼지 패처(builtinFuzzyPatcher)로 즉시 폴백 동작",
  });

  // 7. Ollama Server & 8. Osmosis-Apply-1.7B
  const ollamaUrl = opts.ollamaBaseUrl || "http://127.0.0.1:11434";
  const requestedMergeModel = opts.neuralMergeModel || "Osmosis/Osmosis-Apply-1.7B";
  const ollama = await checkOllamaModels(ollamaUrl, 2200);

  checks.push({
    id: "ollama",
    name: "Ollama Server (0쿼터 로컬 보조)",
    ok: ollama.running,
    warn: !ollama.running,
    detail: ollama.running
      ? `실행 중 (${ollamaUrl}, 설치 모델 ${ollama.models.length}개)`
      : `미구동 (${ollamaUrl}) — 선택 사항 (퍼지 패처 및 인앱 에디터로 정상 작동)`,
  });

  const installedMerge = ollama.running
    ? resolveInstalledOllamaModel(ollama.models, requestedMergeModel)
    : null;
  checks.push({
    id: "osmosis-model",
    name: "Osmosis-Apply-1.7B",
    ok: Boolean(installedMerge),
    warn: !installedMerge,
    detail: installedMerge
      ? `설치됨 (${installedMerge})`
      : ollama.running
        ? `미설치 — 아래 [Pull ${requestedMergeModel}] 버튼으로 원클릭 설치 가능 (선택 사항)`
        : "Ollama 구동 후 원클릭 Pull 가능 (선택 사항)",
  });

  checks.push(buildClaudeDoctorCheck());

  const criticalIds = new Set(["node", "agy"]);
  const allCriticalOk = checks
    .filter((c) => criticalIds.has(c.id))
    .every((c) => c.ok);

  return {
    platform: process.platform,
    arch: process.arch,
    home: paths.home,
    allCriticalOk,
    checks,
  };
}

export async function pullOllamaModelWithProgress(
  model: string,
  ollamaBaseUrl = "http://127.0.0.1:11434",
  onProgress?: (ev: OllamaPullProgress) => void
): Promise<{ ok: boolean; error?: string }> {
  const base = ollamaBaseUrl.replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/api/pull`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: model, stream: true }),
    });

    if (!res.ok || !res.body) {
      const msg = `Ollama Pull 실패 (HTTP ${res.status})`;
      onProgress?.({ model, status: msg, percent: 0, done: true, error: msg });
      return { ok: false, error: msg };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf8");
    let buf = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const item = JSON.parse(line) as {
            status?: string;
            completed?: number;
            total?: number;
            error?: string;
          };
          if (item.error) {
            onProgress?.({
              model,
              status: item.error,
              percent: 0,
              done: true,
              error: item.error,
            });
            return { ok: false, error: item.error };
          }
          const completed = Number(item.completed || 0);
          const total = Number(item.total || 0);
          const percent =
            total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
          onProgress?.({
            model,
            status: item.status || "downloading...",
            completed: total > 0 ? completed : undefined,
            total: total > 0 ? total : undefined,
            percent,
            done: item.status === "success",
          });
        } catch {
          // ignore partial json
        }
      }
    }

    onProgress?.({
      model,
      status: "완료",
      percent: 100,
      done: true,
    });
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onProgress?.({
      model,
      status: msg,
      percent: 0,
      done: true,
      error: msg,
    });
    return { ok: false, error: msg };
  }
}
