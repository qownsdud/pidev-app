#!/usr/bin/env node
import { spawn } from "node:child_process";
import { runDoctor } from "./doctor.mjs";
import { runSetup } from "./setup.mjs";
import { startUiServer } from "./ui-server.mjs";
import { isUnsafeRootOrHome } from "./paths.mjs";

const args = process.argv.slice(2);
const cmd = args[0];

if (cmd === "doctor") {
  const withHandshake = args.includes("--handshake");
  const asJson = args.includes("--json");
  const report = await runDoctor({ withHandshake });
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`pidev doctor (${report.platform}/${report.arch}) home=${report.home}`);
    for (const c of report.checks) {
      console.log(`  [${c.ok ? "OK" : "FAIL"}] ${c.name}: ${c.detail}`);
    }
  }
  process.exit(report.allOk ? 0 : 1);
}

if (cmd === "setup") {
  const centralSerena = args.includes("--central-serena");
  const res = runSetup({ centralSerena });
  for (const a of res.actions) console.log(`  - ${a}`);
  process.exit(0);
}

if (cmd === "ui") {
  const portIdx = args.indexOf("--port");
  const port = portIdx !== -1 ? Number(args[portIdx + 1]) || 3742 : 3742;
  const { url } = await startUiServer({ port });
  console.log(`pidev UI running at ${url}`);
  console.log("Press Ctrl+C to stop.");
  process.stdin.resume();
} else {
  // Default: cross-platform `pi` launcher with home guard
  let allowHome = false;
  let adminOrAuth = false;
  const filtered = [];
  const adminSet = new Set([
    "--help", "-h", "--version", "-v",
    "auth", "login", "logout", "config", "mcp", "/login",
  ]);
  for (const a of args) {
    if (a === "--allow-home") allowHome = true;
    else {
      if (adminSet.has(a)) adminOrAuth = true;
      filtered.push(a);
    }
  }

  const cwd = process.cwd();
  if (!allowHome && !adminOrAuth && isUnsafeRootOrHome(cwd)) {
    console.error(`pidev-app: refusing to launch in '${cwd}'. cd into a project directory first (or pass --allow-home).`);
    process.exit(1);
  }

  const child = spawn("pi", filtered, {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  child.on("exit", (code) => process.exit(code ?? 0));
}
