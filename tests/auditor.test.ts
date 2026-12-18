import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgyFallbackAuditor, type IsolatedAgyRunner } from "../electron/auditor/agyFallbackAuditor.ts";
import {
  AUDIT_SECTIONS,
  AUDIT_SYSTEM_PROMPT,
  AuditService,
  buildAuditPayload,
  parseAuditResponse,
  prepareAuditContext,
} from "../electron/auditor/auditService.ts";
import { ClaudeCliRunner, clearClaudeProbeCache } from "../electron/auditor/claudeCliRunner.ts";
import { collectLocalFacts } from "../electron/auditor/localFacts.ts";
import {
  collectGitDiff,
  ensurePidevState,
  isPathInAllowedScope,
  writePidevDoc,
} from "../electron/auditor/pidevStateSync.ts";
import { CheckpointManager } from "../electron/patch/checkpointManager.ts";

function git(cwd: string, args: string[]): void {
  const r = spawnSync("git", ["-c", "user.email=t@t.dev", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
}

function makeRepo(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  git(dir, ["init", "-q"]);
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export function a(x: number) {\n  return x + 1;\n}\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

const TASK_WITH_SCOPE = `# Current Task
## 1. 최종 합의 목표
- a 함수 확장

## 2. 진행할 체크리스트
- [ ] a 수정

## 3. 합의된 실행 흐름
- 입력 x -> a(x) -> 출력

## 4. 수정 허용 파일 범위
- src/a.ts

## 5. 하지 않을 것 (기각된 대안 및 사유)
- 전역 상태 추가: 테스트 격리 붕괴
`;

function fakeClaudeScript(dir: string): string {
  const p = path.join(dir, "fake-claude.mjs");
  fs.writeFileSync(
    p,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("9.9.9 (Claude Code)"); process.exit(0); }
if (args.includes("--help")) {
  console.log("Usage: claude [options]\\n  -p, --print  Print\\n  --output-format <format>\\n  --model <model>\\n  --effort <level>\\n  --tools <tools...>\\n  --allowedTools <tools...>\\n  --permission-mode <mode>\\n  --append-system-prompt <prompt>\\n  --no-session-persistence\\n  --session-id <uuid>\\n  --resume <id>");
  process.exit(0);
}
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  if (process.env.FAKE_CLAUDE_LOG) fs.writeFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, input }));
  if (args.includes("acceptEdits") && process.env.FAKE_CLAUDE_EDIT) {
    fs.writeFileSync(path.join(process.cwd(), process.env.FAKE_CLAUDE_EDIT), "EDITED BY CLAUDE\\n");
  }
  process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: process.env.FAKE_CLAUDE_RESULT || "ok" }) + "\\n");
});
`,
    { mode: 0o755 }
  );
  fs.chmodSync(p, 0o755);
  return p;
}

test("Auditor #1: .pidev/ init registers only .git/info/exclude (never .gitignore) and is excluded from git diff + scope checks", () => {
  const repo = makeRepo("pidev-aud-git-");
  try {
    const gitignoreBefore = fs.readFileSync(path.join(repo, ".gitignore"), "utf8");
    const st = ensurePidevState(repo);
    assert.equal(st.isGitRepo, true);
    assert.equal(fs.readFileSync(path.join(repo, ".gitignore"), "utf8"), gitignoreBefore);
    const exclude = fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8");
    assert.ok(exclude.split(/\r?\n/).includes(".pidev/"));
    ensurePidevState(repo); // idempotent
    assert.equal(fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8").match(/^\.pidev\/$/gm)?.length, 1);

    // Even a force-tracked .pidev file must never leak into the audit diff
    git(repo, ["add", "-f", ".pidev/decisions.md"]);
    git(repo, ["commit", "-q", "-m", "force pidev"]);
    writePidevDoc(repo, "decisions", "# changed decisions");
    writePidevDoc(repo, "task", TASK_WITH_SCOPE);
    fs.writeFileSync(path.join(repo, "src", "a.ts"), "export function a(x: number) {\n  return x + 2;\n}\n");
    fs.writeFileSync(path.join(repo, "src", "b.ts"), "export const b = 1;\n");

    const snap = collectGitDiff(repo);
    assert.deepEqual(snap.changedFiles.map((c) => c.path).sort(), ["src/a.ts", "src/b.ts"]);
    assert.ok(!snap.diffText.includes(".pidev"));
    assert.ok(snap.diffText.includes("+  return x + 2;"));
    assert.ok(snap.diffText.includes("+export const b = 1;"));
    assert.equal(isPathInAllowedScope(".pidev/task.md", ["src/a.ts"]), true);
    assert.equal(isPathInAllowedScope("src/b.ts", ["src/a.ts"]), false);
    assert.equal(isPathInAllowedScope("src/deep/c.ts", ["src/**"]), true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Auditor #2: audit payload contains ONLY decisions.md, task.md, git diff, localFacts (no chat history)", async () => {
  const repo = makeRepo("pidev-aud-payload-");
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-aud-cfg-"));
  const prevCfg = process.env.PIDEV_TEST_CONFIG_DIR;
  process.env.PIDEV_TEST_CONFIG_DIR = cfgDir;
  try {
    const { appendSessionMessage } = await import("../electron/compat/conversationStore.ts");
    appendSessionMessage("impl-conv-1", repo, { role: "user", content: "CHAT_SECRET_TOKEN 이전 잡담" });
    appendSessionMessage("impl-conv-1", repo, { role: "assistant", content: [{ type: "text", text: "CHAT_SECRET_TOKEN 응답" }] });

    ensurePidevState(repo);
    writePidevDoc(repo, "decisions", "# Project Decisions\n- DECISION_MARKER");
    writePidevDoc(repo, "task", TASK_WITH_SCOPE);
    fs.writeFileSync(path.join(repo, "src", "a.ts"), "export function a(x: number) {\n  return x * 3;\n}\n");

    const ctx = await prepareAuditContext(repo);
    assert.deepEqual(Object.keys(ctx).sort(), ["decisionsMd", "gitDiff", "localFacts", "taskMd"]);
    const payload = buildAuditPayload(ctx);
    assert.deepEqual(payload.sections, [...AUDIT_SECTIONS]);

    let captured = "";
    const fakeClaude = {
      isAvailable: () => true,
      run: async (req: { prompt: string; systemPrompt?: string; mode: string }) => {
        captured = req.prompt;
        assert.equal(req.mode, "audit");
        return { ok: true, text: '{"verdict":"ok","planCompliance":"MATCH","findings":[]}', exitCode: 0, args: [], limited: false, durationMs: 1 };
      },
    } as unknown as ClaudeCliRunner;
    const fallback = new AgyFallbackAuditor(
      { runTurn: async () => ({ status: "SUCCESS", rawResponse: "" }), invalidateConversation: () => {} },
      () => "gemini-4-neon-medium"
    );
    const report = await new AuditService({ claudeRunner: fakeClaude, fallback }).runAudit({ workspaceRoot: repo });

    assert.equal(report.engineUsed, "claude");
    assert.ok(!captured.includes("CHAT_SECRET_TOKEN"));
    const idx = AUDIT_SECTIONS.map((s) => captured.indexOf(`] ${s}`));
    assert.ok(idx.every((i) => i >= 0), `all 4 sections present: ${idx}`);
    assert.deepEqual([...idx].sort((a, b) => a - b), idx, "sections in fixed order");
    assert.equal((captured.match(/^## \[\d\]/gm) || []).length, 4, "exactly 4 input sections");
    assert.ok(captured.includes("DECISION_MARKER"));
    assert.ok(captured.includes("+  return x * 3;"));
    assert.ok(fs.existsSync(path.join(repo, ".pidev", "audits", `${report.id}.json`)));
  } finally {
    if (prevCfg === undefined) delete process.env.PIDEV_TEST_CONFIG_DIR;
    else process.env.PIDEV_TEST_CONFIG_DIR = prevCfg;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test("Auditor #3: ClaudeCliRunner blocks tools in Audit mode; Edit mode checkpoints first and rollback restores bytes exactly", async () => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pidev-aud-runner-")));
  const cpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-aud-cp-"));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-aud-bin-"));
  const logFile = path.join(binDir, "log.json");
  try {
    clearClaudeProbeCache();
    const bin = fakeClaudeScript(binDir);
    process.env.FAKE_CLAUDE_LOG = logFile;
    const runner = new ClaudeCliRunner({ binPath: bin });
    const probe = runner.probe(true);
    assert.equal(probe.installed, true);
    assert.equal(probe.version, "9.9.9 (Claude Code)");
    assert.ok(probe.supportedFlags.includes("--tools"));

    const auditRes = await runner.run({ mode: "audit", cwd: ws, prompt: "AUDIT_PROMPT", systemPrompt: "SYS", model: "sonnet", effort: "medium" });
    assert.equal(auditRes.ok, true);
    const auditLog = JSON.parse(fs.readFileSync(logFile, "utf8")) as { args: string[]; input: string };
    const toolsIdx = auditLog.args.indexOf("--tools");
    assert.ok(toolsIdx >= 0 && auditLog.args[toolsIdx + 1] === "", "--tools \"\" disables all tools");
    assert.ok(!auditLog.args.includes("acceptEdits"));
    assert.ok(auditLog.args.includes("-p"));
    assert.ok(auditLog.args.includes("--no-session-persistence"));
    assert.equal(auditLog.input, "AUDIT_PROMPT");

    const target = path.join(ws, "target.ts");
    const original = Buffer.from("const v = 1;\r\nexport default v;\r\n", "utf8");
    fs.writeFileSync(target, original);
    process.env.FAKE_CLAUDE_EDIT = "target.ts";
    const manager = new CheckpointManager(cpRoot, 30);
    const editRes = await runner.run({
      mode: "edit",
      cwd: ws,
      prompt: "fix it",
      checkpoint: { manager, workspaceRoot: ws, targetRelPaths: ["target.ts"] },
    });
    assert.equal(editRes.ok, true);
    assert.ok(editRes.checkpointId);
    const editLog = JSON.parse(fs.readFileSync(logFile, "utf8")) as { args: string[] };
    assert.ok(editLog.args.includes("acceptEdits"));
    assert.ok(manager.hasCheckpoint(ws, editRes.checkpointId!));
    assert.equal(fs.readFileSync(target, "utf8"), "EDITED BY CLAUDE\n");

    manager.rollback(ws, editRes.checkpointId!);
    assert.ok(fs.readFileSync(target).equals(original), "byte-exact restore incl. CRLF");

    const noCp = await runner.run({ mode: "edit", cwd: ws, prompt: "x" });
    assert.equal(noCp.ok, false);
    assert.match(noCp.error || "", /체크포인트/);
  } finally {
    delete process.env.FAKE_CLAUDE_LOG;
    delete process.env.FAKE_CLAUDE_EDIT;
    clearClaudeProbeCache();
    for (const d of [ws, cpRoot, binDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("Auditor #4: missing claude CLI falls back silently to an isolated agy stream (separate from the implementation session)", async () => {
  const repo = makeRepo("pidev-aud-fallback-");
  try {
    clearClaudeProbeCache();
    ensurePidevState(repo);
    writePidevDoc(repo, "task", TASK_WITH_SCOPE);
    fs.writeFileSync(path.join(repo, "src", "a.ts"), "export function a(x: number) {\n  return x - 1;\n}\n");

    const calls: Array<{ conversationId: string; gear: string; prompt: string }> = [];
    const invalidated: string[] = [];
    const agy: IsolatedAgyRunner = {
      runTurn: async (p) => {
        calls.push({ conversationId: p.conversationId, gear: p.gear, prompt: p.prompt });
        return {
          status: "SUCCESS",
          rawResponse: '```json\n{"verdict":"폴백 감사","planCompliance":"PARTIAL","findings":[{"severity":"WARN","title":"감소 연산","file":"src/a.ts","line":2}]}\n```',
        };
      },
      invalidateConversation: (id) => invalidated.push(id),
    };
    const runner = new ClaudeCliRunner({ binPath: "" });
    assert.equal(runner.isAvailable(), false);
    const service = new AuditService({
      claudeRunner: runner,
      fallback: new AgyFallbackAuditor(agy, (fam, eff) => `${fam}-${eff}`),
    });
    const report = await service.runAudit({ workspaceRoot: repo, engine: "auto" });

    assert.equal(report.engineUsed, "gemini-fallback");
    assert.match(report.fallbackReason || "", /미설치/);
    assert.equal(calls.length, 1);
    assert.notEqual(calls[0].conversationId, "impl-conv-1");
    assert.match(calls[0].conversationId, /^audit-isolated-[0-9a-f-]{36}$/);
    assert.equal(calls[0].gear, "eco");
    assert.ok(calls[0].prompt.startsWith(AUDIT_SYSTEM_PROMPT));
    assert.deepEqual(invalidated, [calls[0].conversationId], "isolated process is torn down after the audit");
    assert.equal(report.parsed.planCompliance, "PARTIAL");
    assert.equal(report.parsed.findings[0].file, "src/a.ts");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Auditor #5: localFacts detects scope escape, empty catch, @ts-ignore, .skip and newly added TODO only", async () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,4 +1,9 @@",
    " export function a(x: number) {",
    "-  // TODO old note (removed, must not count)",
    "+  try {",
    "+    run(x as any);",
    "+  } catch (e) {}",
    "+  // @ts-ignore",
    "+  const y: any = x;",
    "   return x;",
    " }",
    "diff --git a/src/a.test.ts b/src/a.test.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/a.test.ts",
    "@@ -0,0 +1,3 @@",
    "+it.skip('flaky', () => {});",
    "+// TODO: re-enable",
    "+try { go(); } catch {",
    "diff --git a/tools/run.py b/tools/run.py",
    "--- a/tools/run.py",
    "+++ b/tools/run.py",
    "@@ -1,2 +1,4 @@",
    " def main():",
    "+    try:",
    "+        x()",
    "+    except Exception:",
    "+        pass",
    "",
  ].join("\n");
  const facts = await collectLocalFacts({
    workspaceRoot: os.tmpdir(),
    diffText: diff,
    changedFiles: [
      { path: "src/a.ts", status: "modified" },
      { path: "src/a.test.ts", status: "added" },
      { path: "tools/run.py", status: "modified" },
      { path: ".pidev/task.md", status: "modified" },
    ],
    taskMd: TASK_WITH_SCOPE,
  });
  const t = facts.tricks;
  assert.deepEqual(facts.allowedScope, ["src/a.ts"]);
  assert.deepEqual(t.scopeViolations.map((v) => v.file).sort(), ["src/a.test.ts", "tools/run.py"]);
  assert.equal(t.emptyCatches.length, 2, "TS catch(e){} + python except: pass");
  assert.equal(t.emptyCatches[0].file, "src/a.ts");
  assert.equal(t.emptyCatches[0].line, 4);
  assert.equal(t.typeSuppressions.length, 1);
  assert.equal(t.typeSuppressions[0].line, 5);
  assert.equal(t.anyUsages.length, 2);
  assert.equal(t.testSkips.length, 1);
  assert.equal(t.newTodos.length, 1);
  assert.equal(t.newTodos[0].file, "src/a.test.ts");
});

test("Auditor #6: audit response parser handles strict JSON, fenced JSON with prose, and free-form markdown without crashing", () => {
  const strict = parseAuditResponse(
    JSON.stringify({
      verdict: "흐름 일부 이탈",
      planCompliance: "deviated",
      executionFlow: ["입력 검증", { step: "캐시 우회", deviation: true, note: "합의에 없음" }],
      findings: [
        { severity: "nit", title: "명명", location: "src/a.ts:9" },
        { severity: "critical", title: "예외 삼킴", file: "src/a.ts", line: "4", condition: "run 실패 시", fix: "에러 전파" },
      ],
    })
  );
  assert.equal(strict.parsedAsJson, true);
  assert.equal(strict.planCompliance, "DEVIATED");
  assert.equal(strict.findings[0].severity, "CRITICAL");
  assert.equal(strict.findings[0].line, 4);
  assert.equal(strict.findings[1].file, "src/a.ts");
  assert.equal(strict.findings[1].line, 9);
  assert.equal(strict.executionFlow[1].deviation, true);

  const fenced = parseAuditResponse('감사 결과입니다.\n```json\n{"verdict":"좋음","planCompliance":"MATCH","findings":[]}\n```\n끝.');
  assert.equal(fenced.parsedAsJson, true);
  assert.equal(fenced.verdict, "좋음");

  const md = parseAuditResponse("## 총평: 범위 이탈이 있습니다\n- **CRITICAL** `src/b.ts:12` 허용 범위 밖 수정\n- WARN: src/a.ts:3 빈 catch\n");
  assert.equal(md.parsedAsJson, false);
  assert.match(md.verdict, /범위 이탈/);
  assert.equal(md.findings.length, 2);
  assert.equal(md.findings[0].file, "src/b.ts");
  assert.equal(md.findings[0].line, 12);
  assert.ok(md.rawMarkdown.includes("CRITICAL"));

  const broken = parseAuditResponse('```json\n{"verdict": "잘림", "findings": [ {"severity": "WARN"\n');
  assert.equal(broken.parsedAsJson, false);
  assert.equal(typeof broken.verdict, "string");
  assert.doesNotThrow(() => parseAuditResponse(""));
});

test("Auditor #7: selected target files include numbered code + 1-hop connected files (imports & callers) and fileRoles parse cleanly", async () => {
  const repo = makeRepo("pidev-aud-sel-");
  try {
    fs.writeFileSync(path.join(repo, "src", "dep.ts"), "export function helper(n: number): number {\n  return n * 10;\n}\n");
    fs.writeFileSync(
      path.join(repo, "src", "a.ts"),
      'import { helper } from "./dep.ts";\nexport function a(x: number): number {\n  return helper(x) + 1;\n}\n'
    );
    fs.writeFileSync(
      path.join(repo, "src", "caller.ts"),
      'import { a } from "./a.ts";\nexport function runAll(): number {\n  return a(5);\n}\n'
    );
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "wire graph"]);

    const ctx = await prepareAuditContext(repo, {
      selectedFiles: ["src/a.ts"],
      focusNote: "helper 반환값 오버플로 여부 확인",
    });
    assert.equal(ctx.selectedFiles?.length, 1);
    assert.equal(ctx.selectedFiles?.[0].relPath, "src/a.ts");
    assert.ok(ctx.selectedFiles?.[0].numberedContent.includes("L2: export function a(x: number): number {"));
    const connPaths = (ctx.connectedFiles || []).map((c) => c.relPath).sort();
    assert.deepEqual(connPaths, ["src/caller.ts", "src/dep.ts"]);

    const payload = buildAuditPayload(ctx);
    assert.ok(payload.prompt.includes("#### FILE: src/a.ts"));
    assert.ok(payload.prompt.includes("#### CONNECTED: src/dep.ts"));
    assert.ok(payload.prompt.includes("#### CONNECTED: src/caller.ts"));
    assert.ok(payload.prompt.includes("helper 반환값 오버플로 여부 확인"));

    const parsed = parseAuditResponse(
      JSON.stringify({
        verdict: "연결성 정상",
        planCompliance: "MATCH",
        fileRoles: [{ file: "src/a.ts", role: "dep.helper 결과를 보정해 caller에 제공하는 변환 모듈" }],
        findings: [],
      })
    );
    assert.equal(parsed.fileRoles?.length, 1);
    assert.equal(parsed.fileRoles?.[0].file, "src/a.ts");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
