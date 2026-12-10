import fs from "node:fs";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { getPaths } from "./paths.mjs";

function runCmd(cmd, args, timeout = 15000) {
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout,
    windowsHide: true,
    shell: process.platform === "win32",
  });
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
    error: res.error ? res.error.message : null,
  };
}

export function mcpHandshake(cmd, args, cwd, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: process.platform === "win32",
    });

    let buf = "";
    let stderr = "";
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        proc.kill("SIGTERM");
      } catch {}
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, error: `timeout after ${timeoutMs}ms`, stderr });
    }, timeoutMs);

    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    proc.on("error", (err) => {
      finish({ ok: false, error: err.message, stderr });
    });

    proc.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, "").trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1 && msg.result) {
            proc.stdin.write(
              JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"
            );
            proc.stdin.write(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n"
            );
          } else if (msg.id === 2 && msg.result) {
            const tools = (msg.result.tools || []).map((t) => t.name);
            finish({ ok: true, tools });
          }
        } catch {}
      }
    });

    proc.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "pidev-doctor", version: "0.1.0" },
        },
      }) + "\n"
    );
  });
}

export async function runDoctor({ withHandshake = false } = {}) {
  const paths = getPaths();
  const checks = [];

  // 1. Node version
  const nodeVer = process.versions.node;
  const [maj, min] = nodeVer.split(".").map(Number);
  checks.push({
    name: "node",
    ok: maj > 24 || (maj === 24 && min >= 15),
    detail: `v${nodeVer} (requires >=24.15.0)`,
  });

  // 2. CLI binaries
  for (const [name, args] of [
    ["uv", ["--version"]],
    ["pi", ["--version"]],
    ["rtk", ["--version"]],
    ["context-mode", ["--version"]],
    ["serena", ["--version"]],
  ]) {
    const r = runCmd(name, args);
    checks.push({
      name,
      ok: r.ok,
      detail: r.ok ? r.stdout.split("\n")[0] : r.error || r.stderr || `exit ${r.status}`,
    });
  }

  // 3. Config files
  checks.push({
    name: "rtk-extension",
    ok: fs.existsSync(paths.piRtkExt),
    detail: paths.piRtkExt,
  });

  let mcpValid = false;
  let mcpDetail = "missing";
  if (fs.existsSync(paths.piMcpJson)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(paths.piMcpJson, "utf8"));
      const keys = Object.keys(parsed.mcpServers || {});
      mcpValid = keys.includes("context-mode") && keys.includes("serena");
      mcpDetail = `servers: ${keys.join(", ") || "none"}`;
    } catch (e) {
      mcpDetail = `invalid JSON: ${e.message}`;
    }
  }
  checks.push({ name: "pi-mcp-config", ok: mcpValid, detail: mcpDetail });

  checks.push({
    name: "serena-config",
    ok: fs.existsSync(paths.serenaConfigYml),
    detail: paths.serenaConfigYml,
  });

  // 4. Auth status
  const authRes = runCmd("pi", ["auth", "check", "--provider", "google-ai-ultra", "--json"]);
  let authOk = false;
  let authDetail = authRes.stdout || authRes.stderr || "check failed";
  try {
    const parsed = JSON.parse(authRes.stdout);
    authOk = parsed.status === "ready";
    authDetail = `${parsed.provider}: ${parsed.status}${parsed.reason ? ` (${parsed.reason})` : ""}`;
  } catch {}
  checks.push({ name: "auth-google-ai-ultra", ok: authOk, detail: authDetail });

  // 5. Optional live MCP handshake
  if (withHandshake && mcpValid) {
    fs.mkdirSync(paths.emptyWorkspace, { recursive: true });
    const parsed = JSON.parse(fs.readFileSync(paths.piMcpJson, "utf8"));
    for (const [srvName, srv] of Object.entries(parsed.mcpServers || {})) {
      const hs = await mcpHandshake(srv.command, srv.args || [], paths.emptyWorkspace, 30000);
      const blockedShell =
        srvName !== "serena" || !(hs.tools || []).includes("execute_shell_command");
      checks.push({
        name: `mcp-handshake:${srvName}`,
        ok: hs.ok && blockedShell,
        detail: hs.ok
          ? `${hs.tools.length} tools${srvName === "serena" ? (blockedShell ? ", execute_shell_command blocked" : ", WARNING: execute_shell_command exposed") : ""}`
          : hs.error,
      });
    }
  }

  return {
    platform: process.platform,
    arch: process.arch,
    home: paths.home,
    allOk: checks.every((c) => c.ok),
    checks,
  };
}
