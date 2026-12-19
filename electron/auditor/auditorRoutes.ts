import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import type {
  AuditFinding,
  AuditReport,
  ClaudeModelChoice,
  ClaudeModeChoice,
  PidevStateSnapshot,
  ThinkingChoice,
} from "../../src/types/auditorBridge.ts";
import type { DoctorCheckItem, WorkspaceSettings } from "../../src/types/pidevBridge.ts";
import type { CheckpointManager } from "../patch/checkpointManager.ts";
import { AgyFallbackAuditor, type IsolatedAgyRunner } from "./agyFallbackAuditor.ts";
import {
  AuditService,
  DISTILL_SYSTEM_PROMPT,
  buildAutoFixEditPrompt,
  buildAutoFixSummaryPrompt,
  buildClaudeEditPrompt,
  buildDistillPrompt,
  buildGeminiFixPrompt,
  loadAuditReport,
  parseDistillOutput,
  resolveClaudeAuto,
  rollbackTask,
  summarizeAuditForTimeline,
  verifyReportToSummary,
} from "./auditService.ts";
import {
  ClaudeCliRunner,
  clearClaudeProbeCache,
  getClaudeAuthStatus,
  getClaudeSessionUsage,
  probeClaudeCli,
  runClaudeAuthLogout,
  startClaudeAuthLogin,
} from "./claudeCliRunner.ts";
import { getPaths } from "../shared/paths.ts";
import { parseSerenaSymbolNames } from "./localFacts.ts";
import {
  collectGitDiff,
  ensurePidevState,
  isTaskBlueprintEmpty,
  parseAllowedScope,
  readPidevDocs,
  readRuntimeState,
  writePidevDoc,
  writeRuntimeState,
} from "./pidevStateSync.ts";

export const SPEAKER_MARKER_RE = /^<!--pidev:speaker=([\w-]+)(?:;audit=([\w.-]+))?-->\s*\n?/;

const CLAUDE_TABS_FILE = path.join(os.homedir(), ".pidev", "claude-tabs.json");

function readClaudeTabsStore(): Record<string, unknown> {
  try {
    if (!fs.existsSync(CLAUDE_TABS_FILE)) return {};
    const raw = JSON.parse(fs.readFileSync(CLAUDE_TABS_FILE, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function writeClaudeTabsStore(store: Record<string, unknown>): void {
  const dir = path.dirname(CLAUDE_TABS_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${CLAUDE_TABS_FILE}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(store), "utf8");
  fs.renameSync(tmp, CLAUDE_TABS_FILE);
}

export function buildSpeakerMarker(speaker: "gemini" | "claude" | "auditor", auditId?: string): string {
  return `<!--pidev:speaker=${speaker}${auditId ? `;audit=${auditId}` : ""}-->\n`;
}

export interface AuditorHostContext {
  broadcast: (type: string, data: unknown) => void;
  resolveWorkspaceRoot: (conversationId: string | null) => string | null;
  getConversationCwd: (conversationId: string | null) => string | null;
  appendTimelineMessage: (conversationId: string, role: "user" | "assistant", text: string) => void;
  readConversationTurns: (conversationId: string) => Array<{ role: string; text: string }>;
  agyRunner: IsolatedAgyRunner;
  resolveAgySlug: (family: string, effort: "low" | "medium" | "high") => string;
  checkpointManager: CheckpointManager;
  getSettings: (workspaceRoot: string | null) => WorkspaceSettings;
  runVerify?: (workspaceRoot: string, relPaths: string[]) => Promise<import("../../src/types/pidevBridge.ts").VerifyReport>;
  serenaSymbolsOverview?: (workspaceRoot: string, relPath: string) => Promise<string | null>;
  claudeBinPath?: string | null;
  onAuditorStateChanged?: (workspaceRoot: string, isAuditCompletion?: boolean) => void;
  readJsonBody: (req: http.IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: http.ServerResponse, status: number, obj: unknown) => void;
}

export const CLAUDE_CHAT_SYSTEM_PROMPT = `You are Claude acting as the INDEPENDENT AUDITOR of this repository (the implementation is done by a separate Gemini session).
Answer the user's direct question precisely, grounded only in the provided context blocks. When asked to modify code (Edit mode), make the smallest correct change and report changed files in 3 Korean lines or fewer.
Never invent files you were not shown. Reply in Korean.`;

export function buildClaudeDoctorCheck(binPath?: string | null): DoctorCheckItem {
  const probe = probeClaudeCli(binPath, false);
  if (!probe.installed) {
    return {
      id: "claude-cli",
      name: "Claude Code CLI (독립 감사관)",
      ok: false,
      warn: true,
      detail: "미설치 — Gemini 분리 스트림 감사 폴백 활성 (구현 세션과 분리된 별도 agy 프로세스)",
      fixHint: "npm i -g @anthropic-ai/claude-code 후 claude 로그인",
    };
  }
  const key = ["--output-format", "--tools", "--model", "--effort", "--permission-mode", "--append-system-prompt", "--session-id", "--resume"]
    .filter((f) => probe.supportedFlags.includes(f))
    .join(" ");
  return {
    id: "claude-cli",
    name: "Claude Code CLI (독립 감사관)",
    ok: true,
    detail: `${probe.version || "version ?"} (${probe.binPath}) · 지원 플래그: ${key || "-p 기본"}`,
  };
}

interface JobResult {
  ok: boolean;
  [key: string]: unknown;
}

export function createAuditorRouter(ctx: AuditorHostContext) {
  const claudeRunner = new ClaudeCliRunner({ binPath: ctx.claudeBinPath });
  const fallback = new AgyFallbackAuditor(ctx.agyRunner, ctx.resolveAgySlug);
  const auditService = new AuditService({
    claudeRunner,
    fallback,
    prepare: {
      verify: ctx.runVerify
        ? async (root, rels) => verifyReportToSummary(await ctx.runVerify!(root, rels))
        : undefined,
      serenaSymbols: ctx.serenaSymbolsOverview
        ? async (root, rel) => parseSerenaSymbolNames(await ctx.serenaSymbolsOverview!(root, rel))
        : undefined,
    },
  });
  const runningAudits = new Set<string>();

  const requireRoot = (conversationId: string | null): string => {
    const root = ctx.resolveWorkspaceRoot(conversationId);
    if (!root || !fs.existsSync(root)) {
      throw new Error("이 대화는 프로젝트 폴더에 연결되어 있지 않습니다. 좌측 탐색기에서 폴더를 선택한 뒤 다시 시도하세요.");
    }
    return fs.realpathSync(root);
  };

  const startJob = (
    kind: string,
    conversationId: string | null,
    fn: () => Promise<JobResult>
  ): string => {
    const jobId = `job-${kind}-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
    ctx.broadcast("auditor", { type: "job_started", jobId, kind, conversationId });
    void fn()
      .then((result) => ctx.broadcast("auditor", { type: "job_done", jobId, kind, conversationId, result }))
      .catch((e: unknown) =>
        ctx.broadcast("auditor", {
          type: "job_done",
          jobId,
          kind,
          conversationId,
          result: { ok: false, error: e instanceof Error ? e.message : String(e) },
        })
      );
    return jobId;
  };

  const getSnapshot = (root: string): PidevStateSnapshot => {
    const paths = ensurePidevState(root);
    const docs = readPidevDocs(root);
    const st = readRuntimeState(root);
    return {
      workspaceRoot: root,
      isGitRepo: paths.isGitRepo,
      decisions: docs.decisions,
      task: docs.task,
      latestAudit: loadAuditReport(root),
      lastEditCheckpointId: st.lastEditCheckpointId,
    };
  };

  const pickFindings = (root: string, auditId: string | null, ids: unknown): AuditFinding[] => {
    const report = loadAuditReport(root, auditId);
    if (!report) throw new Error("감사 리포트가 없습니다. 먼저 [클로드 감사]를 실행하세요.");
    const wanted = Array.isArray(ids) ? new Set(ids.map(String)) : null;
    const picked = report.parsed.findings.filter((f) => !wanted || wanted.has(f.id));
    if (picked.length === 0) throw new Error("선택된 지적 항목이 없습니다.");
    return picked;
  };

  async function runAuditJob(
    conversationId: string,
    opts: {
      engine?: "auto" | "claude" | "gemini";
      model?: ClaudeModelChoice;
      thinking?: ThinkingChoice;
      selectedFiles?: string[];
      focusNote?: string;
    }
  ): Promise<JobResult> {
    const root = requireRoot(conversationId);
    if (runningAudits.has(root)) throw new Error("이미 이 워크스페이스에서 감사가 실행 중입니다.");
    runningAudits.add(root);
    try {
      // Auto-sync agreed design from Gemini conversation when `task.md` is still the empty template
      const currentDocs = readPidevDocs(root);
      const turns = ctx.readConversationTurns(conversationId);
      if (isTaskBlueprintEmpty(currentDocs.task) && turns.length > 0) {
        ctx.broadcast("auditor", {
          type: "audit_progress",
          conversationId,
          stage: "distill",
          detail: "1/2 제미나이 대화에서 설계 구조(도면) 자동 추출 중...",
        });
        try {
          await runDistill(conversationId);
        } catch {
          // Non-fatal: proceed to audit even if blueprint auto-extraction fails
        }
      }

      ctx.broadcast("auditor", {
        type: "audit_progress",
        conversationId,
        stage: "audit",
        detail:
          opts.selectedFiles && opts.selectedFiles.length > 0
            ? `2/2 선택 파일 ${opts.selectedFiles.length}개 + 1-hop 연결 파일 정밀 감수 중...`
            : "2/2 설계 도면과 작성 코드(git diff) 대조 감수 중...",
      });

      const report = await auditService.runAudit({ workspaceRoot: root, ...opts });
      const speaker = report.engineUsed === "claude" ? "claude" : "auditor";
      const summaryMarkdown = summarizeAuditForTimeline(report);
      ctx.appendTimelineMessage(conversationId, "assistant", buildSpeakerMarker(speaker, report.id) + summaryMarkdown);
      ctx.onAuditorStateChanged?.(root, true);
      ctx.broadcast("auditor", { type: "audit_done", conversationId, report, summaryMarkdown, speaker });
      return { ok: true, report, summaryMarkdown, speaker };
    } finally {
      runningAudits.delete(root);
    }
  }

  async function runAutoFixLoop(
    conversationId: string,
    opts: {
      engine?: "auto" | "claude" | "gemini";
      model?: ClaudeModelChoice;
      thinking?: ThinkingChoice;
      selectedFiles?: string[];
      focusNote?: string;
    }
  ): Promise<JobResult> {
    const root = requireRoot(conversationId);
    if (runningAudits.has(root)) throw new Error("이미 이 워크스페이스에서 분석이 실행 중입니다.");
    runningAudits.add(root);
    try {
      // Auto-sync design blueprint from Gemini conversation if empty
      const currentDocs = readPidevDocs(root);
      const turns = ctx.readConversationTurns(conversationId);
      if (isTaskBlueprintEmpty(currentDocs.task) && turns.length > 0) {
        ctx.broadcast("auditor", {
          type: "audit_progress",
          conversationId,
          stage: "distill",
          detail: "Auto Fix · 제미나이 설계 기준 자동 추출 중...",
        });
        try {
          await runDistill(conversationId);
        } catch {
          // non-fatal
        }
      }

      // Pre-flight checkpoint backup so the entire Auto Fix run can be rolled back in 1 click
      const backupTargets = collectEditTargets(root, opts.selectedFiles || []);
      let checkpointId: string | null = null;
      let checkpointFiles: string[] = [];
      if (backupTargets.length > 0) {
        checkpointId = `autofix-${Date.now()}`;
        ctx.checkpointManager.createCheckpoint(root, checkpointId, backupTargets);
        writeRuntimeState(root, { lastEditCheckpointId: checkpointId });
        checkpointFiles = backupTargets;
      }

      const MAX_ROUNDS = 2;
      const rounds: Array<{ round: number; findings: AuditFinding[]; fixReply: string; fixOk: boolean }> = [];
      let finalReport: AuditReport | null = null;
      let totalFixed = 0;

      for (let round = 1; round <= MAX_ROUNDS; round++) {
        ctx.broadcast("auditor", {
          type: "audit_progress",
          conversationId,
          stage: "audit",
          detail:
            opts.engine === "gemini"
              ? "Auto Fix · Gemini가 설계 범위 내 실제 결함 검토 중..."
              : "Auto Fix · Claude가 설계 범위 내 실제 결함 검토 중...",
        });
        const report = await auditService.runAudit({
          workspaceRoot: root,
          ...opts,
          strictScopeForAutoFix: true,
        });
        finalReport = report;

        const actionable = report.parsed.findings.filter(
          (f) => f.severity === "CRITICAL" || f.severity === "WARN"
        );
        if (actionable.length === 0) {
          rounds.push({ round, findings: [], fixReply: "", fixOk: true });
          break;
        }

        ctx.broadcast("auditor", {
          type: "audit_progress",
          conversationId,
          stage: "fix",
          detail: `Auto Fix · Gemini가 지적 ${actionable.length}건 최소 범위 수정 중...`,
        });
        const docs = readPidevDocs(root);
        const fixPrompt = buildAutoFixEditPrompt(actionable, docs.task);
        const fixRes = await fallback.run({
          systemPrompt:
            "You are Gemini performing a strictly scoped bug-fix pass. Keep the existing architecture intact and fix ONLY the listed Claude findings.",
          prompt: fixPrompt,
          workspaceCwd: root,
          family: "gemini-4-neon",
          effort: "medium",
          gear: "agent",
          purpose: "autofix",
        });
        if (fixRes.ok) totalFixed += actionable.length;
        rounds.push({
          round,
          findings: actionable,
          fixReply: fixRes.ok ? fixRes.text.trim() : `수정 오류: ${fixRes.error || "알 수 없는 오류"}`,
          fixOk: fixRes.ok,
        });
      }

      if (!finalReport) throw new Error("Auto Fix 분석 결과를 생성하지 못했습니다.");

      // Final concise plain-Korean summary from Gemini (no code dumps)
      ctx.broadcast("auditor", {
        type: "audit_progress",
        conversationId,
        stage: "summary",
        detail: "Auto Fix 완료 · Gemini가 검토 및 수정 내역을 요약 정리 중...",
      });
      const sumRes = await fallback.run({
        systemPrompt: "지정된 마크다운 형식대로 중복 없이 간결하게 요약하라. 코드 블록과 중복 라벨을 절대 쓰지 마라.",
        prompt: buildAutoFixSummaryPrompt({ rounds, finalReport }),
        workspaceCwd: root,
        family: "gemini-4-neon",
        effort: "low",
        gear: "eco",
        purpose: "summary",
      });
      const summaryText =
        sumRes.ok && sumRes.text.trim()
          ? sumRes.text.trim()
          : totalFixed > 0
            ? `**수정 완료 (${totalFixed}건)**\n- Claude 지적 항목을 설계 범위 내에서 최소 수정했습니다.\n\n**상태:** 수정 완료`
            : `**검토 결과:** 설계 범위 내 실제 결함 없음\n**상태:** 변경 없음`;

      const detailParts: string[] = [`### Auto Fix 상세 분석`, ""];
      const fp = finalReport.parsed;
      const compMap: Record<string, string> = {
        MATCH: "설계 일치",
        PARTIAL: "부분 일치",
        DEVIATED: "설계 이탈",
        UNKNOWN: "정적 점검",
      };
      if (fp.verdict) {
        detailParts.push(`**총평 (${compMap[fp.planCompliance] || "점검"}):** ${fp.verdict}`);
      }
      if (fp.complianceNote) {
        detailParts.push("", fp.complianceNote);
      }

      const roles = fp.fileRoles || [];
      const conn = finalReport.inputs.connectedFiles || [];
      if (roles.length > 0 || conn.length > 0) {
        detailParts.push("", "#### 검토 대상 & 연결성");
        for (const r of roles) {
          detailParts.push(`- \`${r.file}\` — ${r.role}`);
        }
        if (conn.length > 0) {
          detailParts.push(`- **교차 검증한 1-hop 연결 파일 (${conn.length}개):** ${conn.map((c) => `\`${c}\``).join(", ")}`);
        }
      }

      if (fp.executionFlow.length > 0) {
        detailParts.push("", "#### 코드 기준 실행 흐름");
        fp.executionFlow.forEach((step, idx) => {
          detailParts.push(`${idx + 1}. ${step.step}${step.note ? ` *(${step.note})*` : ""}`);
        });
      }

      const activeRounds = rounds.filter((r) => r.findings.length > 0);
      if (activeRounds.length > 0) {
        detailParts.push("", "---", "");
        for (const r of activeRounds) {
          detailParts.push(`#### 수정 내역 — Round ${r.round} (${r.findings.length}건)`);
          for (const f of r.findings) {
            const ptr = f.file ? `\`${f.file}${f.line ? `:${f.line}` : ""}\`` : "";
            detailParts.push(
              `- **[${f.severity}] ${f.title}** ${ptr}\n  - 원인: ${f.condition || "-"}\n  - 방향: ${f.fix || "-"}`
            );
          }
          detailParts.push("", `**Gemini 적용 내용:**`, r.fixReply || "(응답 없음)", "");
        }
      } else {
        detailParts.push("", "#### 수정 내역", "- 설계 범위 내 실제 결함이 발견되지 않아 코드를 변경하지 않았습니다.");
      }

      const detailMarkdown = detailParts.join("\n");

      ctx.appendTimelineMessage(
        conversationId,
        "assistant",
        buildSpeakerMarker("gemini", finalReport.id) + `### Auto Fix\n\n${summaryText}`
      );
      ctx.broadcast("auditor", {
        type: "autofix_done",
        conversationId,
        report: finalReport,
        summaryText,
        detailMarkdown,
        rounds: rounds.length,
        totalFixed,
        checkpointId,
        checkpointFiles,
      });
      return {
        ok: true,
        report: finalReport,
        summaryText,
        detailMarkdown,
        rounds: rounds.length,
        totalFixed,
        checkpointId,
        checkpointFiles,
      };
    } finally {
      runningAudits.delete(root);
    }
  }

  function collectEditTargets(root: string, extra: Array<string | null | undefined>): string[] {
    const targets = new Set<string>();
    for (const c of collectGitDiff(root).changedFiles) targets.add(c.path);
    for (const pat of parseAllowedScope(readPidevDocs(root).task)) {
      if (!/[*?]/.test(pat)) {
        const full = path.join(root, pat);
        if (fs.existsSync(full) && fs.statSync(full).isFile()) targets.add(pat);
      }
    }
    for (const e of extra) {
      if (!e) continue;
      const rel = path.isAbsolute(e) ? path.relative(root, e) : e;
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) targets.add(rel.replace(/\\/g, "/"));
    }
    return Array.from(targets);
  }

  async function runClaudeTurn(body: Record<string, unknown>): Promise<JobResult> {
    const conversationId = (body.conversationId as string) || null;
    const message = String(body.message || "").trim();
    if (!message) throw new Error("메시지를 입력하세요.");
    const root = ctx.resolveWorkspaceRoot(conversationId);
    const realRoot = root && fs.existsSync(root) ? fs.realpathSync(root) : null;
    const cwd = realRoot || ctx.getConversationCwd(conversationId) || os.homedir();
    const target = body.target === "timeline" ? "timeline" : "panel";
    const contexts = (body.contexts as Record<string, boolean>) || {};
    const useDecisions = contexts.decisions !== false;
    const useTask = contexts.task !== false;

    const blocks: string[] = [];
    let diffFileCount = 0;
    if (realRoot) {
      const docs = readPidevDocs(realRoot);
      if (useDecisions) blocks.push(`## .pidev/decisions.md\n${docs.decisions.trim()}`);
      if (useTask) blocks.push(`## .pidev/task.md\n${docs.task.trim()}`);
      if (contexts.audit) {
        const rep = loadAuditReport(realRoot);
        if (rep) {
          const focus = typeof body.findingId === "string" ? body.findingId : null;
          const list = rep.parsed.findings
            .map((f) => `${focus === f.id ? ">>> " : ""}[${f.severity}] ${f.title} (${f.file || "?"}:${f.line ?? "?"}) — 조건: ${f.condition} / 수정: ${f.fix}`)
            .join("\n");
          blocks.push(`## 최근 감사 요약\n총평: ${rep.parsed.verdict}\n도면 준수: ${rep.parsed.planCompliance}\n${list}`);
        }
      }
      if (contexts.diff) {
        const d = collectGitDiff(realRoot, 60_000);
        diffFileCount = d.changedFiles.length;
        blocks.push(`## 현재 git diff (.pidev 제외)\n<<<DIFF\n${d.diffText || "(변경 없음)"}\nDIFF>>>`);
      }
    }
    const openFilePath = typeof body.openFilePath === "string" ? body.openFilePath : "";
    if (contexts.openFile && openFilePath && fs.existsSync(openFilePath) && fs.statSync(openFilePath).isFile()) {
      const content = fs.readFileSync(openFilePath, "utf8").slice(0, 40_000);
      blocks.push(`## 열린 파일: ${realRoot ? path.relative(realRoot, openFilePath) : openFilePath}\n<<<FILE\n${content}\nFILE>>>`);
    }
    const prompt = [...blocks, `## 사용자 질문/지시\n${message}`].join("\n\n");

    const auto = resolveClaudeAuto({
      message,
      model: (body.model as ClaudeModelChoice) || "auto",
      mode: (body.mode as ClaudeModeChoice) || "auto",
      thinking: (body.thinking as ThinkingChoice) || "auto",
      diffFileCount,
    });

    const notes: string[] = [];
    let text = "";
    let engine: "claude" | "gemini-fallback" = "claude";
    let modelUsed: string = auto.model;
    let checkpointId: string | undefined;
    const sessionId = typeof body.sessionId === "string" && /^[0-9a-f-]{36}$/i.test(body.sessionId) ? body.sessionId : null;
    const requestedEngine: "auto" | "claude" | "gemini" =
      body.engine === "gemini" ? "gemini" : body.engine === "claude" ? "claude" : "auto";
    const wantClaude = requestedEngine !== "gemini";

    if (wantClaude && auto.mode === "edit" && !realRoot) {
      throw new Error("Edit 모드는 프로젝트 폴더가 연결된 대화에서만 실행할 수 있습니다.");
    }

    if (wantClaude && claudeRunner.isAvailable()) {
      const targets = auto.mode === "edit" && realRoot ? collectEditTargets(realRoot, [openFilePath]) : [];
      const res = await claudeRunner.run({
        mode: auto.mode,
        cwd,
        prompt,
        systemPrompt: CLAUDE_CHAT_SYSTEM_PROMPT,
        model: auto.model,
        effort: auto.effort,
        sessionId,
        resumeSession: Boolean(body.resume),
        checkpoint:
          auto.mode === "edit" && realRoot
            ? { manager: ctx.checkpointManager, workspaceRoot: realRoot, targetRelPaths: targets }
            : undefined,
      });
      checkpointId = res.checkpointId;
      if (checkpointId && realRoot) {
        writeRuntimeState(realRoot, { lastEditCheckpointId: checkpointId });
        const post = collectGitDiff(realRoot).changedFiles.map((c) => c.path);
        const outside = post.filter((p) => !targets.includes(p));
        if (outside.length > 0) notes.push(`⚠ 스냅샷 밖 파일 변경 감지: ${outside.join(", ")} (롤백 대상 아님)`);
      }
      if (res.ok) {
        text = res.text;
      } else if (auto.mode === "edit") {
        throw new Error(res.error || "Claude Edit 실행 실패");
      } else {
        notes.push(res.limited ? "Claude 사용 한도 도달 → Gemini 분리 스트림 응답" : `Claude 호출 실패 → Gemini 분리 스트림 응답 (${(res.error || "").slice(0, 120)})`);
      }
    } else if (wantClaude) {
      if (auto.mode === "edit") throw new Error("claude CLI가 설치되어 있지 않아 Claude 직접 수정을 실행할 수 없습니다.");
      notes.push("claude CLI 미설치 → Gemini 분리 스트림 응답");
    }

    if (!text) {
      engine = "gemini-fallback";
      const fb = await fallback.run({
        systemPrompt: CLAUDE_CHAT_SYSTEM_PROMPT,
        prompt,
        workspaceCwd: cwd,
        family: auto.model === "opus" ? "gemini-4-carbon" : "gemini-4-neon",
        effort: auto.effort || "medium",
        purpose: "chat",
      });
      if (!fb.ok) throw new Error(fb.error || "응답 생성 실패");
      text = fb.text;
      modelUsed = fb.modelSlug;
    }

    const finalText = [text.trim(), ...notes.map((n) => `> ${n}`)].join("\n\n");
    if (target === "timeline" && conversationId) {
      ctx.appendTimelineMessage(conversationId, "user", message.startsWith("@claude") ? message : `@claude ${message}`);
      ctx.appendTimelineMessage(conversationId, "assistant", buildSpeakerMarker(engine === "claude" ? "claude" : "auditor") + finalText);
    }
    let checkpointFiles: string[] = [];
    if (checkpointId && realRoot && ctx.checkpointManager.hasCheckpoint(realRoot, checkpointId)) {
      try {
        checkpointFiles = ctx.checkpointManager
          .readManifest(realRoot, checkpointId)
          .entries.map((e) => e.relPath);
      } catch {
        checkpointFiles = [];
      }
    }
    return {
      ok: true,
      text: finalText,
      engine,
      model: modelUsed,
      mode: engine === "claude" ? auto.mode : "audit",
      effort: auto.effort,
      checkpointId: checkpointId || null,
      checkpointFiles,
      sessionUsed: engine === "claude" ? sessionId : null,
    };
  }

  async function runDistill(conversationId: string, extraText = ""): Promise<JobResult> {
    const root = requireRoot(conversationId);
    const docs = readPidevDocs(root);
    const turns = ctx.readConversationTurns(conversationId);
    if (extraText.trim()) turns.push({ role: "assistant", text: `[Claude 1:1 논의 결론]\n${extraText.trim()}` });
    if (turns.length === 0) throw new Error("도면에 반영할 대화 내용이 없습니다.");
    const res = await fallback.run({
      systemPrompt: DISTILL_SYSTEM_PROMPT,
      prompt: buildDistillPrompt({ decisionsMd: docs.decisions, taskMd: docs.task, conversation: turns }),
      workspaceCwd: root,
      effort: "medium",
      purpose: "distill",
    });
    if (!res.ok) throw new Error(res.error || "도면 추출 실패");
    const parsed = parseDistillOutput(res.text);
    if (!parsed.task) throw new Error("모델 응답에서 task.md 구조를 찾지 못했습니다. 다시 시도해 주세요.");
    writePidevDoc(root, "task", parsed.task);
    if (parsed.decisions) writePidevDoc(root, "decisions", parsed.decisions);
    ctx.onAuditorStateChanged?.(root, false);
    return { ok: true, snapshot: getSnapshot(root), decisionsUpdated: Boolean(parsed.decisions) };
  }

  async function handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    pathname: string
  ): Promise<boolean> {
    if (!pathname.startsWith("/api/auditor/")) return false;
    try {
      if (req.method === "GET" && pathname === "/api/auditor/state") {
        const convId = url.searchParams.get("conversationId");
        const root = ctx.resolveWorkspaceRoot(convId);
        const realRoot = root && fs.existsSync(root) ? fs.realpathSync(root) : null;
        const convCwd = ctx.getConversationCwd(convId);
        let scopeDir = realRoot;
        let scopeRelPrefix = "";
        if (realRoot && convCwd && fs.existsSync(convCwd)) {
          const realCwd = fs.realpathSync(convCwd);
          if (realCwd === realRoot || realCwd.startsWith(realRoot + path.sep)) {
            scopeDir = realCwd;
            scopeRelPrefix =
              realCwd === realRoot
                ? ""
                : path.relative(realRoot, realCwd).replace(/\\/g, "/");
          }
        }
        const emptyWsRoot = (() => {
          try {
            const ew = getPaths().emptyWorkspace;
            return fs.existsSync(ew) ? fs.realpathSync(ew) : ew;
          } catch {
            return getPaths().emptyWorkspace;
          }
        })();
        const isStandaloneEmpty = Boolean(realRoot && realRoot === emptyWsRoot);
        const probe = claudeRunner.probe();
        const claudeAuth = getClaudeAuthStatus(ctx.claudeBinPath);
        const settings = ctx.getSettings(root);
        const changedFiles =
          realRoot && !isStandaloneEmpty ? collectGitDiff(realRoot, 1024).changedFiles : [];
        const tabsStore = readClaudeTabsStore();
        const claudeTabs = convId ? (tabsStore[convId] ?? null) : null;
        ctx.sendJson(res, 200, {
          ok: true,
          claude: {
            installed: probe.installed,
            version: probe.version,
            binPath: probe.binPath,
            auth: claudeAuth,
            usage: getClaudeSessionUsage(),
          },
          autoAudit: Boolean(settings.autoAuditAfterImplement),
          changedFiles,
          scopeDir,
          scopeRelPrefix,
          claudeTabs,
          snapshot: realRoot && !isStandaloneEmpty ? getSnapshot(realRoot) : null,
        });
        return true;
      }

      if (req.method === "GET" && pathname === "/api/auditor/claude-auth/status") {
        const force = url.searchParams.get("force") === "1";
        const auth = getClaudeAuthStatus(ctx.claudeBinPath, force);
        ctx.sendJson(res, 200, { ok: true, auth });
        return true;
      }

      if (req.method !== "POST") {
        ctx.sendJson(res, 404, { error: "Not found" });
        return true;
      }
      const body = await ctx.readJsonBody(req);
      const convId = (body.conversationId as string) || null;

      switch (pathname) {
        case "/api/auditor/claude-tabs": {
          if (!convId) throw new Error("conversationId가 필요합니다.");
          const bucket = body.bucket;
          if (!bucket || typeof bucket !== "object") throw new Error("bucket이 필요합니다.");
          const store = readClaudeTabsStore();
          store[convId] = bucket;
          writeClaudeTabsStore(store);
          ctx.sendJson(res, 200, { ok: true });
          return true;
        }
        case "/api/auditor/claude-auth/login": {
          const started = startClaudeAuthLogin(ctx.claudeBinPath, () => {
            clearClaudeProbeCache();
            const auth = getClaudeAuthStatus(ctx.claudeBinPath, true);
            ctx.broadcast("auditor", { type: "claude_auth_done", auth });
          });
          if (!started.ok) {
            ctx.sendJson(res, 400, { ok: false, error: started.error });
            return true;
          }
          ctx.sendJson(res, 200, { ok: true });
          return true;
        }
        case "/api/auditor/claude-auth/logout": {
          const out = runClaudeAuthLogout(ctx.claudeBinPath);
          clearClaudeProbeCache();
          const auth = getClaudeAuthStatus(ctx.claudeBinPath, true);
          ctx.broadcast("auditor", { type: "claude_auth_done", auth });
          ctx.sendJson(res, 200, { ...out, auth });
          return true;
        }
        case "/api/auditor/audit": {
          requireRoot(convId);
          const selectedFiles = Array.isArray(body.selectedFiles)
            ? body.selectedFiles.map((x) => String(x || "").trim()).filter(Boolean)
            : undefined;
          const focusNote = typeof body.focusNote === "string" ? body.focusNote.trim() : undefined;
          const autoFix = Boolean(body.autoFix);
          const auditOpts = {
            engine: (body.engine as "auto" | "claude" | "gemini") || "auto",
            model: (body.model as ClaudeModelChoice) || "auto",
            thinking: (body.thinking as ThinkingChoice) || "auto",
            selectedFiles,
            focusNote,
          };
          const jobId = startJob("audit", convId, () =>
            autoFix ? runAutoFixLoop(convId!, auditOpts) : runAuditJob(convId!, auditOpts)
          );
          ctx.broadcast("auditor", { type: "audit_started", conversationId: convId, jobId, autoFix });
          ctx.sendJson(res, 200, { ok: true, jobId });
          return true;
        }
        case "/api/auditor/fix-prompt": {
          const root = requireRoot(convId);
          const findings = pickFindings(root, (body.auditId as string) || null, body.findingIds);
          ctx.sendJson(res, 200, { ok: true, prompt: buildGeminiFixPrompt(findings) });
          return true;
        }
        case "/api/auditor/claude-edit": {
          const root = requireRoot(convId);
          const findings = pickFindings(root, (body.auditId as string) || null, body.findingIds);
          const jobId = startJob("claude-edit", convId, async () => {
            const out = await runClaudeTurn({
              conversationId: convId,
              message: buildClaudeEditPrompt(findings, String(body.instruction || "")),
              mode: "edit",
              model: body.model || "auto",
              thinking: body.thinking || "auto",
              contexts: { decisions: true, task: true, audit: false, diff: false },
              target: "timeline",
            });
            return out;
          });
          ctx.sendJson(res, 200, { ok: true, jobId });
          return true;
        }
        case "/api/auditor/claude-chat": {
          const jobId = startJob("claude-chat", convId, () => runClaudeTurn(body));
          ctx.sendJson(res, 200, { ok: true, jobId });
          return true;
        }
        case "/api/auditor/rollback": {
          const root = requireRoot(convId);
          const cpIds = Array.isArray(body.checkpointIds)
            ? body.checkpointIds.filter((x): x is string => typeof x === "string" && x.length > 0)
            : [];
          if (cpIds.length > 0) {
            const restored = new Set<string>();
            const deleted = new Set<string>();
            for (const cpId of cpIds) {
              if (!ctx.checkpointManager.hasCheckpoint(root, cpId)) continue;
              const r = ctx.checkpointManager.rollback(root, cpId);
              for (const f of r.restored) restored.add(f);
              for (const f of r.deleted) deleted.add(f);
            }
            const out = {
              method: "claude-edit-checkpoint" as const,
              restored: Array.from(restored),
              deleted: Array.from(deleted),
            };
            ctx.broadcast("auditor", { type: "rolled_back", conversationId: convId, ...out });
            ctx.sendJson(res, 200, { ok: true, ...out, snapshot: getSnapshot(root) });
            return true;
          }
          const out = rollbackTask(root, ctx.checkpointManager);
          ctx.broadcast("auditor", { type: "rolled_back", conversationId: convId, ...out });
          ctx.sendJson(res, 200, { ok: true, ...out, snapshot: getSnapshot(root) });
          return true;
        }
        default:
          ctx.sendJson(res, 404, { error: "Not found" });
          return true;
      }
    } catch (e) {
      ctx.sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      return true;
    }
  }

  /** Thin hook called after each Gemini implementation turn (auto audit is OFF by default). */
  function onImplementationTurnFinished(conversationId: string, patchedRelPaths: string[]): void {
    if (patchedRelPaths.length === 0) return;
    const root = ctx.resolveWorkspaceRoot(conversationId);
    if (!root || !fs.existsSync(root)) return;
    if (!ctx.getSettings(root).autoAuditAfterImplement) return;
    if (runningAudits.has(fs.realpathSync(root))) return;
    const jobId = startJob("audit", conversationId, () => runAuditJob(conversationId, { engine: "auto" }));
    ctx.broadcast("auditor", { type: "audit_started", conversationId, jobId, auto: true });
  }

  return { handle, onImplementationTurnFinished, auditService, claudeRunner, fallback, runClaudeTurn, runDistill };
}
