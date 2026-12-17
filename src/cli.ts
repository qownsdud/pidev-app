import { spawn } from "node:child_process";
import { startCompatUiServer } from "../electron/compat/uiCompatServer.ts";
import {
  runDoctorDiagnostics,
  runEnvironmentSetup,
} from "../electron/doctor/doctorService.ts";
import { enrichProcessPath, findExecutable } from "../electron/shared/paths.ts";

enrichProcessPath();

const args = process.argv.slice(2);
const cmd = args[0] || "help";

if (cmd === "doctor") {
  const asJson = args.includes("--json");
  const report = await runDoctorDiagnostics();
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`pidev doctor (${report.platform}/${report.arch}) home=${report.home}`);
    for (const c of report.checks) {
      const badge = c.ok ? "OK" : c.warn ? "WARN" : "FAIL";
      console.log(`  [${badge}] ${c.name}: ${c.detail}`);
    }
  }
  process.exit(report.allCriticalOk ? 0 : 1);
} else if (cmd === "setup") {
  const centralSerena = !args.includes("--no-central-serena");
  const res = runEnvironmentSetup({ centralSerena });
  for (const a of res.actions) {
    console.log(`  - ${a}`);
  }
  process.exit(0);
} else if (cmd === "ui") {
  const portIdx = args.indexOf("--port");
  const port = portIdx !== -1 ? Number(args[portIdx + 1]) || 3742 : 3742;
  const { url } = await startCompatUiServer({ port });
  console.log(`pidev UI running at ${url}`);
  console.log("Press Ctrl+C to stop.");
  process.stdin.resume();
} else if (cmd === "desktop") {
  const desktopBin = findExecutable("pidev-desktop");
  if (desktopBin) {
    const child = spawn(desktopBin, args.slice(1), {
      stdio: "inherit",
      detached: false,
    });
    child.on("exit", (code) => process.exit(code ?? 0));
  } else {
    console.error("pidev-desktop binary not found in PATH. Run `npm run desktop` from repository or `./install.sh`.");
    process.exit(1);
  }
} else {
  console.log(`pidev-app v1.0.0 — Ultra-Low-Quota Antigravity In-App Desktop Console

Usage:
  pidev-app doctor [--json]         Run environment, agy quota & toolchain diagnostics
  pidev-app setup                   Configure Serena LSP central config
  pidev-app ui [--port 3742]        Start local UI server
  pidev-app desktop                 Launch standalone pidev Desktop app
`);
  process.exit(0);
}
