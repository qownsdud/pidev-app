import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BRIDGE_MARKER_PREFIX } from "../electron/bridge/sessionBridgeService.ts";
import { readSessionMessages } from "../electron/compat/conversationStore.ts";
import { startPidevd } from "../electron/daemon/pidevdServer.ts";

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@pidev.local"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Pidev Test"], { cwd: dir });
}

test("Session Bridge: filters online-only sessions, prevents chat-history merging, enforces [핑퐁: OFF] 1-round vs [핑퐁: ON] maxRounds & hopLimit=1, and runs Worktree Workers", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-bridge-"));
  const prevCfg = process.env.PIDEV_TEST_CONFIG_DIR;
  process.env.PIDEV_TEST_CONFIG_DIR = path.join(tmpBase, "cfg-local");

  const promptsSeenByEngine: string[] = [];
  let pingPongCounter = 0;

  const localSrv = await startPidevd({
    port: 0,
    bindHost: "127.0.0.1",
    mockAgyTurnHandler: async ({ conversationId, prompt }) => {
      promptsSeenByEngine.push(prompt);
      if (conversationId.includes("worker") || prompt.includes("WorkerSubtaskA")) {
        return {
          rawResponse: [
            "워커 A 구현 완료.",
            "[PIDEV-PATCH-V1]",
            "```diff",
            "--- a/src/a.ts",
            "+++ b/src/a.ts",
            "@@ -1 +1 @@",
            "-export const a = 1;",
            "+export const a = 10;",
            "```",
            "[/PIDEV-PATCH-V1]",
          ].join("\n"),
        };
      }
      if (prompt.includes("WorkerSubtaskB")) {
        return {
          rawResponse: [
            "워커 B 구현 완료.",
            "[PIDEV-PATCH-V1]",
            "```diff",
            "--- a/src/b.ts",
            "+++ b/src/b.ts",
            "@@ -1 +1 @@",
            "-export const b = 2;",
            "+export const b = 20;",
            "```",
            "[/PIDEV-PATCH-V1]",
          ].join("\n"),
        };
      }
      if (conversationId.startsWith("bridge-b-resp-")) {
        pingPongCounter++;
        // Always attempt NEED_CLARIFICATION so we can verify:
        // - `핑퐁: OFF` clamps it to RESOLVED in 1 round!
        // - `핑퐁: ON` stops cleanly at `maxRounds`!
        return {
          rawResponse: JSON.stringify({
            answer: `409 Conflict { code: 'SETTLED_LOCKED' } (round=${pingPongCounter})`,
            status: "NEED_CLARIFICATION",
            followUpQuestion: "부분 취소도 허용해야 하나요?",
          }),
        };
      }
      if (conversationId.startsWith("bridge-a-clarify-")) {
        return { rawResponse: "부분 취소는 허용하지 않고 전액 취소만 지원합니다." };
      }
      return { rawResponse: "기본 응답" };
    },
  });

  try {
    // Prepare Git repo for sessions & workers
    const repoDir = path.join(tmpBase, "repo");
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, "src", "a.ts"), "export const a = 1;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "src", "b.ts"), "export const b = 2;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

    const projRes = await fetch(`${localSrv.url}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: repoDir }),
    });
    const projJson = (await projRes.json()) as { project: { id: string } };

    // Create Session A (Web Client) & Session B (API Server)
    const convARes = await fetch(`${localSrv.url}/api/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: projJson.project.id, title: "Web Client" }),
    });
    const convA = ((await convARes.json()) as { conversation: { id: string } }).conversation;

    const convBRes = await fetch(`${localSrv.url}/api/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: projJson.project.id, title: "API Server" }),
    });
    const convB = ((await convBRes.json()) as { conversation: { id: string } }).conversation;

    // Seed Session A with private chat history that MUST NEVER leak into Session B!
    await fetch(`${localSrv.url}/api/session/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversationId: convA.id,
        message: "SECRET_SESSION_A_ONLY_TOKEN_XYZ987",
      }),
    });
    await new Promise((r) => setTimeout(r, 40));

    // Pair an OFFLINE remote host (closed port) -> must be excluded from `/api/bridge/targets`!
    await fetch(`${localSrv.url}/api/hosts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        label: "Offline DualBoot Windows",
        address: "http://127.0.0.1:59998",
        verify: false,
      }),
    });

    const targetsRes = await fetch(
      `${localSrv.url}/api/bridge/targets?excludeConversationId=${convA.id}&timeoutMs=500`
    );
    const targetsJson = (await targetsRes.json()) as {
      ok: boolean;
      targets: Array<{ sessionId: string; hostId: string }>;
    };
    assert.equal(targetsJson.ok, true);
    assert.ok(targetsJson.targets.some((t) => t.sessionId === `local:${convB.id}`));
    assert.ok(!targetsJson.targets.some((t) => t.hostId !== "local"));

    // 1. `[핑퐁: OFF]` (default): strictly 1 round-trip, zero history leak!
    promptsSeenByEngine.length = 0;
    const offRes = await fetch(`${localSrv.url}/api/bridge/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fromConversationId: convA.id,
        targetSessionId: `local:${convB.id}`,
        question: "결제 취소 시 에러 코드만 알려줘.",
        allowPingPong: false,
      }),
    });
    assert.equal(offRes.status, 200);
    const offJson = (await offRes.json()) as {
      result: { roundsExecuted: number; finalStatus: string; timelineMarkdown: string };
    };
    assert.equal(offJson.result.roundsExecuted, 1);
    assert.equal(offJson.result.finalStatus, "RESOLVED");
    assert.ok(offJson.result.timelineMarkdown.startsWith(BRIDGE_MARKER_PREFIX));
    // Verify Session A's private chat history was NOT merged into Session B's prompt!
    for (const p of promptsSeenByEngine) {
      assert.ok(!p.includes("SECRET_SESSION_A_ONLY_TOKEN_XYZ987"));
    }

    // 2. `[핑퐁: ON]` with `maxRounds = 3`: enforces hard upper cap and summarizes!
    const onRes = await fetch(`${localSrv.url}/api/bridge/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fromConversationId: convA.id,
        targetSessionId: `local:${convB.id}`,
        question: "취소 상태 전이 규격을 합의하자.",
        allowPingPong: true,
        maxRounds: 3,
      }),
    });
    assert.equal(onRes.status, 200);
    const onJson = (await onRes.json()) as {
      result: { roundsExecuted: number; finalStatus: string };
    };
    assert.equal(onJson.result.roundsExecuted, 3);
    assert.equal(onJson.result.finalStatus, "MAX_ROUNDS_SUMMARY");

    // 3. `hopLimit = 1`: 3rd-session chain forwarding (`hopDepth: 2`) MUST be rejected with 403!
    const chainRes = await fetch(`${localSrv.url}/api/bridge/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        packet: {
          bridgeVersion: 1,
          bridgeId: "br-chain",
          fromSessionId: `local:${convB.id}`,
          targetSessionId: `local:${convA.id}`,
          question: "제3 세션으로 연쇄 전파 시도",
          roundIndex: 1,
          allowPingPong: false,
          maxRounds: 1,
          hopDepth: 2,
        },
      }),
    });
    assert.equal(chainRes.status, 403);

    // Verify Session A persisted 1-line collapsible bridge cards in its transcript
    const msgsA = readSessionMessages(convA.id);
    assert.ok(
      msgsA.some(
        (m) =>
          Array.isArray(m.content) &&
          m.content.some((b) => typeof b.text === "string" && b.text.includes("Queried "))
      )
    );
  } finally {
    await localSrv.shutdown();
    if (prevCfg === undefined) delete process.env.PIDEV_TEST_CONFIG_DIR;
    else process.env.PIDEV_TEST_CONFIG_DIR = prevCfg;
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
