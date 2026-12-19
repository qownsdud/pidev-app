import type http from "node:http";
import os from "node:os";
import {
  type DaemonHealthInfo,
  HostGatewayManager,
  type RemoteTransportKind,
  computeLocalMachineId,
} from "./hostGateway.ts";

export interface HostRoutesContext {
  hostGateway: HostGatewayManager;
  startedAt: number;
  getActiveSessionsCount: () => number;
  getStreamingSessionsCount: () => number;
  getDaemonAuthRequired: () => boolean;
  getDaemonPairingHint?: () => { bindHost: string; port: number } | null;
  readJsonBody: (req: http.IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: http.ServerResponse, status: number, obj: unknown) => void;
}

export function createHostRouter(ctx: HostRoutesContext) {
  function buildHealthSnapshot(): DaemonHealthInfo {
    return {
      ok: true,
      daemon: "pidevd",
      version: "1.0.0",
      machineId: computeLocalMachineId(),
      hostname: os.hostname(),
      platform: process.platform,
      arch: process.arch,
      pid: process.pid,
      uptimeSec: Math.max(0, Math.floor((Date.now() - ctx.startedAt) / 1000)),
      activeSessionsCount: ctx.getActiveSessionsCount(),
      streamingSessionsCount: ctx.getStreamingSessionsCount(),
    };
  }

  async function handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    pathname: string
  ): Promise<boolean> {
    if (req.method === "GET" && pathname === "/api/daemon/health") {
      ctx.sendJson(res, 200, buildHealthSnapshot());
      return true;
    }

    if (req.method === "GET" && pathname === "/api/daemon/info") {
      const hint = ctx.getDaemonPairingHint?.() || null;
      ctx.sendJson(res, 200, {
        ...buildHealthSnapshot(),
        requiresAuth: ctx.getDaemonAuthRequired(),
        bindHost: hint?.bindHost || "127.0.0.1",
        port: hint?.port || 0,
      });
      return true;
    }

    // Reverse proxy to paired remote `pidevd`: `/api/remote/:hostId/...` (and `/api/hosts/:hostId/proxy/...` alias)
    const remoteMatch =
      pathname.match(/^\/api\/remote\/([^/]+)(\/.*)?$/) ||
      pathname.match(/^\/api\/hosts\/([^/]+)\/proxy(\/.*)?$/);
    if (remoteMatch) {
      const hostId = decodeURIComponent(remoteMatch[1]);
      const subPath = (remoteMatch[2] || "/") + (url.search || "");
      try {
        await ctx.hostGateway.proxyHttpRequest(hostId, subPath, req, res);
      } catch (err) {
        if (!res.headersSent) {
          ctx.sendJson(res, 502, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return true;
    }

    if (!pathname.startsWith("/api/hosts")) {
      return false;
    }

    try {
      if (req.method === "GET" && pathname === "/api/hosts") {
        const doProbe = url.searchParams.get("probe") === "1";
        const timeoutMs = Math.min(
          5000,
          Math.max(400, Number(url.searchParams.get("timeoutMs")) || 1500)
        );
        const hosts = doProbe
          ? await ctx.hostGateway.probeAllHosts(timeoutMs)
          : ctx.hostGateway.listHosts();
        ctx.sendJson(res, 200, {
          ok: true,
          localMachineId: computeLocalMachineId(),
          hosts,
        });
        return true;
      }

      if (req.method === "POST" && pathname === "/api/hosts") {
        const body = await ctx.readJsonBody(req);
        const created = ctx.hostGateway.addOrUpdateHost({
          id: typeof body.id === "string" ? body.id : undefined,
          label: String(body.label || ""),
          address: String(body.address || ""),
          transport:
            body.transport === "lan" ||
            body.transport === "tailscale" ||
            body.transport === "ssh"
              ? (body.transport as RemoteTransportKind)
              : undefined,
          remotePort: body.remotePort ? Number(body.remotePort) : undefined,
          token: typeof body.token === "string" ? body.token : undefined,
          enabled: body.enabled !== false,
        });

        const verifyNow = body.verify !== false;
        const status = verifyNow
          ? await ctx.hostGateway.probeHostHealth(created.id, 2000)
          : created;
        ctx.sendJson(res, 200, { ok: true, host: status, hosts: ctx.hostGateway.listHosts() });
        return true;
      }

      const probeMatch =
        req.method === "POST" && pathname.match(/^\/api\/hosts\/([^/]+)\/probe$/);
      if (probeMatch) {
        const hostId = decodeURIComponent(probeMatch[1]);
        const body = await ctx.readJsonBody(req).catch((): Record<string, unknown> => ({}));
        const timeoutMs = Math.min(5000, Math.max(400, Number(body.timeoutMs) || 1500));
        const status = await ctx.hostGateway.probeHostHealth(hostId, timeoutMs);
        ctx.sendJson(res, 200, { ok: true, host: status });
        return true;
      }

      if (req.method === "POST" && pathname === "/api/hosts/reorder") {
        const body = await ctx.readJsonBody(req);
        const ids = Array.isArray(body.orderedIds)
          ? body.orderedIds.map((x) => String(x || ""))
          : [];
        const hosts = ctx.hostGateway.reorderHosts(ids);
        ctx.sendJson(res, 200, { ok: true, hosts });
        return true;
      }

      const renameMatch =
        req.method === "POST" && pathname.match(/^\/api\/hosts\/([^/]+)\/rename$/);
      if (renameMatch) {
        const hostId = decodeURIComponent(renameMatch[1]);
        const body = await ctx.readJsonBody(req);
        const updated = ctx.hostGateway.renameHost(hostId, String(body.label || ""));
        ctx.sendJson(res, 200, {
          ok: true,
          host: updated,
          hosts: ctx.hostGateway.listHosts(),
        });
        return true;
      }

      const delMatch =
        req.method === "DELETE" && pathname.match(/^\/api\/hosts\/([^/]+)$/);
      if (delMatch) {
        const hostId = decodeURIComponent(delMatch[1]);
        const removed = ctx.hostGateway.removeHost(hostId);
        ctx.sendJson(res, 200, {
          ok: true,
          removed,
          hosts: ctx.hostGateway.listHosts(),
        });
        return true;
      }

      ctx.sendJson(res, 404, { error: "Not found" });
      return true;
    } catch (err) {
      ctx.sendJson(res, 400, {
        error: err instanceof Error ? err.message : String(err),
      });
      return true;
    }
  }

  return { handle, buildHealthSnapshot };
}
