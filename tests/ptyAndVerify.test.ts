import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";
import { PtyManager } from "../electron/pty/ptyManager.ts";
import {
  MAX_MICRO_RETRIES,
  isEligibleForTier1MicroRepair,
} from "../electron/verify/tier1MicroRepair.ts";
import { compressLogBuiltin } from "../electron/verify/verifyGate.ts";
import type { VerifyReport } from "../src/types/pidevBridge.ts";

test("PtyManager: Python pty.openpty() bridge fallback spawns real interactive TTY, echoes commands, resizes, and closes cleanly", async () => {
  if (process.platform === "win32") return;

  const ptyMgr = new PtyManager();
  let collected = "";

  ptyMgr.on("data", (ev: { ptyId: string; data: string }) => {
    collected += ev.data;
  });

  try {
    const info = await ptyMgr.createSession({
      cwd: os.tmpdir(),
      cols: 90,
      rows: 24,
      preferPythonFallback: true,
    });

    assert.equal(info.backend, "python-pty");
    assert.equal(info.alive, true);

    ptyMgr.resize(info.ptyId, 110, 30);
    ptyMgr.write(
      info.ptyId,
      'python3 -c "import sys; print(\'TTY_CHECK:\', sys.stdout.isatty())"\r'
    );

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !collected.includes("TTY_CHECK: True")) {
      await new Promise((r) => setTimeout(r, 60));
    }

    assert.ok(
      collected.includes("TTY_CHECK: True"),
      `Expected interactive TTY output, got: ${collected}`
    );
    ptyMgr.close(info.ptyId);
  } finally {
    ptyMgr.shutdownAll();
  }
});

test("verifyGate & tier1MicroRepair: ANSI stripping, duplicate line folding, MAX_MICRO_RETRIES=2, and <=3 localized error gating", () => {
  assert.equal(MAX_MICRO_RETRIES, 2);

  const noisyAnsiLog = [
    "\x1b[32mCompiling...\x1b[0m",
    "Downloading shard...",
    "Downloading shard...",
    "Downloading shard...",
    "\x1b[31msrc/app.ts:14:3 - error TS2322: Type 'string' is not assignable to type 'number'.\x1b[0m",
  ].join("\n");

  const compressed = compressLogBuiltin(noisyAnsiLog);
  assert.ok(!compressed.includes("\x1b["), "ANSI sequences must be stripped");
  assert.ok(compressed.includes("Downloading shard...  (repeated ×3)"));
  assert.ok(compressed.includes("error TS2322"));

  const localizedReport: VerifyReport = {
    passed: false,
    status: "VERIFIED_FAIL",
    serenaErrors: [
      { relPath: "src/a.ts", line: 10, severity: "error", message: "Err 1", source: "serena-lsp" },
      { relPath: "src/a.ts", line: 20, severity: "error", message: "Err 2", source: "serena-lsp" },
      { relPath: "src/b.ts", line: 5, severity: "error", message: "Err 3", source: "command" },
    ],
    commandExecuted: "npm run typecheck",
    commandExitCode: 2,
    rawOutputLength: 120,
    compressedLog: "Err",
    compressedBy: "builtin",
    durationMs: 200,
  };

  assert.equal(
    isEligibleForTier1MicroRepair(localizedReport, ["src/a.ts", "src/b.ts"]).eligible,
    true
  );

  // > 3 errors -> ineligible for Tier-1 (escalates directly to Tier-2 Failure-Delta)
  const fourErrorReport: VerifyReport = {
    ...localizedReport,
    serenaErrors: [
      ...localizedReport.serenaErrors,
      { relPath: "src/b.ts", line: 9, severity: "error", message: "Err 4", source: "command" },
    ],
  };
  assert.equal(
    isEligibleForTier1MicroRepair(fourErrorReport, ["src/a.ts", "src/b.ts"]).eligible,
    false
  );

  // Error outside patched files -> ineligible for Tier-1
  assert.equal(
    isEligibleForTier1MicroRepair(localizedReport, ["src/a.ts"]).eligible,
    false
  );
});
