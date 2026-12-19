import fs from "node:fs";
import type http from "node:http";
import { readPidevDocs } from "../auditor/pidevStateSync.ts";
import { loadAuditReport, countBySeverity } from "../auditor/auditService.ts";
import type { HostGatewayManager } from "../daemon/hostGateway.ts";
import type { AsyncSyncEngine } from "./syncEngine.ts";
import type { SyncProviderKind } from "./syncTypes.ts";

export interface SyncRoutesContext {
  syncEngine: AsyncSyncEngine;
  hostGateway: HostGatewayManager;
  resolveActiveWorkspaceRoot: (explicitRoot?: string | null, convId?: string | null) => string | null;
  readJsonBody: (req: http.IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: http.ServerResponse, status: number, obj: unknown) => void;
}

export function createSyncRouter(ctx: SyncRoutesContext) {
  function readLocalBlueprintPreview(root: string | null) {
    if (!root || !fs.existsSync(root)) return null;
    try {
      const realRoot = fs.realpathSync(root);
      const docs = readPidevDocs(realRoot);
      const latestAudit = loadAuditReport(realRoot);
      const goalLine =
        docs.task
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(
            (l) =>
              l.startsWith("- ") &&
              l !== "-" &&
              l !== "- [ ]" &&
              !l.includes("입력 -> 처리 단계 A")
          ) || null;
      return {
        workspaceRoot: realRoot,
        goalPreview: goalLine ? goalLine.replace(/^-\s*/, "") : null,
        hasDecisions: docs.decisions.trim().length > 40,
        latestAudit: latestAudit
          ? {
              id: latestAudit.id,
              createdAt: latestAudit.createdAt,
              verdict: latestAudit.parsed.verdict,
              planCompliance: latestAudit.parsed.planCompliance,
              counts: countBySeverity(latestAudit.parsed.findings),
            }
          : null,
      };
    } catch {
      return null;
    }
  }

  async function handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    pathname: string
  ): Promise<boolean> {
    if (!pathname.startsWith("/api/sync/")) return false;

    try {
      if (req.method === "GET" && pathname === "/api/sync/status") {
        const root = ctx.resolveActiveWorkspaceRoot(
          url.searchParams.get("root"),
          url.searchParams.get("conversationId")
        );
        const probeHosts = url.searchParams.get("probeHosts") === "1";
        const [status, hosts] = await Promise.all([
          Promise.resolve(ctx.syncEngine.getAggregatedStatus(root)),
          probeHosts
            ? ctx.hostGateway.probeAllHosts(1500)
            : Promise.resolve(ctx.hostGateway.listHosts()),
        ]);

        ctx.sendJson(res, 200, {
          ok: true,
          ...status,
          localBlueprint: readLocalBlueprintPreview(root),
          remoteHosts: hosts,
        });
        return true;
      }

      if (req.method === "POST" && pathname === "/api/sync/config") {
        const body = await ctx.readJsonBody(req);
        const updated = ctx.syncEngine.updateConfig({
          provider:
            body.provider === "none" ||
            body.provider === "gist" ||
            body.provider === "folder"
              ? (body.provider as SyncProviderKind)
              : undefined,
          machineLabel: typeof body.machineLabel === "string" ? body.machineLabel : undefined,
          shareBlueprints:
            typeof body.shareBlueprints === "boolean" ? body.shareBlueprints : undefined,
          idleDebounceSec:
            typeof body.idleDebounceSec === "number" ? body.idleDebounceSec : undefined,
          gistId: typeof body.gistId === "string" ? body.gistId : undefined,
          gistToken: typeof body.gistToken === "string" ? body.gistToken : undefined,
          gistApiBaseUrl:
            typeof body.gistApiBaseUrl === "string" ? body.gistApiBaseUrl : undefined,
          folderPath: typeof body.folderPath === "string" ? body.folderPath : undefined,
        });
        ctx.sendJson(res, 200, { ok: true, config: updated });
        return true;
      }

      if (req.method === "POST" && pathname === "/api/sync/now") {
        const body = await ctx.readJsonBody(req).catch((): Record<string, unknown> => ({}));
        const root = ctx.resolveActiveWorkspaceRoot(
          typeof body.root === "string" ? body.root : null,
          typeof body.conversationId === "string" ? body.conversationId : null
        );
        const syncOut = await ctx.syncEngine.syncNow({ activeWorkspaceRoot: root });
        const hosts = await ctx.hostGateway.probeAllHosts(1500);
        ctx.sendJson(res, 200, {
          ...syncOut,
          ...ctx.syncEngine.getAggregatedStatus(root),
          localBlueprint: readLocalBlueprintPreview(root),
          remoteHosts: hosts,
        });
        return true;
      }

      if (req.method === "POST" && pathname === "/api/sync/apply-blueprint") {
        const body = await ctx.readJsonBody(req);
        const root = ctx.resolveActiveWorkspaceRoot(
          typeof body.root === "string" ? body.root : null,
          typeof body.conversationId === "string" ? body.conversationId : null
        );
        if (!root) throw new Error("도면을 반영할 프로젝트 폴더가 선택되지 않았습니다.");
        const applied = ctx.syncEngine.applyPeerBlueprintToWorkspace(
          root,
          typeof body.repoSlug === "string" ? body.repoSlug : undefined
        );
        ctx.sendJson(res, 200, {
          ok: true,
          applied,
          localBlueprint: readLocalBlueprintPreview(root),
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

  return { handle };
}
