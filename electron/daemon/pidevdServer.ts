import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type StartCompatServerOptions,
  startCompatUiServer,
} from "../compat/uiCompatServer.ts";
import { getPaths } from "../shared/paths.ts";
import { computeLocalMachineId } from "./hostGateway.ts";
import {
  decryptSecretString,
  encryptSecretString,
  generatePairingToken,
} from "./secretStore.ts";

export interface DaemonRuntimeInfo {
  pid: number;
  host: string;
  port: number;
  url: string;
  machineId: string;
  startedAt: number;
  requiresAuth: boolean;
}

function getDaemonDir(): string {
  const base = process.env.PIDEV_TEST_CONFIG_DIR || getPaths().pidevDataDir;
  fs.mkdirSync(base, { recursive: true });
  return base;
}

function getDaemonStateFile(): string {
  return path.join(getDaemonDir(), "pidevd-runtime.json");
}

function getDaemonTokenFile(): string {
  return path.join(getDaemonDir(), "pidevd-token.json");
}

export function detectTailscaleIpv4(): string | null {
  const nets = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      // Tailscale CGNAT range 100.64.0.0/10 or interface named tailscale0 / utun
      const octets = addr.address.split(".").map(Number);
      const isCgnat = octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
      if (isCgnat || /tailscale/i.test(name)) {
        return addr.address;
      }
    }
  }
  return null;
}

export function detectLanIpv4(): string | null {
  const nets = os.networkInterfaces();
  for (const addrs of Object.values(nets)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family === "IPv4" && !addr.internal) {
        return addr.address;
      }
    }
  }
  return null;
}

export function getOrCreateDaemonPairingToken(opts: { rotate?: boolean; explicitToken?: string } = {}): string {
  if (opts.explicitToken && opts.explicitToken.trim()) {
    const tok = opts.explicitToken.trim();
    saveDaemonPairingToken(tok);
    return tok;
  }
  const tokenFile = getDaemonTokenFile();
  if (!opts.rotate && fs.existsSync(tokenFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(tokenFile, "utf8")) as { encryptedToken?: string };
      if (parsed.encryptedToken) {
        const dec = decryptSecretString(parsed.encryptedToken);
        if (dec) return dec;
      }
    } catch {
      // regenerate below
    }
  }
  const fresh = generatePairingToken();
  saveDaemonPairingToken(fresh);
  return fresh;
}

function saveDaemonPairingToken(token: string): void {
  const tokenFile = getDaemonTokenFile();
  const payload = {
    version: 1,
    updatedAt: Date.now(),
    encryptedToken: encryptSecretString(token),
  };
  const tmp = `${tokenFile}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, tokenFile);
}

export function isLoopbackBindHost(host: string): boolean {
  const h = (host || "127.0.0.1").trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

export function readRunningDaemonInfo(): DaemonRuntimeInfo | null {
  const file = getDaemonStateFile();
  if (!fs.existsSync(file)) return null;
  try {
    const info = JSON.parse(fs.readFileSync(file, "utf8")) as DaemonRuntimeInfo;
    if (!info || typeof info.pid !== "number") return null;
    process.kill(info.pid, 0);
    return info;
  } catch {
    return null;
  }
}

export interface StartPidevdOptions extends StartCompatServerOptions {
  /** Bind interface: `"127.0.0.1"` (default), `"0.0.0.0"`, or specific Tailscale/LAN IP. */
  bindHost?: string;
  /** Automatically bind to detected Tailscale IPv4 (`100.x.y.z`) if available. */
  preferTailscale?: boolean;
  /** Explicit bearer token; auto-generated & persisted when binding to non-loopback or `requireAuth: true`. */
  pairingToken?: string;
  /** Rotate disposable pairing token on startup. */
  rotateToken?: boolean;
  /** Force bearer token authentication even on loopback. */
  requireAuth?: boolean;
  /** Record runtime state file (`pidevd-runtime.json`). */
  writeDaemonState?: boolean;
}

export async function startPidevd(opts: StartPidevdOptions = {}) {
  let bindHost = opts.bindHost || "127.0.0.1";
  if (opts.preferTailscale) {
    const tsIp = detectTailscaleIpv4();
    if (!tsIp) {
      throw new Error("활성화된 Tailscale IPv4 인터페이스(100.64.0.0/10)를 찾을 수 없습니다.");
    }
    bindHost = tsIp;
  }

  const nonLoopback = !isLoopbackBindHost(bindHost);
  const needsAuth = Boolean(opts.requireAuth || nonLoopback || opts.pairingToken || opts.rotateToken);
  const activeToken = needsAuth
    ? getOrCreateDaemonPairingToken({
        rotate: opts.rotateToken,
        explicitToken: opts.pairingToken,
      })
    : null;

  const started = await startCompatUiServer({
    ...opts,
    bindHost,
    authToken: activeToken,
  });

  const machineId = computeLocalMachineId();
  const stateFile = getDaemonStateFile();
  if (opts.writeDaemonState) {
    const runtime: DaemonRuntimeInfo = {
      pid: process.pid,
      host: bindHost,
      port: started.port,
      url: started.url,
      machineId,
      startedAt: Date.now(),
      requiresAuth: Boolean(activeToken),
    };
    const tmp = `${stateFile}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(runtime, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, stateFile);
  }

  const originalShutdown = started.shutdown;
  const shutdown = async () => {
    if (opts.writeDaemonState && fs.existsSync(stateFile)) {
      try {
        const cur = JSON.parse(fs.readFileSync(stateFile, "utf8")) as { pid?: number };
        if (cur.pid === process.pid) fs.unlinkSync(stateFile);
      } catch {
        // ignore
      }
    }
    await originalShutdown();
  };

  return {
    ...started,
    bindHost,
    machineId,
    pairingToken: activeToken,
    tailscaleIp: detectTailscaleIpv4(),
    lanIp: detectLanIpv4(),
    shutdown,
  };
}
