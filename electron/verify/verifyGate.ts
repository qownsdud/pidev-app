import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import type {
  DiagnosticItem,
  VerifyReport,
  WorkspaceSettings,
} from "../../src/types/pidevBridge.ts";
import { findExecutable } from "../shared/paths.ts";
import { serenaPool } from "../shared/serenaClient.ts";
import { assertInsideWorkspace } from "../shared/workspaceStore.ts";

const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

export function compressLogBuiltin(rawOutput: string, maxChars = 4200): string {
  const clean = stripAnsi(rawOutput).replace(/\r\n?/g, "\n").trim();
  if (!clean) return "";

  // 1. Fold consecutive duplicate lines
  const lines = clean.split("\n");
  const folded: string[] = [];
  let prev = "";
  let repeatCount = 0;

  const flushRepeat = (): void => {
    if (repeatCount > 1) {
      folded.push(`${prev}  (repeated ×${repeatCount})`);
    } else if (repeatCount === 1) {
      folded.push(prev);
    }
    repeatCount = 0;
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (repeatCount > 0 && line === prev) {
      repeatCount++;
    } else {
      flushRepeat();
      prev = line;
      repeatCount = 1;
    }
  }
  flushRepeat();

  const joined = folded.join("\n");
  if (joined.length <= maxChars) return joined;

  // 2. Prioritize error / fail / traceback / File:line lines with +/-2 context lines
  const errorLineRe =
    /(?:\berror\b|\bfail(?:ed|ure)?\b|\bexception\b|\btraceback\b|\bpanic\b|:\d+:\d+\s*[-:]|\(\d+,\d+\):\s*error)/i;
  const keepIndices = new Set<number>();

  // Always keep first 10 and last 25 lines
  for (let i = 0; i < Math.min(10, folded.length); i++) keepIndices.add(i);
  for (let i = Math.max(0, folded.length - 25); i < folded.length; i++) keepIndices.add(i);

  for (let i = 0; i < folded.length; i++) {
    if (errorLineRe.test(folded[i])) {
      for (let d = -2; d <= 3; d++) {
        const idx = i + d;
        if (idx >= 0 && idx < folded.length) keepIndices.add(idx);
      }
    }
  }

  const sorted = Array.from(keepIndices).sort((a, b) => a - b);
  const out: string[] = [];
  let lastIdx = -1;
  for (const idx of sorted) {
    if (lastIdx !== -1 && idx > lastIdx + 1) {
      out.push(`... (${idx - lastIdx - 1} lines elided) ...`);
    }
    out.push(folded[idx]);
    lastIdx = idx;
  }

  const condensed = out.join("\n");
  if (condensed.length <= maxChars) return condensed;
  return condensed.slice(0, maxChars) + `\n... (truncated from ${clean.length} chars)`;
}

export function compressVerificationOutput(rawOutput: string): {
  compressed: string;
  by: "rtk" | "builtin" | "none";
} {
  const clean = stripAnsi(rawOutput).trim();
  if (!clean) {
    return { compressed: "", by: "none" };
  }
  if (clean.length <= 600) {
    return { compressed: clean, by: "none" };
  }

  const rtkBin = findExecutable("rtk");
  if (rtkBin) {
    try {
      const res = spawnSync(rtkBin, ["log"], {
        input: clean,
        encoding: "utf8",
        timeout: 8000,
        windowsHide: true,
      });
      const out = (res.stdout || "").trim();
      if (res.status === 0 && out.length > 0) {
        const capped = out.length > 4500 ? compressLogBuiltin(out, 4500) : out;
        return { compressed: capped, by: "rtk" };
      }
    } catch {
      // fall through to builtin compressor
    }
  }

  return {
    compressed: compressLogBuiltin(clean, 4200),
    by: "builtin",
  };
}

export function parseCommandDiagnostics(
  workspaceRoot: string,
  output: string
): DiagnosticItem[] {
  const clean = stripAnsi(output).replace(/\r\n?/g, "\n");
  const items: DiagnosticItem[] = [];
  const seen = new Set<string>();

  const pushDiag = (candPath: string, lineNum: number, msg: string): void => {
    try {
      const { normalizedRel } = assertInsideWorkspace(workspaceRoot, candPath);
      if (!normalizedRel) return;
      const key = `${normalizedRel}:${lineNum}:${msg}`;
      if (seen.has(key)) return;
      seen.add(key);
      items.push({
        relPath: normalizedRel,
        line: Math.max(1, lineNum),
        severity: "error",
        message: msg.trim(),
        source: "command",
      });
    } catch {
      // ignore paths outside workspace
    }
  };

  for (const line of clean.split("\n")) {
    // TypeScript: src/foo.ts(12,5): error TS2322: ... OR src/foo.ts:12:5 - error TS2322: ...
    const tsParen = line.match(/^([^\s(:]+)\((\d+),\d+\):\s*error\s+(.+)$/i);
    if (tsParen) {
      pushDiag(tsParen[1], Number(tsParen[2]), tsParen[3]);
      continue;
    }
    const tsColon = line.match(/^([^\s:]+):(\d+):\d+\s*-\s*error\s+(.+)$/i);
    if (tsColon) {
      pushDiag(tsColon[1], Number(tsColon[2]), tsColon[3]);
      continue;
    }
    // Python: File "/abs/or/rel/foo.py", line 42
    const pyFile = line.match(/File\s+"([^"]+)",\s+line\s+(\d+)/);
    if (pyFile) {
      let p = pyFile[1];
      if (p.startsWith(workspaceRoot)) {
        p = p.slice(workspaceRoot.length).replace(/^[/\\]+/, "");
      }
      pushDiag(p, Number(pyFile[2]), line.trim());
      continue;
    }
    // Rust / Go / GCC: src/lib.rs:14:9: error...
    const generic = line.match(/^([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]+):(\d+)(?::\d+)?:\s*(?:error|fatal)[:\s]+(.+)$/i);
    if (generic) {
      pushDiag(generic[1], Number(generic[2]), generic[3]);
    }
  }

  return items;
}

function runWorkspaceVerifyCommand(
  workspaceRoot: string,
  command: string,
  timeoutMs: number
): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd: workspaceRoot,
      shell: true,
      windowsHide: true,
      env: {
        ...process.env,
        FORCE_COLOR: "0",
        CI: "1",
      },
    });

    let combined = "";
    let settled = false;

    const finish = (exitCode: number, extraNote = ""): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        output: extraNote ? `${combined}\n${extraNote}`.trim() : combined.trim(),
      });
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      finish(124, `[verifyGate] 검증 명령이 타임아웃(${Math.round(timeoutMs / 1000)}s)으로 중단되었습니다.`);
    }, timeoutMs);

    child.stdout?.on("data", (c: Buffer) => {
      if (combined.length < 512 * 1024) {
        combined += c.toString("utf8");
      }
    });

    child.stderr?.on("data", (c: Buffer) => {
      if (combined.length < 512 * 1024) {
        combined += c.toString("utf8");
      }
    });

    child.on("error", (err) => {
      finish(1, `[verifyGate] 명령 실행 오류: ${err.message}`);
    });

    child.on("close", (code) => {
      finish(code ?? 1);
    });
  });
}

export async function runVerifyGate(
  workspaceRoot: string,
  patchedRelPaths: string[],
  settings: Pick<WorkspaceSettings, "verifyEnabled" | "verifyCommand" | "verifyTimeoutSec">
): Promise<VerifyReport> {
  const startedAt = Date.now();
  if (!settings.verifyEnabled) {
    return {
      passed: true,
      status: "SKIPPED",
      serenaErrors: [],
      commandExecuted: null,
      commandExitCode: null,
      rawOutputLength: 0,
      compressedLog: "자동 검증 게이트가 비활성화(Off) 상태입니다.",
      compressedBy: "none",
      durationMs: 0,
    };
  }

  const realRoot = fs.realpathSync(workspaceRoot);
  const serenaErrors: DiagnosticItem[] = [];

  // 1. Serena LSP diagnostics on patched existing files
  if (serenaPool.isAvailable() && patchedRelPaths.length > 0) {
    for (const rel of patchedRelPaths) {
      try {
        const { fullPath, normalizedRel } = assertInsideWorkspace(realRoot, rel);
        if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
        const diags = await serenaPool.getFileErrorDiagnostics(realRoot, normalizedRel, 10_000);
        serenaErrors.push(...diags);
      } catch {
        // ignore deleted or inaccessible file
      }
    }
  }

  // 2. Workspace verification command
  const cmd = (settings.verifyCommand || "").trim();
  let commandExecuted: string | null = null;
  let commandExitCode: number | null = null;
  let rawOutput = "";

  if (cmd) {
    commandExecuted = cmd;
    const timeoutMs = Math.max(5, Number(settings.verifyTimeoutSec || 45)) * 1000;
    const res = await runWorkspaceVerifyCommand(realRoot, cmd, timeoutMs);
    commandExitCode = res.exitCode;
    rawOutput = res.output;

    if (commandExitCode !== 0 && rawOutput) {
      const parsedCmdDiags = parseCommandDiagnostics(realRoot, rawOutput);
      for (const d of parsedCmdDiags) {
        if (!serenaErrors.some((e) => e.relPath === d.relPath && e.line === d.line)) {
          serenaErrors.push(d);
        }
      }
    }
  }

  // 3. Compress verification output via RTK (or built-in fallback)
  const { compressed, by } = compressVerificationOutput(rawOutput);

  const passed =
    serenaErrors.length === 0 && (commandExitCode === null || commandExitCode === 0);

  return {
    passed,
    status: passed ? "VERIFIED_PASS" : "VERIFIED_FAIL",
    serenaErrors,
    commandExecuted,
    commandExitCode,
    rawOutputLength: rawOutput.length,
    compressedLog: compressed,
    compressedBy: by,
    durationMs: Date.now() - startedAt,
  };
}
