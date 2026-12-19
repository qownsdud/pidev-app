import type http from "node:http";
import {
  type BridgeRequestPacket,
  HopLimitExceededError,
  SessionBridgeService,
} from "./sessionBridgeService.ts";

export interface BridgeRoutesContext {
  bridgeService: SessionBridgeService;
  onAfterBridgePromptToSession?: (opts: {
    conversationId: string;
    followUpPrompt: string;
  }) => Promise<void>;
  readJsonBody: (req: http.IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: http.ServerResponse, status: number, obj: unknown) => void;
}

export function createBridgeRouter(ctx: BridgeRoutesContext) {
  async function handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    pathname: string
  ): Promise<boolean> {
    if (!pathname.startsWith("/api/bridge/")) return false;

    try {
      if (req.method === "GET" && pathname === "/api/bridge/targets") {
        const excludeConversationId = url.searchParams.get("excludeConversationId");
        const timeoutMs = Number(url.searchParams.get("timeoutMs")) || 1500;
        const targets = await ctx.bridgeService.listOnlineTargets({
          excludeConversationId,
          healthTimeoutMs: timeoutMs,
        });
        ctx.sendJson(res, 200, { ok: true, targets });
        return true;
      }

      if (req.method === "POST" && pathname === "/api/bridge/respond") {
        const body = await ctx.readJsonBody(req);
        const packet = (body.packet || body) as BridgeRequestPacket;
        const responsePacket = await ctx.bridgeService.handleIncomingBridgePacket(packet);
        ctx.sendJson(res, 200, { ok: true, packet: responsePacket });
        return true;
      }

      if (req.method === "POST" && pathname === "/api/bridge/ask") {
        const body = await ctx.readJsonBody(req);
        const fromConversationId = String(body.fromConversationId || "");
        const targetSessionId = String(body.targetSessionId || "");
        const question = String(body.question || "");

        const result = await ctx.bridgeService.runConsultation({
          fromConversationId,
          targetSessionId,
          question,
          codeHint: typeof body.codeHint === "string" ? body.codeHint : undefined,
          allowPingPong: Boolean(body.allowPingPong),
          maxRounds: body.maxRounds ? Number(body.maxRounds) : undefined,
          hopDepth: body.hopDepth ? Number(body.hopDepth) : 0,
          persistToTimeline: body.persistToTimeline !== false,
        });

        // Optional: immediately feed the resolved conclusion into Session A's implementation turn
        if (
          typeof body.followUpImplementationPrompt === "string" &&
          body.followUpImplementationPrompt.trim() &&
          ctx.onAfterBridgePromptToSession
        ) {
          const combined = [
            `[세션 브리지 합의 결과 — ${result.targetTitle}]`,
            result.finalSummary,
            "",
            body.followUpImplementationPrompt.trim(),
          ].join("\n");
          await ctx.onAfterBridgePromptToSession({
            conversationId: fromConversationId,
            followUpPrompt: combined,
          });
        }

        ctx.sendJson(res, 200, { ok: true, result });
        return true;
      }

      ctx.sendJson(res, 404, { error: "Not found" });
      return true;
    } catch (err) {
      const code = err instanceof HopLimitExceededError ? err.statusCode : 400;
      ctx.sendJson(res, code, {
        error: err instanceof Error ? err.message : String(err),
      });
      return true;
    }
  }

  return { handle };
}
