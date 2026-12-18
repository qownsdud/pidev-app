import crypto from "node:crypto";

/** Minimal surface of `AgySessionManager` needed to run a physically separate audit stream. */
export interface IsolatedAgyRunner {
  runTurn(params: {
    conversationId: string;
    gear: "eco" | "agent";
    modelSlug: string;
    workspaceCwd: string;
    prompt: string;
  }): Promise<{ status: string; rawResponse: string; error?: string }>;
  invalidateConversation(conversationId: string): void;
}

export interface AgyFallbackResult {
  ok: boolean;
  text: string;
  conversationId: string;
  modelSlug: string;
  error?: string;
}

/**
 * Gemini-only fallback auditor. Every call spawns a brand-new `agy` process keyed by a
 * unique `audit-isolated-*` conversation id (never the implementation conversation), runs the
 * exact same adversarial audit prompt in the 0-tool Eco sandbox, then kills the process so no
 * implementation context can leak in (prevents self-justification).
 */
export class AgyFallbackAuditor {
  private readonly runner: IsolatedAgyRunner;
  private readonly resolveSlug: (family: string, effort: "low" | "medium" | "high") => string;

  constructor(
    runner: IsolatedAgyRunner,
    resolveSlug: (family: string, effort: "low" | "medium" | "high") => string
  ) {
    this.runner = runner;
    this.resolveSlug = resolveSlug;
  }

  async run(params: {
    systemPrompt: string;
    prompt: string;
    workspaceCwd: string;
    family?: string;
    effort?: "low" | "medium" | "high";
    gear?: "eco" | "agent";
    purpose?: "audit" | "distill" | "chat" | "autofix" | "summary";
  }): Promise<AgyFallbackResult> {
    const tag = params.purpose || "audit";
    const conversationId = `${tag}-isolated-${crypto.randomUUID()}`;
    const modelSlug = this.resolveSlug(params.family || "gemini-4-neon", params.effort || "medium");
    try {
      const res = await this.runner.runTurn({
        conversationId,
        gear: params.gear || "eco",
        modelSlug,
        workspaceCwd: params.workspaceCwd,
        prompt: `${params.systemPrompt}\n\n---\n\n${params.prompt}`,
      });
      const ok = res.status === "SUCCESS" && Boolean(res.rawResponse?.trim());
      return {
        ok,
        text: res.rawResponse || "",
        conversationId,
        modelSlug,
        error: ok ? undefined : res.error || `agy 상태: ${res.status}`,
      };
    } catch (e) {
      return {
        ok: false,
        text: "",
        conversationId,
        modelSlug,
        error: e instanceof Error ? e.message : String(e),
      };
    } finally {
      this.runner.invalidateConversation(conversationId);
    }
  }
}
