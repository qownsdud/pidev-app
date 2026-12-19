import { spawn } from "node:child_process";
import path from "node:path";
import { startCompatUiServer } from "../electron/compat/uiCompatServer.ts";
import { HostGatewayManager } from "../electron/daemon/hostGateway.ts";
import { startPidevd } from "../electron/daemon/pidevdServer.ts";
import {
  runDoctorDiagnostics,
  runEnvironmentSetup,
} from "../electron/doctor/doctorService.ts";
import { enrichProcessPath, findExecutable } from "../electron/shared/paths.ts";

enrichProcessPath();

const invokedName = path.basename(process.argv[1] || "");
const args = process.argv.slice(2);
const defaultCmd = invokedName.startsWith("pidevd") ? "serve" : "help";
const cmd = args[0] && !args[0].startsWith("--") ? args[0] : defaultCmd;

function readFlagValue(flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return undefined;
}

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
} else if (cmd === "serve") {
  const port = Number(readFlagValue("--port")) || 3742;
  const preferTailscale = args.includes("--tailscale");
  const bindHost = readFlagValue("--host") || (preferTailscale ? undefined : "0.0.0.0");
  const explicitToken = readFlagValue("--token");
  const rotateToken = args.includes("--rotate-token");
  const localOnly = args.includes("--local");

  const started = await startPidevd({
    port,
    bindHost: localOnly ? "127.0.0.1" : bindHost,
    preferTailscale,
    pairingToken: explicitToken,
    rotateToken,
    requireAuth: !localOnly || Boolean(explicitToken || rotateToken),
    writeDaemonState: true,
  });

  console.log(`pidevd daemon running (${started.machineId})`);
  console.log(`  Bind URL : ${started.url}`);
  if (started.lanIp && started.bindHost === "0.0.0.0") {
    console.log(`  LAN URL  : http://${started.lanIp}:${started.port}`);
  }
  if (started.tailscaleIp && (started.bindHost === "0.0.0.0" || started.bindHost === started.tailscaleIp)) {
    console.log(`  Tailscale: http://${started.tailscaleIp}:${started.port}`);
  }
  if (started.pairingToken) {
    console.log(`  Pairing Token (disposable): ${started.pairingToken}`);
    const sampleUrl = started.tailscaleIp
      ? `http://${started.tailscaleIp}:${started.port}`
      : started.lanIp
        ? `http://${started.lanIp}:${started.port}`
        : started.url;
    console.log(`  Pair Command : pidev-app pair ${sampleUrl} ${started.pairingToken}`);
  }
  console.log("Press Ctrl+C to stop pidevd.");

  const cleanExit = () => {
    void started.shutdown().finally(() => process.exit(0));
  };
  process.on("SIGINT", cleanExit);
  process.on("SIGTERM", cleanExit);
  process.stdin.resume();
} else if (cmd === "pair") {
  const address = args[1] || "";
  const token = args[2] || "";
  const label = readFlagValue("--label") || address;
  if (!address) {
    console.error("Usage: pidev-app pair <http://host:3742 | ssh://user@host> [token] [--label MyPC]");
    process.exit(1);
  }
  const gw = new HostGatewayManager();
  const entry = gw.addOrUpdateHost({ label, address, token });
  const probe = await gw.probeHostHealth(entry.id, 2500);
  if (probe.online) {
    console.log(`[OK] Paired with ${probe.label} (${probe.health?.machineId || probe.address}, ${probe.latencyMs}ms)`);
    process.exit(0);
  } else {
    console.log(`[SAVED / OFFLINE] Host saved (${entry.address}), probe detail: ${probe.error || "unreachable"}`);
    process.exit(0);
  }
} else if (cmd === "ui") {
  const port = Number(readFlagValue("--port")) || 3742;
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
  console.log(`pidev-app v1.0.0 — Ultra-Low-Quota Antigravity Desktop & Remote Daemon Runtime

Usage:
  pidev-app doctor [--json]                        Run environment, agy quota & toolchain diagnostics
  pidev-app setup                                  Configure Serena LSP central config
  pidev-app serve [--host 0.0.0.0|--tailscale]     Start pidevd daemon for local & LAN/Tailscale/SSH remote control
                  [--port 3742] [--rotate-token]
  pidev-app pair <url> [token] [--label <name>]    Pair a remote pidevd host
  pidev-app ui [--port 3742]                       Start local-only loopback UI server
  pidev-app desktop                                Launch standalone pidev Desktop app
`);
  process.exit(0);
}
