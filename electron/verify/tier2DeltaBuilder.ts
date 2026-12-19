import fs from "node:fs";
import path from "node:path";
import type {
  DiagnosticItem,
  FilePatchOutcome,
  VerifyReport,
} from "../../src/types/pidevBridge.ts";
import { PATCH_OUTPUT_CONTRACT } from "../context/contextPackager.ts";
import { expandSerenaOneHopRefs } from "../context/serenaGraph.ts";
import { serenaPool } from "../shared/serenaClient.ts";
import { assertInsideWorkspace } from "../shared/workspaceStore.ts";

const IDENTIFIER_IN_DIAG_RE =
  /['"`]([A-Za-z_$][A-Za-z0-9_$]{2,})['"`]|\b(?:Property|Cannot find name|Symbol|Type|Function|Class|Identifier)\s+['"`]?([A-Za-z_$][A-Za-z0-9_$]{2,})['"`]?/g;

function extractIdentifiersFromDiagnostic(diag: DiagnosticItem): string[] {
  const ids = new Set<string>();
  if (diag.symbol && /^[A-Za-z_$][A-Za-z0-9_$]{2,}$/.test(diag.symbol)) {
    ids.add(diag.symbol);
  }
  for (const m of (diag.message || "").matchAll(IDENTIFIER_IN_DIAG_RE)) {
    const cand = m[1] || m[2];
    if (cand && cand.length >= 3) ids.add(cand);
  }
  return Array.from(ids).slice(0, 4);
}

function extractEnclosingSymbolBlock(
  workspaceRoot: string,
  diag: DiagnosticItem
): { formatted: string; symbolName: string | null } | null {
  try {
    const { fullPath, normalizedRel } = assertInsideWorkspace(workspaceRoot, diag.relPath);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) return null;
    const lines = fs.readFileSync(fullPath, "utf8").replace(/\r\n?/g, "\n").split("\n");
    const targetIdx = Math.max(0, Math.min(lines.length - 1, diag.line - 1));

    // Walk upward up to 45 lines to find enclosing function / class / interface / def signature
    let sigLine = "";
    let sigIdx = Math.max(0, targetIdx - 12);
    let symbolName: string | null = diag.symbol || null;
    const sigRe =
      /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|def|fn|pub\s+fn|struct|impl)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;
    for (let i = targetIdx; i >= Math.max(0, targetIdx - 45); i--) {
      const m = lines[i].match(sigRe);
      if (m) {
        sigLine = `L${i + 1}: ${lines[i].trim()}`;
        sigIdx = i;
        if (!symbolName) symbolName = m[1];
        break;
      }
    }

    // Elastic 0-token expansion: include full local body window around the broken symbol (up to ~40 lines)
    const start = Math.max(0, Math.min(sigIdx, targetIdx - 10));
    const end = Math.min(lines.length - 1, Math.max(targetIdx + 16, sigIdx + 32));
    const snippet: string[] = [];
    for (let i = start; i <= end; i++) {
      const marker = i === targetIdx ? ">" : " ";
      snippet.push(`${marker} ${String(i + 1).padStart(4, " ")} | ${lines[i]}`);
    }

    return {
      symbolName,
      formatted: [
        `### ${normalizedRel}:${diag.line}${symbolName ? ` (symbol: ${symbolName})` : ""}`,
        sigLine ? `Enclosing signature: \`${sigLine}\`` : "",
        "```",
        snippet.join("\n"),
        "```",
      ]
        .filter(Boolean)
        .join("\n"),
    };
  } catch {
    return null;
  }
}

async function collectZeroTokenCrossFileSymbolSnippets(
  workspaceRoot: string,
  errorFiles: string[],
  symbolNames: string[],
  useSerenaLsp = true
): Promise<string[]> {
  if (symbolNames.length === 0 || errorFiles.length === 0) return [];
  const blocks: string[] = [];

  // 1. Live Serena LSP definition & call-site lookup (0 LLM tokens)
  if (useSerenaLsp && serenaPool.isAvailable()) {
    for (const sym of symbolNames.slice(0, 3)) {
      const defRaw = await serenaPool.findSymbol(workspaceRoot, sym, undefined, 8_000);
      if (defRaw && defRaw.trim()) {
        const trimmed = defRaw.length > 1400 ? defRaw.slice(0, 1400) + "\n... (truncated)" : defRaw;
        blocks.push(`### Serena LSP Definition (\`${sym}\`)\n\`\`\`text\n${trimmed}\n\`\`\``);
      }
      const refRaw = await serenaPool.findReferencingSymbols(
        workspaceRoot,
        errorFiles[0],
        sym,
        8_000
      );
      if (refRaw && refRaw.trim()) {
        const trimmed = refRaw.length > 1200 ? refRaw.slice(0, 1200) + "\n... (truncated)" : refRaw;
        blocks.push(`### Serena LSP Callers/References (\`${sym}\`)\n\`\`\`text\n${trimmed}\n\`\`\``);
      }
    }
    if (blocks.length > 0) return blocks;
  }

  // 2. Deterministic 0-token static 1-hop AST/regex fallback when Serena is not installed
  try {
    const hop = await expandSerenaOneHopRefs(workspaceRoot, errorFiles, { useSerenaLsp: false });
    const neighborFiles = hop.addedFiles.slice(0, 8);
    for (const rel of neighborFiles) {
      if (blocks.length >= 4) break;
      const { fullPath, normalizedRel } = assertInsideWorkspace(workspaceRoot, rel);
      if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
      const stat = fs.statSync(fullPath);
      if (stat.size > 240_000) continue;
      const lines = fs.readFileSync(fullPath, "utf8").replace(/\r\n?/g, "\n").split("\n");
      for (const sym of symbolNames) {
        const esc = sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const defOrCallRe = new RegExp(`\\b${esc}\\b`);
        const hitIdx = lines.findIndex((l) => defOrCallRe.test(l));
        if (hitIdx !== -1) {
          const s = Math.max(0, hitIdx - 4);
          const e = Math.min(lines.length - 1, hitIdx + 12);
          const excerpt = lines
            .slice(s, e + 1)
            .map((l, idx) => `  ${String(s + idx + 1).padStart(4, " ")} | ${l}`)
            .join("\n");
          blocks.push(
            `### Cross-File Definition/Caller Match: \`${normalizedRel}\` (\`${sym}\`, L${s + 1}-L${e + 1})\n\`\`\`${path.extname(normalizedRel).slice(1) || "ts"}\n${excerpt}\n\`\`\``
          );
          break;
        }
      }
    }
  } catch {
    // non-fatal
  }

  return blocks;
}

export async function buildTier2FailureDeltaPrompt(
  workspaceRoot: string,
  outcomes: FilePatchOutcome[],
  report: VerifyReport,
  opts: { useSerenaLsp?: boolean } = {}
): Promise<string> {
  const useSerena = opts.useSerenaLsp !== false;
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

  if (useSerena && serenaPool.isAvailable()) {
    for (const rel of uniqueErrorFiles) {
      const overview = await serenaPool.getSymbolsOverview(workspaceRoot, rel, 6000);
      if (overview) {
        const trimmed =
          overview.length > 1200 ? overview.slice(0, 1200) + "\n... (truncated)" : overview;
        signatureBlocks.push(`### Serena Symbols (${rel})\n\`\`\`json\n${trimmed}\n\`\`\``);
      }
    }
  }

  const discoveredSymbols = new Set<string>();
  for (const diag of report.serenaErrors.slice(0, 6)) {
    for (const id of extractIdentifiersFromDiagnostic(diag)) discoveredSymbols.add(id);
    const win = extractEnclosingSymbolBlock(workspaceRoot, diag);
    if (win) {
      if (win.symbolName) discoveredSymbols.add(win.symbolName);
      signatureBlocks.push(win.formatted);
    }
  }

  const crossFileBlocks = await collectZeroTokenCrossFileSymbolSnippets(
    workspaceRoot,
    uniqueErrorFiles,
    Array.from(discoveredSymbols),
    useSerena
  );
  signatureBlocks.push(...crossFileBlocks);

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
