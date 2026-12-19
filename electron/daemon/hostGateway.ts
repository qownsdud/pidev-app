import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { getPaths } from "../shared/paths.ts";
import { decryptSecretString, encryptSecretString } from "./secretStore.ts";

export type RemoteTransportKind = "lan" | "tailscale" | "ssh";

export interface DaemonHealthInfo {
  ok: boolean;
  daemon: "pidevd";
  version: string;
  machineId: string;
  hostname: string;
  platform: NodeJS.Platform;
  arch: string;
  pid: number;
  uptimeSec: number;
  activeSessionsCount: number;
  streamingSessionsCount: number;
}

export interface PairedRemoteHostRecord {
  id: string;
  label: string;
  customLabel?: boolean;
  /** Base HTTP(S) URL for LAN/Tailscale (e.g. `http://100.64.1.10:3742`) or `ssh://user@host:22` */
  address: string;
  transport: RemoteTransportKind;
  /** Remote `pidevd` port when `transport === "ssh"` (defaults to 3742). */
  remotePort?: number;
  encryptedToken: string;
  enabled: boolean;
  addedAt: number;
  lastSeenAt?: number;
  lastMachineId?: string;
}

export interface RemoteHostStatusView {
  id: string;
  label: string;
  address: string;
  transport: RemoteTransportKind;
  remotePort?: number;
  enabled: boolean;
  hasToken: boolean;
  addedAt: number;
  lastSeenAt?: number;
  lastMachineId?: string;
  online?: boolean;
  latencyMs?: number;
  health?: DaemonHealthInfo | null;
  error?: string;
}

interface ManagedSshTunnel {
  hostId: string;
  localPort: number;
  proc: ChildProcess;
  ready: boolean;
}

export function computeLocalMachineId(): string {
  const rawHost = (os.hostname() || "host")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "host";
  return `${rawHost}-${process.platform}`;
}

function getHostsStorePath(): string {
  const base = process.env.PIDEV_TEST_CONFIG_DIR || getPaths().openHarnessCfg;
  fs.mkdirSync(base, { recursive: true });
  return path.join(base, "pidev-hosts.json");
}

function allocateFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

function waitForPortOpen(port: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      const sock = net.connect({ host: "127.0.0.1", port });
      sock.once("connect", () => {
        sock.destroy();
        resolve(true);
      });
      sock.once("error", () => {
        sock.destroy();
        if (Date.now() >= deadline) {
          resolve(false);
        } else {
          setTimeout(attempt, 90);
        }
      });
    };
    attempt();
  });
}

function normalizeBaseHttpUrl(raw: string): string {
  let trimmed = raw.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(trimmed) && !/^ssh:\/\//i.test(trimmed)) {
    trimmed = `http://${trimmed}`;
  }
  return trimmed;
}

export class HostGatewayManager {
  private tunnels = new Map<string, ManagedSshTunnel>();

  private loadRecords(): PairedRemoteHostRecord[] {
    const file = getHostsStorePath();
    if (!fs.existsSync(file)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { hosts?: PairedRemoteHostRecord[] };
      return Array.isArray(parsed.hosts) ? parsed.hosts : [];
    } catch {
      return [];
    }
  }

  private saveRecords(hosts: PairedRemoteHostRecord[]): void {
    const file = getHostsStorePath();
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, hosts }, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
  }

  listHosts(): RemoteHostStatusView[] {
    return this.loadRecords().map((h) => ({
      id: h.id,
      label: h.label,
      address: h.address,
      transport: h.transport,
      remotePort: h.remotePort,
      enabled: h.enabled !== false,
      hasToken: Boolean(h.encryptedToken),
      addedAt: h.addedAt,
      lastSeenAt: h.lastSeenAt,
      lastMachineId: h.lastMachineId,
    }));
  }

  getHostRecord(hostId: string): PairedRemoteHostRecord | null {
    return this.loadRecords().find((h) => h.id === hostId) || null;
  }

  addOrUpdateHost(input: {
    id?: string;
    label: string;
    address: string;
    transport?: RemoteTransportKind;
    remotePort?: number;
    token?: string;
    enabled?: boolean;
  }): RemoteHostStatusView {
    const label = String(input.label || "").trim() || "Remote Host";
    const rawAddr = String(input.address || "").trim();
    if (!rawAddr) throw new Error("원격 호스트 주소를 입력하세요.");

    const isSsh = /^ssh:\/\//i.test(rawAddr) || input.transport === "ssh";
    const transport: RemoteTransportKind = isSsh
      ? "ssh"
      : input.transport === "tailscale" || /\.ts\.net\b|^https?:\/\/100\./i.test(rawAddr)
        ? "tailscale"
        : "lan";
    const normalizedAddr = isSsh
      ? rawAddr.startsWith("ssh://")
        ? rawAddr.replace(/\/+$/, "")
        : `ssh://${rawAddr}`
      : normalizeBaseHttpUrl(rawAddr);

    const records = this.loadRecords();
    const existingIdx = records.findIndex(
      (r) => (input.id && r.id === input.id) || r.address === normalizedAddr
    );

    const id =
      existingIdx >= 0
        ? records[existingIdx].id
        : input.id || `host-${crypto.randomBytes(4).toString("hex")}`;

    const encryptedToken =
      input.token !== undefined
        ? encryptSecretString(input.token.trim())
        : existingIdx >= 0
          ? records[existingIdx].encryptedToken
          : "";

    const existing = existingIdx >= 0 ? records[existingIdx] : null;
    const preserveCustom = Boolean(existing?.customLabel);
    const next: PairedRemoteHostRecord = {
      id,
      label: preserveCustom ? existing!.label : label,
      customLabel: preserveCustom || undefined,
      address: normalizedAddr,
      transport,
      remotePort: isSsh ? Number(input.remotePort) || 3742 : undefined,
      encryptedToken,
      enabled: input.enabled !== false,
      addedAt: existing ? existing.addedAt : Date.now(),
      lastSeenAt: existing ? existing.lastSeenAt : undefined,
      lastMachineId: existing ? existing.lastMachineId : undefined,
    };

    if (existingIdx >= 0) {
      this.closeTunnel(id);
      records[existingIdx] = next;
    } else {
      records.push(next);
    }
    this.saveRecords(records);

    return {
      id: next.id,
      label: next.label,
      address: next.address,
      transport: next.transport,
      remotePort: next.remotePort,
      enabled: next.enabled,
      hasToken: Boolean(next.encryptedToken),
      addedAt: next.addedAt,
      lastSeenAt: next.lastSeenAt,
      lastMachineId: next.lastMachineId,
    };
  }

  renameHost(hostId: string, newLabel: string): RemoteHostStatusView {
    const trimmed = String(newLabel || "").trim();
    if (!trimmed) throw new Error("PC 이름을 입력하세요.");
    const records = this.loadRecords();
    const idx = records.findIndex((r) => r.id === hostId);
    if (idx < 0) throw new Error(`등록된 원격 호스트를 찾을 수 없습니다: ${hostId}`);
    records[idx] = {
      ...records[idx],
      label: trimmed,
      customLabel: true,
    };
    this.saveRecords(records);
    const h = records[idx];
    return {
      id: h.id,
      label: h.label,
      address: h.address,
      transport: h.transport,
      remotePort: h.remotePort,
      enabled: h.enabled !== false,
      hasToken: Boolean(h.encryptedToken),
      addedAt: h.addedAt,
      lastSeenAt: h.lastSeenAt,
      lastMachineId: h.lastMachineId,
    };
  }

  reorderHosts(orderedIds: string[]): RemoteHostStatusView[] {
    const records = this.loadRecords();
    const byId = new Map(records.map((r) => [r.id, r]));
    const next: PairedRemoteHostRecord[] = [];
    const seen = new Set<string>();
    for (const rawId of orderedIds) {
      const id = String(rawId || "").trim();
      if (!id || seen.has(id)) continue;
      const rec = byId.get(id);
      if (rec) {
        seen.add(id);
        next.push(rec);
      }
    }
    for (const rec of records) {
      if (!seen.has(rec.id)) next.push(rec);
    }
    this.saveRecords(next);
    return this.listHosts();
  }

  removeHost(hostId: string): boolean {
    this.closeTunnel(hostId);
    const records = this.loadRecords();
    const next = records.filter((h) => h.id !== hostId);
    if (next.length === records.length) return false;
    this.saveRecords(next);
    return true;
  }

  private async ensureTargetBaseUrl(rec: PairedRemoteHostRecord): Promise<string> {
    if (rec.transport !== "ssh") {
      return rec.address;
    }
    const existing = this.tunnels.get(rec.id);
    if (existing && existing.ready && existing.proc.exitCode === null) {
      return `http://127.0.0.1:${existing.localPort}`;
    }
    this.closeTunnel(rec.id);

    const parsed = new URL(rec.address);
    const userHost = parsed.username ? `${parsed.username}@${parsed.hostname}` : parsed.hostname;
    const sshPort = parsed.port ? Number(parsed.port) : 22;
    const remotePort = rec.remotePort || 3742;
    const localPort = await allocateFreeLocalPort();

    const args = [
      "-N",
      "-o",
      "BatchMode=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ConnectTimeout=3",
      "-p",
      String(sshPort),
      "-L",
      `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
      userHost,
    ];
    const proc = spawn("ssh", args, {
      stdio: "ignore",
      windowsHide: true,
    });
    const tunnel: ManagedSshTunnel = { hostId: rec.id, localPort, proc, ready: false };
    this.tunnels.set(rec.id, tunnel);
    proc.on("exit", () => {
      if (this.tunnels.get(rec.id) === tunnel) {
        this.tunnels.delete(rec.id);
      }
    });

    const opened = await waitForPortOpen(localPort, 3500);
    if (!opened) {
      this.closeTunnel(rec.id);
      throw new Error(`SSH 포트 포워딩 연결 실패 (${rec.address})`);
    }
    tunnel.ready = true;
    return `http://127.0.0.1:${localPort}`;
  }

  private closeTunnel(hostId: string): void {
    const t = this.tunnels.get(hostId);
    if (!t) return;
    this.tunnels.delete(hostId);
    try {
      t.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
  }

  async resolveEndpointAndHeaders(hostId: string): Promise<{
    baseUrl: string;
    headers: Record<string, string>;
    record: PairedRemoteHostRecord;
  }> {
    const rec = this.getHostRecord(hostId);
    if (!rec) throw new Error(`등록되지 않은 원격 호스트입니다: ${hostId}`);
    if (!rec.enabled) throw new Error(`비활성화된 원격 호스트입니다: ${rec.label}`);
    const baseUrl = await this.ensureTargetBaseUrl(rec);
    const token = decryptSecretString(rec.encryptedToken);
    const headers: Record<string, string> = {};
    if (token) {
      headers.Authorization = `Bearer ${token}`;
      headers["X-Pidev-Token"] = token;
    }
    return { baseUrl, headers, record: rec };
  }

  /**
   * Short healthcheck probe (default 1,500ms timeout) used by both Host Manager and Session Bridge.
   * Offline PCs and unbooted OSes fail fast within <=1.5s without blocking UI.
   */
  async probeHostHealth(hostId: string, timeoutMs = 1500): Promise<RemoteHostStatusView> {
    const rec = this.getHostRecord(hostId);
    if (!rec) {
      throw new Error(`원격 호스트를 찾을 수 없습니다: ${hostId}`);
    }
    const baseView: RemoteHostStatusView = {
      id: rec.id,
      label: rec.label,
      address: rec.address,
      transport: rec.transport,
      remotePort: rec.remotePort,
      enabled: rec.enabled !== false,
      hasToken: Boolean(rec.encryptedToken),
      addedAt: rec.addedAt,
      lastSeenAt: rec.lastSeenAt,
      lastMachineId: rec.lastMachineId,
    };
    if (!rec.enabled) {
      return { ...baseView, online: false, error: "비활성화됨" };
    }

    const t0 = Date.now();
    try {
      const { baseUrl, headers } = await this.resolveEndpointAndHeaders(hostId);
      const res = await fetch(`${baseUrl}/api/daemon/health`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latencyMs = Date.now() - t0;
      if (!res.ok) {
        return {
          ...baseView,
          online: false,
          latencyMs,
          error: res.status === 401 ? "페어링 토큰 인증 실패 (401)" : `HTTP ${res.status}`,
        };
      }
      const health = (await res.json()) as DaemonHealthInfo;
      // Update lastSeenAt / lastMachineId non-intrusively
      const records = this.loadRecords();
      const hit = records.find((r) => r.id === rec.id);
      if (hit) {
        hit.lastSeenAt = Date.now();
        if (health.machineId) hit.lastMachineId = health.machineId;
        this.saveRecords(records);
      }
      return {
        ...baseView,
        lastSeenAt: Date.now(),
        lastMachineId: health.machineId || rec.lastMachineId,
        online: true,
        latencyMs,
        health,
      };
    } catch (err) {
      return {
        ...baseView,
        online: false,
        latencyMs: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async probeAllHosts(timeoutMs = 1500): Promise<RemoteHostStatusView[]> {
    const list = this.listHosts();
    return Promise.all(list.map((h) => this.probeHostHealth(h.id, timeoutMs)));
  }

  async fetchJsonFromRemote<T = unknown>(
    hostId: string,
    subPath: string,
    opts: { method?: string; body?: unknown; timeoutMs?: number } = {}
  ): Promise<T> {
    const { baseUrl, headers } = await this.resolveEndpointAndHeaders(hostId);
    const targetUrl = `${baseUrl}${subPath.startsWith("/") ? subPath : "/" + subPath}`;
    const reqHeaders: Record<string, string> = { ...headers };
    let bodyStr: string | undefined;
    if (opts.body !== undefined) {
      reqHeaders["Content-Type"] = "application/json; charset=utf-8";
      bodyStr = JSON.stringify(opts.body);
    }
    const res = await fetch(targetUrl, {
      method: opts.method || (bodyStr ? "POST" : "GET"),
      headers: reqHeaders,
      body: bodyStr,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`원격 호스트 오류 (${res.status}): ${txt.slice(0, 240)}`);
    }
    return (await res.json()) as T;
  }

  /**
   * Streams any HTTP request or SSE `/api/events` stream from local `/api/remote/:hostId/...`
   * directly to the paired remote `pidevd` with automatic Bearer authentication.
   */
  async proxyHttpRequest(
    hostId: string,
    remoteSubPathWithQuery: string,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const { baseUrl, headers: authHeaders } = await this.resolveEndpointAndHeaders(hostId);
    const upstreamUrl = new URL(
      remoteSubPathWithQuery.startsWith("/")
        ? remoteSubPathWithQuery
        : `/${remoteSubPathWithQuery}`,
      baseUrl
    );
    const isHttps = upstreamUrl.protocol === "https:";
    const transportMod = isHttps ? https : http;

    const outHeaders: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const low = k.toLowerCase();
      if (
        low === "host" ||
        low === "connection" ||
        low === "authorization" ||
        low === "accept-encoding"
      ) {
        continue;
      }
      if (v !== undefined) outHeaders[k] = v;
    }
    Object.assign(outHeaders, authHeaders);

    const method = (req.method || "GET").toUpperCase();
    const bodyChunks: Buffer[] = [];
    if (method !== "GET" && method !== "HEAD" && !req.readableEnded) {
      for await (const chunk of req) {
        bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
    }
    const bodyBuf = bodyChunks.length > 0 ? Buffer.concat(bodyChunks) : null;
    if (bodyBuf) {
      outHeaders["content-length"] = String(bodyBuf.length);
      delete outHeaders["transfer-encoding"];
    }

    await new Promise<void>((resolve) => {
      const upstreamReq = transportMod.request(
        upstreamUrl,
        {
          method,
          headers: outHeaders,
        },
        (upstreamRes) => {
          const respHeaders: http.OutgoingHttpHeaders = { ...upstreamRes.headers };
          delete respHeaders["transfer-encoding"];
          delete respHeaders["connection"];
          res.writeHead(upstreamRes.statusCode || 502, respHeaders);
          upstreamRes.pipe(res);
          upstreamRes.on("end", () => resolve());
          upstreamRes.on("error", () => {
            res.end();
            resolve();
          });
        }
      );

      upstreamReq.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              error: `원격 pidevd 연결 실패 (${hostId}): ${err.message}`,
            })
          );
        } else {
          res.end();
        }
        resolve();
      });

      req.on("close", () => {
        if (!res.writableEnded) {
          upstreamReq.destroy();
        }
        resolve();
      });

      if (bodyBuf && bodyBuf.length > 0) {
        upstreamReq.end(bodyBuf);
      } else {
        upstreamReq.end();
      }
    });
  }

  shutdownAll(): void {
    for (const hostId of Array.from(this.tunnels.keys())) {
      this.closeTunnel(hostId);
    }
  }
}
