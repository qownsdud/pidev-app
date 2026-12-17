import fs from "node:fs";
import type {
  DiagnosticItem,
  FilePatchOutcome,
  VerifyReport,
} from "../../src/types/pidevBridge.ts";
import { PATCH_OUTPUT_CONTRACT } from "../context/contextPackager.ts";
import { serenaPool } from "../shared/serenaClient.ts";
import { assertInsideWorkspace } from "../shared/workspaceStore.ts";

function extractLocalSignatureWindow(
  workspaceRoot: string,
  diag: DiagnosticItem
): string | null {
  try {
    const { fullPath, normalizedRel } = assertInsideWorkspace(workspaceRoot, diag.relPath);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) return null;
    const lines = fs.readFileSync(fullPath, "utf8").replace(/\r\n?/g, "\n").split("\n");
    const targetIdx = Math.max(0, Math.min(lines.length - 1, diag.line - 1));

    // Walk upward up to 25 lines to find enclosing function / class / interface / def signature
    let sigLine = "";
    const sigRe =
      /^\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|def|fn|pub\s+fn|struct|impl)\b/;
    for (let i = targetIdx; i >= Math.max(0, targetIdx - 25); i--) {
      if (sigRe.test(lines[i])) {
        sigLine = `L${i + 1}: ${lines[i].trim()}`;
        break;
      }
    }

    const start = Math.max(0, targetIdx - 3);
    const end = Math.min(lines.length - 1, targetIdx + 3);
    const snippet: string[] = [];
    for (let i = start; i <= end; i++) {
      const marker = i === targetIdx ? ">" : " ";
      snippet.push(`${marker} ${String(i + 1).padStart(4, " ")} | ${lines[i]}`);
    }

    return [
      `### ${normalizedRel}:${diag.line}${diag.symbol ? ` (symbol: ${diag.symbol})` : ""}`,
      sigLine ? `Enclosing signature: \`${sigLine}\`` : "",
      "```",
      snippet.join("\n"),
      "```",
    ]
      .filter(Boolean)
      .join("\n");
  } catch {
    return null;
  }
}

export async function buildTier2FailureDeltaPrompt(
  workspaceRoot: string,
  outcomes: FilePatchOutcome[],
  report: VerifyReport
): Promise<string> {
  // 1. Applied Shot Unified Diff
  const diffParts = outcomes
    .filter((o) => o.applied)
    .map((o) => {
      if (o.rawPatchSnippet.trim()) {
        return `\`\`\`diff\n${o.rawPatchSnippet.trim()}\n\`\`\``;
      }
      return `\`\`\`diff\n--- a/${o.relPath}\n+++ b/${o.relPath}\n\`\`\``;
    });

  // 2. Serena LSP Diagnostics & RTK Compressed Failure Log
  const diagLines = report.serenaErrors.map(
    (d) =>
      `- [${d.source}] \`${d.relPath}:${d.line}\`${d.symbol ? ` (\`${d.symbol}\`)` : ""}: ${d.message}`
  );

  // 3. Serena Symbol / Type Signatures Summary around failing lines
  const signatureBlocks: string[] = [];
  const uniqueErrorFiles = Array.from(new Set(report.serenaErrors.map((d) => d.relPath))).slice(
    0,
    5
  );

  if (serenaPool.isAvailable()) {
    for (const rel of uniqueErrorFiles) {
      const overview = await serenaPool.getSymbolsOverview(workspaceRoot, rel, 6000);
      if (overview) {
        const trimmed =
          overview.length > 1200 ? overview.slice(0, 1200) + "\n... (truncated)" : overview;
        signatureBlocks.push(`### Serena Symbols (${rel})\n\`\`\`json\n${trimmed}\n\`\`\``);
      }
    }
  }

  for (const diag of report.serenaErrors.slice(0, 6)) {
    const win = extractLocalSignatureWindow(workspaceRoot, diag);
    if (win) signatureBlocks.push(win);
  }

  const sections: string[] = [
    "# Verification Failed — Failure-Delta Repair Request",
    "The previous patch was applied, but automated verification failed. Fix all reported errors while keeping the intended behavior intact.",
    "",
    "## 1. Just-Applied Patch Diff",
    diffParts.join("\n\n") || "(No diff recorded)",
    "",
    "## 2. Serena LSP Diagnostics & RTK Compressed Failure Log",
    diagLines.length > 0 ? diagLines.join("\n") : "(No structured LSP line diagnostics)",
    report.commandExecuted
      ? `\nCommand executed: \`${report.commandExecuted}\` (exit code ${report.commandExitCode}, log compressor: ${report.compressedBy})\n\`\`\`text\n${report.compressedLog || "(no output)"}\n\`\`\``
      : "",
    "",
    "## 3. Connected Symbol Signatures & Error Context",
    signatureBlocks.length > 0
      ? signatureBlocks.join("\n\n")
      : "(See error log above; inspect types and imports carefully.)",
    "",
    PATCH_OUTPUT_CONTRACT,
  ];

  return sections.filter(Boolean).join("\n");
}
