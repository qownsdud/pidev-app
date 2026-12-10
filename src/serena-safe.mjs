#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { getPaths, isUnsafeRootOrHome } from "./paths.mjs";

function findSerenaBin(paths) {
  const exe = process.platform === "win32" ? "serena.exe" : "serena";
  const candidates = [
    path.join(paths.localBin, exe),
    path.join(paths.home, ".local", "bin", exe),
    exe,
  ];
  for (const c of candidates) {
    if (c === exe || fs.existsSync(c)) return c;
  }
  return exe;
}

const paths = getPaths();
const serenaBin = findSerenaBin(paths);
const cwd = process.cwd();

const projectArgs = isUnsafeRootOrHome(cwd)
  ? (() => {
      fs.mkdirSync(paths.emptyWorkspace, { recursive: true });
      return ["--project", paths.emptyWorkspace];
    })()
  : ["--project-from-cwd"];

const args = [
  "start-mcp-server",
  "--context",
  "ide-assistant",
  "--agent-interface",
  "tools",
  "--open-web-dashboard",
  "False",
  "--enable-web-dashboard",
  "False",
  "--enable-gui-log-window",
  "False",
  ...projectArgs,
  ...process.argv.slice(2),
];

const child = spawn(serenaBin, args, {
  stdio: "inherit",
  env: process.env,
  windowsHide: true,
});

child.on("error", (err) => {
  process.stderr.write(`pidev-serena-mcp: failed to start '${serenaBin}': ${err.message}\n`);
  process.exit(1);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (!child.killed) child.kill(sig);
  });
}

child.on("exit", (code, signal) => {
  if (signal) process.exit(1);
  process.exit(code ?? 0);
});
