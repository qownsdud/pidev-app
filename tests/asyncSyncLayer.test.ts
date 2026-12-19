import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readPidevDocs, writePidevDoc } from "../electron/auditor/pidevStateSync.ts";
import { GistSyncProvider } from "../electron/sync/gistSyncProvider.ts";
import { AsyncSyncEngine } from "../electron/sync/syncEngine.ts";

test("AsyncSyncEngine (FolderSyncProvider): Dual-boot Write-Own/Read-All aggregation + Windows CRLF/backslash -> POSIX/LF blueprint handover", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-sync-folder-"));
  const prevCfg = process.env.PIDEV_TEST_CONFIG_DIR;
  process.env.PIDEV_TEST_CONFIG_DIR = path.join(tmpBase, "cfg");

  try {
    const sharedNtfsDir = path.join(tmpBase, "shared-ntfs-partition");
    const repoWin = path.join(tmpBase, "my-project");
    const repoLinux = path.join(tmpBase, "my-project-linux", "my-project");
    fs.mkdirSync(repoWin, { recursive: true });
    fs.mkdirSync(repoLinux, { recursive: true });

    // 1. Simulate Windows dual-boot session writing usage + CRLF/backslash blueprint
    const winSync = new AsyncSyncEngine({
      customSyncDir: path.join(tmpBase, "win-local"),
      machineIdOverride: "workstation-win32",
    });
    winSync.updateConfig({
      provider: "folder",
      folderPath: sharedNtfsDir,
      machineLabel: "Desktop (Windows 11)",
      shareBlueprints: true,
    });

    writePidevDoc(repoWin, "decisions", "# Project Decisions\r\n- Keep 0-quota engines intact.\r\n");
    fs.writeFileSync(
      path.join(repoWin, ".pidev", "task.md"),
      "# Current Task\r\n## 1. 최종 합의 목표\r\n- Implement Orca sync\r\n\r\n## 4. 수정 허용 파일 범위\r\n- electron\\sync\\syncEngine.ts\r\n",
      "utf8"
    );

    winSync.recordTurnUsageLocalFirst({
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadTokens: 8500,
      totalTokens: 10000,
    });
    const winPush = await winSync.syncNow({ activeWorkspaceRoot: repoWin });
    assert.equal(winPush.ok, true);
    assert.ok(fs.existsSync(path.join(sharedNtfsDir, "usage__workstation-win32.json")));

    // 2. Reboot into Ubuntu on the same PC -> writes ONLY `usage__workstation-linux.json` and sums both!
    const linuxSync = new AsyncSyncEngine({
      customSyncDir: path.join(tmpBase, "linux-local"),
      machineIdOverride: "workstation-linux",
    });
    linuxSync.updateConfig({
      provider: "folder",
      folderPath: sharedNtfsDir,
      machineLabel: "Desktop (Ubuntu 24.04)",
      shareBlueprints: true,
    });
    linuxSync.recordTurnUsageLocalFirst({
      inputTokens: 800,
      outputTokens: 200,
      cacheReadTokens: 4000,
      totalTokens: 5000,
    });

    const linuxSyncRes = await linuxSync.syncNow();
    assert.equal(linuxSyncRes.ok, true);
    assert.ok(fs.existsSync(path.join(sharedNtfsDir, "usage__workstation-linux.json")));
    assert.ok(fs.existsSync(path.join(sharedNtfsDir, "usage__workstation-win32.json")));

    const agg = linuxSync.getAggregatedStatus(repoLinux);
    assert.equal(agg.machines.length, 2);
    assert.equal(agg.aggregated.today.totalTokens, 15000);
    assert.equal(agg.aggregated.today.cacheReadTokens, 12500);
    assert.equal(agg.aggregated.today.requests, 2);

    // Verify Windows backslash path was normalized to POSIX `electron/sync/syncEngine.ts` and LF!
    assert.ok(agg.peerBlueprintForActiveRepo);
    assert.deepEqual(agg.peerBlueprintForActiveRepo!.allowedScope, [
      "electron/sync/syncEngine.ts",
    ]);
    assert.ok(!agg.peerBlueprintForActiveRepo!.taskMd.includes("\r\n"));

    // Apply handed-over blueprint into Ubuntu workspace
    linuxSync.applyPeerBlueprintToWorkspace(repoLinux);
    const linuxDocs = readPidevDocs(repoLinux);
    assert.match(linuxDocs.task, /Implement Orca sync/);
    assert.match(linuxDocs.task, /electron\/sync\/syncEngine\.ts/);
  } finally {
    if (prevCfg === undefined) delete process.env.PIDEV_TEST_CONFIG_DIR;
    else process.env.PIDEV_TEST_CONFIG_DIR = prevCfg;
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("AsyncSyncEngine (GistSyncProvider): Secret Gist creation, ETag 304 zero-quota poll, offline dirty recovery, and <=2s bounded shutdown flush", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-sync-gist-"));
  const prevCfg = process.env.PIDEV_TEST_CONFIG_DIR;
  process.env.PIDEV_TEST_CONFIG_DIR = path.join(tmpBase, "cfg");

  // Spin up a local Mock GitHub Gist API Server supporting POST, PATCH, GET + ETag 304 + hang simulation
  const gistFiles: Record<string, { filename: string; content: string }> = {};
  let gistVersion = 1;
  let simulateHang = false;
  let count304 = 0;
  let lastCreatedPublicFlag: boolean | null = null;

  const mockGistServer = http.createServer(async (req, res) => {
    if (simulateHang) {
      // Never respond (tests bounded <=2s shutdown flush!)
      return;
    }
    let bodyStr = "";
    for await (const chunk of req) bodyStr += chunk.toString("utf8");

    if (req.method === "POST" && req.url === "/gists") {
      const parsed = JSON.parse(bodyStr) as {
        public: boolean;
        files: Record<string, { content: string }>;
      };
      lastCreatedPublicFlag = parsed.public;
      for (const [k, v] of Object.entries(parsed.files)) {
        gistFiles[k] = { filename: k, content: v.content };
      }
      gistVersion++;
      res.writeHead(201, { "Content-Type": "application/json", ETag: `"v${gistVersion}"` });
      res.end(JSON.stringify({ id: "gist_secret_999", files: gistFiles }));
      return;
    }

    if (req.method === "PATCH" && req.url === "/gists/gist_secret_999") {
      const parsed = JSON.parse(bodyStr) as { files: Record<string, { content: string }> };
      for (const [k, v] of Object.entries(parsed.files)) {
        gistFiles[k] = { filename: k, content: v.content };
      }
      gistVersion++;
      res.writeHead(200, { "Content-Type": "application/json", ETag: `"v${gistVersion}"` });
      res.end(JSON.stringify({ id: "gist_secret_999", files: gistFiles }));
      return;
    }

    if (req.method === "GET" && req.url === "/gists/gist_secret_999") {
      const curTag = `"v${gistVersion}"`;
      if (req.headers["if-none-match"] === curTag) {
        count304++;
        res.writeHead(304);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json", ETag: curTag });
      res.end(JSON.stringify({ id: "gist_secret_999", files: gistFiles }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mockGistServer.listen(0, "127.0.0.1", () => resolve()));
  const port = (mockGistServer.address() as { port: number }).port;
  const apiBaseUrl = `http://127.0.0.1:${port}`;

  try {
    const laptopSync = new AsyncSyncEngine({
      customSyncDir: path.join(tmpBase, "laptop"),
      machineIdOverride: "laptop-linux",
    });
    laptopSync.updateConfig({
      provider: "gist",
      gistToken: "ghp_mock_secret_token",
      gistApiBaseUrl: apiBaseUrl,
      machineLabel: "Laptop (Ubuntu)",
    });

    laptopSync.recordTurnUsageLocalFirst({
      inputTokens: 500,
      outputTokens: 100,
      cacheReadTokens: 2400,
      totalTokens: 3000,
    });

    // First sync creates Secret Gist (`public: false`) and pulls
    const s1 = await laptopSync.syncNow();
    assert.equal(s1.ok, true);
    assert.equal(lastCreatedPublicFlag, false);
    assert.equal(laptopSync.getPublicConfigView().gistId, "gist_secret_999");

    // Second sync with no local dirty changes hits ETag 304 Not Modified!
    const s2 = await laptopSync.syncNow();
    assert.equal(s2.ok, true);
    assert.equal(count304, 1);

    // Simulate network hang during shutdown -> `flushOnShutdown(300)` MUST return within ~350ms and keep `dirty: true`!
    simulateHang = true;
    laptopSync.recordTurnUsageLocalFirst({
      inputTokens: 400,
      outputTokens: 100,
      cacheReadTokens: 1500,
      totalTokens: 2000,
    });
    const t0 = Date.now();
    await laptopSync.flushOnShutdown(300);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1000, `Shutdown flush blocked too long: ${elapsed}ms`);
    assert.equal(laptopSync.getAggregatedStatus().dirty, true);

    // Next boot (`new AsyncSyncEngine`) automatically recovers the dirty offline delta!
    simulateHang = false;
    mockGistServer.closeAllConnections?.();
    const rebootedLaptop = new AsyncSyncEngine({
      customSyncDir: path.join(tmpBase, "laptop"),
      machineIdOverride: "laptop-linux",
    });
    assert.equal(rebootedLaptop.getAggregatedStatus().dirty, true);
    const s3 = await rebootedLaptop.syncNow();
    assert.equal(s3.ok, true);
    assert.equal(rebootedLaptop.getAggregatedStatus().dirty, false);
    assert.equal(rebootedLaptop.getAggregatedStatus().aggregated.today.totalTokens, 5000);
  } finally {
    mockGistServer.closeAllConnections?.();
    await new Promise<void>((resolve) => mockGistServer.close(() => resolve()));
    if (prevCfg === undefined) delete process.env.PIDEV_TEST_CONFIG_DIR;
    else process.env.PIDEV_TEST_CONFIG_DIR = prevCfg;
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("GistSyncProvider: every PC converges on the account's OLDEST mailbox Gist (no split mailboxes)", async () => {
  const mailboxes = [
    {
      id: "gist_newer",
      public: false,
      description: "pidev-app Async Sync Mailbox (Usage & Blueprint Handover — Secret)",
      created_at: "2026-12-20T01:06:00Z",
      files: { "usage__pc-b.json": {} },
    },
    {
      id: "gist_oldest",
      public: false,
      description: "pidev-app Async Sync Mailbox (Usage & Blueprint Handover — Secret)",
      created_at: "2026-12-12T10:00:00Z",
      files: { "usage__pc-a.json": {} },
    },
    { id: "gist_unrelated", public: false, description: "notes", created_at: "2026-01-01T00:00:00Z", files: { "a.txt": {} } },
  ];
  const srv = http.createServer((req, res) => {
    if (req.method === "GET" && (req.url || "").startsWith("/gists?")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(mailboxes));
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  try {
    const addr = srv.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const seen: string[] = [];
    const provider = new GistSyncProvider({
      token: "t",
      gistId: "gist_newer",
      apiBaseUrl: `http://127.0.0.1:${port}`,
      onGistIdCreated: (id) => seen.push(id),
    });
    const rec = await provider.reconcileCanonicalGist();
    assert.deepEqual(rec, { ok: true, changed: true });
    assert.deepEqual(seen, ["gist_oldest"]);
    const again = await provider.reconcileCanonicalGist();
    assert.deepEqual(again, { ok: true, changed: false });
  } finally {
    srv.close();
  }
});
