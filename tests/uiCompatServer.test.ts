import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startCompatUiServer } from "../electron/compat/uiCompatServer.ts";

test("uiCompatServer E2E: pure in-app Eco 1-Shot agy engine (0 browser popups, AST signature pruning, [NEED_FILES] 1-bounce auto-fetch, Cascade Patch, warm cache telemetry, and byte-exact turn rollback)", async () => {
  const wsProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-agy-proj-"));
  const cpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-agy-cp-"));
  const testCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-agy-cfg-"));
  process.env.PIDEV_TEST_CONFIG_DIR = testCfgDir;

  const origMathContent = [
    'import { scaleFactor } from "./helper.ts";',
    "",
    "export function add(a: number, b: number): number {",
    "  return a + b;",
    "}",
    "",
  ].join("\n");

  const helperContent = [
    "export interface ScaleOptions {",
    "  clamp: boolean;",
    "}",
    "",
    "export function scaleFactor(x: number, opts?: ScaleOptions): number {",
    "  const secretInternalConstant = 3;",
    "  const raw = x * secretInternalConstant;",
    "  return opts?.clamp ? Math.min(100, raw) : raw;",
    "}",
    "",
  ].join("\n");

  fs.mkdirSync(path.join(wsProjectDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(wsProjectDir, "src", "math.ts"), origMathContent, "utf8");
  fs.writeFileSync(path.join(wsProjectDir, "src", "helper.ts"), helperContent, "utf8");

  const capturedPrompts: string[] = [];

  const started = await startCompatUiServer({
    port: 0,
    checkpointsDir: cpDir,
    mockAgyTurnHandler: async (params, callbacks) => {
      capturedPrompts.push(params.prompt);

      // Bounce 0: `src/math.ts` is sent in full, while 1-hop `src/helper.ts` is sent as AST Outline!
      // Simulate the model requesting full body of `src/helper.ts` via `[NEED_FILES: src/helper.ts]`
      if (capturedPrompts.length === 1) {
        assert.equal(params.gear, "eco");
        assert.ok(params.prompt.includes("### File: `src/math.ts`"));
        assert.ok(params.prompt.includes("### Outline (signatures only): `src/helper.ts`"));
        assert.ok(!params.prompt.includes("secretInternalConstant"));
        return {
          rawResponse: "[NEED_FILES: src/helper.ts]",
          usage: {
            inputTokens: 1200,
            outputTokens: 18,
            thinkingTokens: 12,
            cacheReadTokens: 0,
            totalTokens: 1218,
          },
        };
      }

      // Bounce 1: `src/helper.ts` is now promoted to Full Text while `src/math.ts` is reused from warm cache!
      assert.ok(params.prompt.includes("secretInternalConstant"));
      assert.ok(params.prompt.includes("Cached in active session (unchanged on disk): src/math.ts"));

      const reply = [
        "`src/helper.ts`의 내부 상수(3)를 확인해 `src/math.ts`에 `scaledAdd` 함수를 추가했습니다.",
        "",
        "[PIDEV-PATCH-V1]",
        "```diff",
        "--- a/src/math.ts",
        "+++ b/src/math.ts",
        "@@ -3,3 +3,7 @@",
        " export function add(a: number, b: number): number {",
        "   return a + b;",
        " }",
        "+",
        "+export function scaledAdd(a: number, b: number): number {",
        "+  return scaleFactor(a + b);",
        "+}",
        "```",
        "[/PIDEV-PATCH-V1]",
      ].join("\n");

      // Stream in chunks to exercise real-time prose filter
      callbacks.onProseDelta?.(reply.slice(0, 45));
      callbacks.onProseDelta?.(reply.slice(45));

      return {
        rawResponse: reply,
        usage: {
          inputTokens: 420,
          outputTokens: 95,
          thinkingTokens: 30,
          cacheReadTokens: 1180,
          totalTokens: 515,
        },
      };
    },
  });

  try {
    // 1. Restored academic GUI is served with ZERO Web Gemini extension clutter
    const htmlRes = await fetch(`${started.url}/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.ok(htmlText.includes('font-family: "PidevAcademic"'));
    assert.ok(!htmlText.includes("btnModalOpenGemini"));
    assert.ok(htmlText.includes("Antigravity 쿼터 & 초절감 엔진"));
    assert.ok(htmlText.includes('id="btnGoogleLogin"'));
    assert.ok(htmlText.includes('id="gearSelect"'));
    assert.ok(htmlText.includes('<span class="sel-k">model</span>'));
    assert.ok(htmlText.includes('<span class="sel-k">range</span>'));
    assert.ok(htmlText.includes('<span class="sel-k">think</span>'));
    assert.ok(htmlText.includes("function formatResetCountdown("));
    assert.ok(htmlText.includes('id="authCodeModal"'));
    assert.ok(htmlText.includes('id="authCodeInput"'));
    assert.ok(htmlText.includes('id="btnSubmitAuthCode"'));
    assert.ok(htmlText.includes("function decodeLocalFileHref("));
    assert.ok(htmlText.includes("md-inline-img"));

    // 1b. /api/files/raw?fullPath=... serves readable local image inline
    const samplePngPath = path.join(wsProjectDir, "sample.png");
    fs.writeFileSync(samplePngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const rawImgRes = await fetch(
      `${started.url}/api/files/raw?fullPath=${encodeURIComponent(samplePngPath)}`
    );
    assert.equal(rawImgRes.status, 200);
    assert.equal(rawImgRes.headers.get("content-type"), "image/png");

    // 2. Auth status reports exact Google account email + plan name + live quota
    const authRes = await fetch(`${started.url}/api/auth/status`);
    const authJson = (await authRes.json()) as {
      loggedIn: boolean;
      email: string;
      planName: string;
      quota: { gemini5hPercent: number; geminiWeeklyPercent: number };
    };
    assert.equal(authJson.loggedIn, true);
    assert.equal(authJson.email, "dev@gmail.com");
    assert.equal(authJson.planName, "Google AI Pro");
    assert.equal(authJson.quota.gemini5hPercent, 85);

    // 2b. Interactive OAuth authorization code flow endpoints
    const loginStartRes = await fetch(`${started.url}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "antigravity" }),
    });
    assert.equal(loginStartRes.status, 200);
    const loginStartJson = (await loginStartRes.json()) as {
      ok: boolean;
      authUrl: string;
      waitingForCode: boolean;
    };
    assert.equal(loginStartJson.ok, true);
    assert.equal(loginStartJson.waitingForCode, true);
    assert.ok(loginStartJson.authUrl.startsWith("https://accounts.google.com/"));

    const emptyCodeRes = await fetch(`${started.url}/api/auth/login/code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "" }),
    });
    assert.equal(emptyCodeRes.status, 400);

    const submitCodeRes = await fetch(`${started.url}/api/auth/login/code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "4/mock-auth-code" }),
    });
    assert.equal(submitCodeRes.status, 200);
    const submitCodeJson = (await submitCodeRes.json()) as { ok: boolean };
    assert.equal(submitCodeJson.ok, true);

    // 3. Register project & open conversation (defaults to `eco:gemini-4-hydrogen`)
    const addProjRes = await fetch(`${started.url}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: wsProjectDir }),
    });
    const projJson = (await addProjRes.json()) as { project: { id: string } };

    const convRes = await fetch(`${started.url}/api/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId: projJson.project.id,
        scopePath: wsProjectDir,
        title: "Eco 1-Shot Test",
      }),
    });
    const convJson = (await convRes.json()) as {
      conversation: { id: string };
      state: { model: { id: string }; thinkingLevel: string };
      models: Array<{ id: string }>;
    };
    const convId = convJson.conversation.id;
    assert.equal(convJson.state.model.id, "auto:auto");

    // Auditor thin hook: routes mounted, Claude disabled in mock mode → Gemini-only fallback, .pidev/ created
    assert.ok(htmlText.includes('src="/bundle/auditor-ui.js"'));
    const audStateRes = await fetch(`${started.url}/api/auditor/state?conversationId=${encodeURIComponent(convId)}`);
    assert.equal(audStateRes.status, 200);
    const audState = (await audStateRes.json()) as {
      claude: { installed: boolean };
      autoAudit: boolean;
      snapshot: { task: string; decisions: string } | null;
    };
    assert.equal(audState.claude.installed, false);
    assert.equal(audState.autoAudit, false);
    assert.ok(audState.snapshot?.task.includes("# Current Task"));
    assert.ok(fs.existsSync(path.join(wsProjectDir, ".pidev", "task.md")));
    assert.equal(convJson.state.thinkingLevel, "auto");
    assert.ok(convJson.models.some((m) => m.id === "agent:gemini-4-carbon"));
    assert.ok(!convJson.models.some((m) => m.id.includes("claude")));

    // Switch thinking to "low" in fast unit test to skip 5s Serena Python LSP cold-boot
    await fetch(`${started.url}/api/session/thinking`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: convId, level: "low" }),
    });

    // 4. Send prompt -> completes 100% in-app (Bounce 0 -> [NEED_FILES] -> Bounce 1 -> Cascade Patch!)
    const promptRes = await fetch(`${started.url}/api/session/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversationId: convId,
        message: "Add scaledAdd(a, b) to src/math.ts",
        attachments: [],
        mode: "prompt",
      }),
    });
    assert.equal(promptRes.status, 200);

    // Wait for async in-app turn settlement (`runningConvs` empty)
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const wsRes = await fetch(`${started.url}/api/workspace`);
      const wsJson = (await wsRes.json()) as { runningConvs: string[] };
      if (
        wsJson.runningConvs.length === 0 &&
        fs.readFileSync(path.join(wsProjectDir, "src", "math.ts"), "utf8").includes("scaledAdd")
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(capturedPrompts.length, 2, "Expected Bounce 0 + 1 auto-fetch bounce");
    const patchedMath = fs.readFileSync(path.join(wsProjectDir, "src", "math.ts"), "utf8");
    assert.ok(patchedMath.includes("export function scaledAdd"));

    // 5. Reopen conversation: verify clean prose (no raw [PIDEV-PATCH-V1] or [NEED_FILES]) + cacheRead telemetry
    const reopenRes = await fetch(
      `${started.url}/api/conversations/${encodeURIComponent(convId)}/open`,
      { method: "POST" }
    );
    const reopenJson = (await reopenRes.json()) as {
      messages: Array<{
        role: string;
        content: unknown;
        usage?: { input?: number; cacheRead?: number };
      }>;
      touchedFiles: Array<{ relPath: string }>;
    };
    assert.ok(reopenJson.touchedFiles.some((f) => f.relPath === "src/math.ts"));

    const assistantTextMsg = [...reopenJson.messages]
      .reverse()
      .find(
        (m) =>
          m.role === "assistant" &&
          Array.isArray(m.content) &&
          (m.content as Array<{ type?: string }>)[0]?.type === "text"
      );
    assert.ok(assistantTextMsg);
    const savedProse = ((assistantTextMsg!.content as Array<{ text: string }>)[0]?.text) || "";
    assert.ok(savedProse.includes("scaledAdd"));
    assert.ok(!savedProse.includes("[PIDEV-PATCH-V1]"));
    assert.ok(!savedProse.includes("[NEED_FILES"));
    assert.equal(assistantTextMsg!.usage?.cacheRead, 1180);

    // 6. Delete turn with file rollback -> byte-exact restoration!
    const mutateRes = await fetch(
      `${started.url}/api/conversations/${encodeURIComponent(convId)}/turns/mutate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete",
          turnIndex: 0,
          rollbackFiles: true,
        }),
      }
    );
    assert.equal(mutateRes.status, 200);
    assert.equal(
      fs.readFileSync(path.join(wsProjectDir, "src", "math.ts"), "utf8"),
      origMathContent
    );
  } finally {
    delete process.env.PIDEV_TEST_CONFIG_DIR;
    await started.shutdown();
    fs.rmSync(wsProjectDir, { recursive: true, force: true });
    fs.rmSync(cpDir, { recursive: true, force: true });
    fs.rmSync(testCfgDir, { recursive: true, force: true });
  }
});

test("uiCompatServer: Reference Workspaces (/refs) and Split Chat Passive Open (?passive=1)", async () => {
  const mainProjDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-main-proj-"));
  const refProjDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-ref-proj-"));
  const cpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-ref-cp-"));
  const testCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-ref-cfg-"));
  process.env.PIDEV_TEST_CONFIG_DIR = testCfgDir;

  fs.mkdirSync(path.join(mainProjDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(mainProjDir, "src", "app.ts"), "export const app = 1;\n", "utf8");
  fs.mkdirSync(path.join(refProjDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(refProjDir, "src", "sharedTypes.ts"),
    "export interface SharedUser { id: string; role: string; }\n",
    "utf8"
  );

  const started = await startCompatUiServer({
    port: 0,
    checkpointsDir: cpDir,
  });

  try {
    // 1. Create two conversations
    const c1Res = await fetch(`${started.url}/api/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: mainProjDir, title: "Primary Tab" }),
    });
    const c1 = (await c1Res.json()) as { conversation: { id: string } };
    const c2Res = await fetch(`${started.url}/api/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: mainProjDir, title: "Split Tab" }),
    });
    const c2 = (await c2Res.json()) as { conversation: { id: string } };

    // 2. Make c1 the primary active conversation
    const open1 = await fetch(
      `${started.url}/api/conversations/${encodeURIComponent(c1.conversation.id)}/open`,
      { method: "POST" }
    );
    assert.equal(open1.status, 200);

    // 3. Open c2 passively (for Split Chat Pane) and verify activeConversationId stays c1
    const open2Passive = await fetch(
      `${started.url}/api/conversations/${encodeURIComponent(c2.conversation.id)}/open?passive=1`,
      { method: "POST" }
    );
    assert.equal(open2Passive.status, 200);
    const wsAfterPassive = (await (await fetch(`${started.url}/api/workspace`)).json()) as {
      activeConversationId: string;
    };
    assert.equal(
      wsAfterPassive.activeConversationId,
      c1.conversation.id,
      "Passive open for split chat pane must not overwrite primary activeConversationId"
    );

    // 4. Attach reference workspace to c1 and verify persistence + removal
    const addRefRes = await fetch(
      `${started.url}/api/conversations/${encodeURIComponent(c1.conversation.id)}/refs`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ addPath: refProjDir }),
      }
    );
    assert.equal(addRefRes.status, 200);
    const addRefJson = (await addRefRes.json()) as {
      ok: boolean;
      conversation: { refWorkspaces?: string[] };
    };
    assert.equal(addRefJson.ok, true);
    assert.deepEqual(addRefJson.conversation.refWorkspaces, [path.resolve(refProjDir)]);

    const remRefRes = await fetch(
      `${started.url}/api/conversations/${encodeURIComponent(c1.conversation.id)}/refs`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ removePath: refProjDir }),
      }
    );
    assert.equal(remRefRes.status, 200);
    const remRefJson = (await remRefRes.json()) as {
      ok: boolean;
      conversation: { refWorkspaces?: string[] };
    };
    assert.deepEqual(remRefJson.conversation.refWorkspaces, []);
  } finally {
    delete process.env.PIDEV_TEST_CONFIG_DIR;
    await started.shutdown();
    fs.rmSync(mainProjDir, { recursive: true, force: true });
    fs.rmSync(refProjDir, { recursive: true, force: true });
    fs.rmSync(cpDir, { recursive: true, force: true });
    fs.rmSync(testCfgDir, { recursive: true, force: true });
  }
});
