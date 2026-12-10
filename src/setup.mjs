import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { getPaths } from "./paths.mjs";

const AGENTS_RULES = `# Token-Saving & Safe Routing Rules

1. **전체 파일 Read 및 전체 재작성 금지:** 코드 탐색·수정 시 전체 파일을 읽거나 덮어쓰지 말고 \`Serena\`의 \`get_symbols_overview\`, \`find_symbol\`, \`find_referencing_symbols\`, \`replace_symbol_body\`를 최우선 사용한다.
2. **대량 로그·다중 파일 분석 격리:** 대량 로그나 여러 파일을 컨텍스트로 직접 읽지 말고 \`context-mode\`의 \`ctx_execute\`로 샌드박스 실행 후 요약 결과만 출력한다.
3. **빌드 산출물 탐색 금지 및 단일 배치 실행:** \`build/\`, \`install/\`, \`log/\` 등 빌드 산출물 폴더는 직접 탐색하지 않으며, 빌드·테스트 명령은 단일 배치 명령으로 실행한다.
4. **프리픽스 캐시 보존:** 프리픽스 캐시 보존을 위해 과거 대화 히스토리를 재작성하는 요약 호출을 금지한다.
`;

// Self-contained cross-platform Serena safe MCP wrapper written to ~/.config/open-harness/serena-safe-mcp.mjs
const SERENA_SAFE_MJS = `#!/usr/bin/env node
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

function resolveNodeBin() {
  if (!process.versions.electron) {
    return process.execPath;
  }
  const cmd = process.platform === "win32" ? "where" : "which";
  const r = spawnSync(cmd, ["node"], { encoding: "utf8", windowsHide: true });
  if (r.status === 0 && r.stdout.trim()) {
    return r.stdout.trim().split(/\r?\n/)[0].trim();
  }
  return process.platform === "win32" ? "node.exe" : "/usr/bin/node";
}

function resolveContextModeEntry() {
  const npmPrefixRes = spawnSync("npm", ["prefix", "-g"], {
    encoding: "utf8",
    shell: process.platform === "win32",
    windowsHide: true,
  });
  if (npmPrefixRes.status === 0) {
    const prefix = npmPrefixRes.stdout.trim();
    const candidates = [
      path.join(prefix, "lib", "node_modules", "context-mode", "cli.mjs"),
      path.join(prefix, "node_modules", "context-mode", "cli.mjs"),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return fs.realpathSync(c);
    }
  }
  return null;
}

export function runSetup({ centralSerena = true } = {}) {
  const paths = getPaths();
  const actions = [];
  const nodeBin = resolveNodeBin();

  fs.mkdirSync(paths.openHarnessCfg, { recursive: true });
  fs.mkdirSync(paths.emptyWorkspace, { recursive: true });
  fs.mkdirSync(paths.piAgentDir, { recursive: true });
  fs.mkdirSync(paths.serenaDir, { recursive: true });

  // 1. Write AGENTS.md
  fs.writeFileSync(paths.piAgentsMd, AGENTS_RULES, "utf8");
  actions.push(`wrote ${paths.piAgentsMd}`);

  // 2. Write standalone serena-safe-mcp.mjs outside app.asar
  const serenaSafePath = path.join(paths.openHarnessCfg, "serena-safe-mcp.mjs");
  fs.writeFileSync(serenaSafePath, SERENA_SAFE_MJS, { encoding: "utf8", mode: 0o755 });
  actions.push(`wrote ${serenaSafePath}`);

  // 3. Write serena_config.yml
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
  - .venv
  - node_modules
  - __pycache__
  - .git
projects: []
`;
  fs.writeFileSync(paths.serenaConfigYml, serenaYml, "utf8");
  actions.push(`wrote ${paths.serenaConfigYml}`);

  // 4. Configure mcp.json with fully resolved absolute paths
  const existingMcp = fs.existsSync(paths.piMcpJson)
    ? JSON.parse(fs.readFileSync(paths.piMcpJson, "utf8"))
    : { mcpServers: {} };

  const ctxEntry = resolveContextModeEntry();
  if (ctxEntry) {
    existingMcp.mcpServers["context-mode"] = {
      command: nodeBin,
      args: [ctxEntry],
      exposure: "direct",
      description: "Sandboxed code execution (ctx_execute) and SQLite FTS5 indexing",
    };
  }

  existingMcp.mcpServers["serena"] = {
    command: nodeBin,
    args: [serenaSafePath],
    exposure: "direct",
    description: "LSP symbol-level code navigation and editing (Serena)",
  };

  fs.writeFileSync(paths.piMcpJson, JSON.stringify(existingMcp, null, 2) + "\n", "utf8");
  actions.push(`updated ${paths.piMcpJson}`);

  // 5. Register RTK Pi extension if rtk is available
  const rtkRes = spawnSync("rtk", ["init", "-g", "--agent", "pi", "--auto-patch"], {
    encoding: "utf8",
    shell: process.platform === "win32",
    windowsHide: true,
  });
  if (rtkRes.status === 0) {
    actions.push("rtk init -g --agent pi: ok");
  } else {
    actions.push(`rtk init skipped/failed: ${(rtkRes.stderr || rtkRes.stdout || "").trim()}`);
  }

  return { ok: true, actions };
}
