import type { SessionMessage } from "../compat/conversationStore.ts";

/**
 * Implements JetBrains Research Observation Masking (`arXiv:2508.21433`, "The Complexity Trap"):
 * Replaces bulky past tool outputs, raw diff patches, and oversized code dumps in older turns
 * with deterministic 1-line placeholders while preserving user intent and assistant conclusions—
 * requiring ZERO extra LLM summarization calls.
 */
export function maskAssistantProseObservations(rawText: string, isMostRecentTurn: boolean): string {
  let text = rawText.replace(/\r\n?/g, "\n");

  // 1. Always mask raw `[PIDEV-PATCH-V1]` envelopes into a 1-line observation placeholder
  text = text.replace(
    /\[PIDEV-PATCH-V1\]([\s\S]*?)\[\/PIDEV-PATCH-V1\]/g,
    (_full, body: string) => {
      const files = Array.from(body.matchAll(/^\+\+\+\s+(?:b\/)?(\S+)/gm))
        .map((m) => m[1])
        .filter((f) => f !== "/dev/null");
      return files.length > 0
        ? `[Observation Masked: patch applied to ${files.join(", ")}]`
        : `[Observation Masked: diff patch block]`;
    }
  );

  // 2. Mask large fenced code blocks (`> 10` lines on older turns, `> 28` lines on most recent turn)
  const maxLines = isMostRecentTurn ? 28 : 10;
  text = text.replace(/```([A-Za-z0-9_+-]*)\n([\s\S]*?)```/g, (full, lang: string, body: string) => {
    const lineCount = body.split("\n").length;
    if (lineCount <= maxLines) return full;
    const headPreview = body
      .split("\n")
      .slice(0, 2)
      .map((l) => l.trim())
      .filter(Boolean)
      .join(" | ")
      .slice(0, 90);
    return `[Code Observation Masked: ${lineCount} lines${lang ? ` (${lang})` : ""}${headPreview ? ` — ${headPreview}` : ""}]`;
  });

  const maxChars = isMostRecentTurn ? 1600 : 750;
  if (text.length > maxChars) {
    text = text.slice(0, maxChars).trimEnd() + " … [truncated]";
  }
  return text.trim();
}

export function buildObservationMaskedHistory(
  messages: SessionMessage[],
  maxTurns = 6
): string {
  if (!messages || messages.length === 0) return "";

  interface TurnSummary {
    userText: string;
    toolSummary: string[];
    assistantText: string;
  }

  const turns: TurnSummary[] = [];
  let current: TurnSummary | null = null;

  for (const msg of messages) {
    if (msg.role === "user") {
      if (current) turns.push(current);
      let rawUser = typeof msg.content === "string" ? msg.content : "";
      const attMatch = rawUser.match(/^<!-- pidev-attachments: (\[.*?\]) -->\n?/);
      let attNote = "";
      if (attMatch) {
        rawUser = rawUser.slice(attMatch[0].length);
        try {
          const parsed = JSON.parse(attMatch[1]) as Array<{ name?: string }>;
          const names = parsed.map((a) => a.name).filter(Boolean);
          if (names.length > 0) attNote = `[Attached: ${names.join(", ")}] `;
        } catch {
          // ignore
        }
      }
      const cleanUser = (attNote + rawUser.trim()).slice(0, 1000);
      current = {
        userText: cleanUser,
        toolSummary: [],
        assistantText: "",
      };
    } else if (msg.role === "assistant" && current) {
      if (typeof msg.content === "string") {
        current.assistantText += (current.assistantText ? "\n" : "") + msg.content;
      } else if (Array.isArray(msg.content)) {
        for (const blk of msg.content) {
          if (blk.type === "text" && blk.text) {
            current.assistantText += (current.assistantText ? "\n" : "") + blk.text;
          } else if (blk.type === "toolCall" || blk.type === "tool_use") {
            const tName = blk.name || blk.toolName || "tool";
            const fileArg = (blk.arguments?.path || blk.arguments?.relative_path) as string | undefined;
            if ((tName === "write" || tName === "edit") && fileArg) {
              current.toolSummary.push(`${tName}(${fileArg})`);
            }
          }
        }
      }
    }
  }
  if (current) turns.push(current);

  const recentTurns = turns.filter((t) => t.userText || t.assistantText).slice(-maxTurns);
  if (recentTurns.length === 0) return "";

  const formatted = recentTurns.map((t, idx) => {
    const isMostRecent = idx === recentTurns.length - 1;
    const maskedAssistant = t.assistantText
      ? maskAssistantProseObservations(t.assistantText, isMostRecent)
      : "";
    const toolLine =
      t.toolSummary.length > 0
        ? `[Actions: ${Array.from(new Set(t.toolSummary)).slice(0, 8).join(", ")}]`
        : "";
    return [
      `[Turn ${idx + 1}] User: ${t.userText}`,
      toolLine ? `  ${toolLine}` : "",
      maskedAssistant ? `  Assistant: ${maskedAssistant}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  });

  return `# Prior Conversation Summary (Observation-Masked)\n${formatted.join("\n\n")}`;
}
