import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildCompactDirectoryTreeOverview,
  computeElasticVisionPolicy,
  filterNewNeedFilesRequests,
} from "../electron/context/elasticVisionController.ts";
import { startPidevd } from "../electron/daemon/pidevdServer.ts";
import { buildTier2FailureDeltaPrompt } from "../electron/verify/tier2DeltaBuilder.ts";

test("pidevd daemon auth & HostGateway reverse proxy: enforces Bearer token and proxies remote RPC seamlessly", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "pidevd-test-"));
  const prevCfg = process.env.PIDEV_TEST_CONFIG_DIR;
  process.env.PIDEV_TEST_CONFIG_DIR = path.join(tmpBase, "cfg");

  let remoteDaemon: Awaited<ReturnType<typeof startPidevd>> | null = null;
  let localDaemon: Awaited<ReturnType<typeof startPidevd>> | null = null;
  try {
    remoteDaemon = await startPidevd({
      port: 0,
      bindHost: "127.0.0.1",
      requireAuth: true,
      pairingToken: "pidev_secret_test_token_12345",
      mockAgyTurnHandler: async () => ({ rawResponse: "remote ok" }),
    });

    // 1. Direct unauthenticated call to remote `pidevd` must return 401
    const unauthRes = await fetch(`${remoteDaemon.url}/api/daemon/health`);
    assert.equal(unauthRes.status, 401);

    // 2. Authenticated call with Bearer token succeeds
    const authRes = await fetch(`${remoteDaemon.url}/api/daemon/health`, {
      headers: { Authorization: "Bearer pidev_secret_test_token_12345" },
    });
    assert.equal(authRes.status, 200);
    const health = (await authRes.json()) as { ok: boolean; daemon: string; machineId: string };
    assert.equal(health.ok, true);
    assert.equal(health.daemon, "pidevd");
    assert.ok(health.machineId.length > 3);

    // 3. Local client daemon pairs remote host and proxies `/api/remote/:hostId/...` without browser auth headers
    localDaemon = await startPidevd({
      port: 0,
      bindHost: "127.0.0.1",
      requireAuth: false,
      mockAgyTurnHandler: async () => ({ rawResponse: "local ok" }),
    });

    const pairRes = await fetch(`${localDaemon.url}/api/hosts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        label: "Home Desktop",
        address: remoteDaemon.url,
        token: "pidev_secret_test_token_12345",
      }),
    });
    assert.equal(pairRes.status, 200);
    const pairJson = (await pairRes.json()) as {
      ok: boolean;
      host: { id: string; online: boolean; latencyMs: number };
    };
    assert.equal(pairJson.ok, true);
    assert.equal(pairJson.host.online, true);

    // Verify encrypted token on disk never stores plaintext token
    const hostsRaw = fs.readFileSync(
      path.join(process.env.PIDEV_TEST_CONFIG_DIR, "pidev-hosts.json"),
      "utf8"
    );
    assert.ok(!hostsRaw.includes("pidev_secret_test_token_12345"));

    // Proxy call through local gateway `/api/remote/:hostId/api/workspace`
    const proxiedRes = await fetch(
      `${localDaemon.url}/api/remote/${pairJson.host.id}/api/workspace`
    );
    assert.equal(proxiedRes.status, 200);
    const proxiedData = (await proxiedRes.json()) as { running: boolean };
    assert.equal(proxiedData.running, true);
  } finally {
    await localDaemon?.shutdown();
    await remoteDaemon?.shutdown();
    if (prevCfg === undefined) delete process.env.PIDEV_TEST_CONFIG_DIR;
    else process.env.PIDEV_TEST_CONFIG_DIR = prevCfg;
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Elastic Vision: preserves 1-bounce on trivial edits, allows multi-hop bounces on complex tasks, prevents cycles, and enriches VerifyGate delta", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-elastic-"));
  try {
    // 1. Policy tiers
    const trivialPol = computeElasticVisionPolicy({
      tier: "trivial",
      resolvedGear: "eco",
      targetFileCount: 1,
    });
    assert.equal(trivialPol.maxBounces, 1);

    const complexPol = computeElasticVisionPolicy({
      tier: "complex",
      resolvedGear: "eco",
      targetFileCount: 2,
    });
    assert.equal(complexPol.maxBounces, 3);
    assert.ok(complexPol.promotedByteBudget >= 240_000);

    // 2. Fair directory tree overview keeps `src/` and `tests/` visible even when `assets/` has 200 files
    const manyPaths = [
      ...Array.from({ length: 200 }, (_, i) => `assets/item_${String(i).padStart(3, "0")}.txt`),
      "src/coreKernel.ts",
      "tests/coreKernel.test.ts",
    ];
    const tree = buildCompactDirectoryTreeOverview(manyPaths, 60);
    assert.ok(tree.includes("src/coreKernel.ts"));
    assert.ok(tree.includes("tests/coreKernel.test.ts"));
    assert.ok(tree.includes("assets/ (+"));

    // 3. Cycle filter rejects duplicate full-file or warm-cached `[NEED_FILES]`
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, "src", "types.ts"),
      "export interface SharedContract {\n  computeQuotaBudget(limit: number): number;\n}\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(ws, "src", "consumer.ts"),
      'import type { SharedContract } from "./types.ts";\n\nexport function runCheck(c: SharedContract): number {\n  return c.computeQuotaBudge(10);\n}\n',
      "utf8"
    );

    const warm = new Map<string, string>([["src/types.ts", "full:abc123"]]);
    const filtered = filterNewNeedFilesRequests({
      requests: [{ relPath: "src/types.ts" }, { relPath: "src/consumer.ts" }],
      workspaceRoot: ws,
      alreadyForcedFull: new Set(),
      alreadyRequestedRanges: new Map(),
      warmSentHashes: warm,
    });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].relPath, "src/consumer.ts");

    // 4. 0-token Failure-Delta cross-file symbol enrichment
    const delta = await buildTier2FailureDeltaPrompt(
      ws,
      [
        {
          relPath: "src/consumer.ts",
          fullPath: path.join(ws, "src", "consumer.ts"),
          operation: "modify",
          stage: "fuzzy-ts",
          applied: true,
          needsManualMerge: false,
          beforeContent: "",
          afterContent: "",
          rawPatchSnippet: "--- a/src/consumer.ts\n+++ b/src/consumer.ts",
          eol: "LF",
        },
      ],
      {
        passed: false,
        status: "VERIFIED_FAIL",
        serenaErrors: [
          {
            relPath: "src/consumer.ts",
            line: 4,
            severity: "error",
            symbol: "SharedContract",
            message: "Property 'computeQuotaBudge' does not exist on type 'SharedContract'.",
            source: "command",
          },
        ],
        commandExecuted: "tsc --noEmit",
        commandExitCode: 1,
        rawOutputLength: 100,
        compressedLog: "src/consumer.ts(4,12): error TS2551",
        compressedBy: "builtin",
        durationMs: 25,
      },
      { useSerenaLsp: false }
    );
    assert.ok(delta.includes("Cross-File Definition/Caller Match: `src/types.ts`"));
    assert.ok(delta.includes("computeQuotaBudget"));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
