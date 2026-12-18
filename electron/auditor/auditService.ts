import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  AuditFileRole,
  AuditFinding,
  AuditFlowStep,
  AuditReport,
  AuditSeverity,
  ClaudeModelChoice,
  ClaudeModeChoice,
  GitDiffSnapshot,
  LocalFacts,
  ParsedAuditReport,
  PlanCompliance,
  ThinkingChoice,
  VerifySummary,
} from "../../src/types/auditorBridge.ts";
import type { VerifyReport } from "../../src/types/pidevBridge.ts";
import { pruneToAstSignatures } from "../context/astSignaturePruner.ts";
import { expandSerenaOneHopRefs } from "../context/serenaGraph.ts";
import type { CheckpointManager } from "../patch/checkpointManager.ts";
import { assertInsideWorkspace } from "../shared/workspaceStore.ts";
import type { AgyFallbackAuditor } from "./agyFallbackAuditor.ts";
import type { ClaudeCliRunner } from "./claudeCliRunner.ts";
import { collectLocalFacts, summarizeTricks } from "./localFacts.ts";
import {
  collectGitDiff,
  ensurePidevState,
  getPidevPaths,
  readHeadFileBuffer,
  readPidevDocs,
  readRuntimeState,
  writeRuntimeState,
} from "./pidevStateSync.ts";

/** The ONLY four sources an audit may receive (no chat history, no untouched full files). */
export const AUDIT_SECTIONS = [".pidev/decisions.md", ".pidev/task.md", "git diff", "localFacts"] as const;

export const AUDIT_SYSTEM_PROMPT = `You are an independent, adversarial code AUDITOR. You did not write this code and you must not trust any explanation from the implementer.
Rules:
1. First identify the exact role of each target/changed file from its actual code and connections (what responsibility it owns in the system).
2. Reconstruct the real execution path and branch conditions ONLY from the provided code and git diff. Compare them with the agreed flow in task.md ("3. 합의된 실행 흐름") and flag every divergence.
3. Inspect cross-file connectivity carefully: verify imports, exported types/signatures, caller/callee contracts, parameter/return mismatches, missing call-site updates, and state coupling against the connected 1-hop neighbor files.
4. Detect violations of decisions.md and task.md (especially "5. 하지 않을 것" and "4. 수정 허용 파일 범위"), hard-coded bypasses, swallowed errors, duplicated state, and test/type-check evasion. Use localFacts as objective evidence.
5. Classify edge cases, connectivity bugs, async/state races and missing error handling by severity CRITICAL / WARN / NIT, each with an exact file:line pointer, the triggering condition, and a 1-2 line fix direction.
6. Do not praise, do not restate the diff, do not propose unrelated refactors. Write all human-readable strings in Korean.
Respond with ONE JSON object only (no prose before/after), matching:
{"verdict":"한 줄 총평","planCompliance":"MATCH|PARTIAL|DEVIATED","complianceNote":"도면 대비 일치/이탈 요약 1~2줄","fileRoles":[{"file":"path/to/file.ts","role":"이 파일의 핵심 역할 1줄"}],"executionFlow":[{"step":"역산된 실행 단계","deviation":false,"note":"합의 흐름과 다르면 이유"}],"findings":[{"severity":"CRITICAL|WARN|NIT","title":"결함 요약","file":"path/to/file.ts","line":42,"condition":"발생 조건","fix":"수정 방향 1~2줄"}]}`;

export const AUTO_FIX_AUDIT_ADDENDUM = `

[STRICT AUTO-FIX SCOPE]
- Respect the implementer's existing design and architecture in task.md. Do NOT propose redesigns, architectural rewrites, hypothetical/speculative defensive code, or cosmetic/style nitpicks (omit NIT findings entirely).
- Report ONLY real, concrete defects that actually break behavior or cross-file contracts within the current design (CRITICAL / WARN only). If there are no real bugs, return an empty findings array [].`;

export function buildAutoFixEditPrompt(findings: AuditFinding[], taskMd: string): string {
  const list = findings
    .map((f, i) => {
      const ptr = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "(파일 미상)";
      return `${i + 1}. [${f.severity}] ${f.title} (${ptr})\n   - 원인: ${f.condition || "-"}\n   - 수정 방향: ${f.fix || "-"}`;
    })
    .join("\n");
  return [
    "아래는 Claude가 현재 설계 범위 내에서 지적한 실제 결함(CRITICAL/WARN) 목록입니다.",
    "규칙:",
    "1. 기존 설계 구조와 인터페이스를 절대 변경하지 마세요.",
    "2. 아래에 명시된 항목만 최소 범위로 직접 수정하세요. 언급되지 않은 코드는 건드리지 마세요.",
    "3. 불필요한 리팩터링, 주석 추가, 스타일 변경을 금지합니다.",
    "",
    "## 현재 합의된 설계 (task.md)",
    taskMd.trim() || "(없음)",
    "",
    "## Claude 지적 항목 (이 항목만 수정)",
    list,
    "",
    "수정 완료 후 무엇을 고쳤는지 파일명과 핵심 변경점만 3줄 이내로 답하세요.",
  ].join("\n");
}

export function buildAutoFixSummaryPrompt(params: {
  rounds: Array<{ round: number; findings: AuditFinding[]; fixReply: string; fixOk: boolean }>;
  finalReport: AuditReport;
}): string {
  const allFindings = params.rounds.flatMap((r) => r.findings);
  const failedFixes = params.rounds.filter((r) => r.findings.length > 0 && !r.fixOk);
  const roundText = params.rounds
    .map((r) => {
      const items = r.findings.map((f) => `- [${f.severity}] ${f.title}`).join("\n");
      return `Round ${r.round}:\n지적:\n${items || "(없음)"}\n수정:\n${r.fixReply || "(변경 없음)"}`;
    })
    .join("\n\n");
  return [
    "당신은 Auto Fix(Claude 검토 ↔ Gemini 수정) 결과를 사용자에게 3초 만에 읽히도록 정리하는 요약자입니다.",
    "엄격한 출력 형식 (마크다운, 코드 블록 금지, 같은 라벨 반복 금지):",
    "",
    "지적 및 수정 항목이 있으면:",
    "**수정 완료 (N건)**",
    "- **핵심 문제명 (5~10자)** — 어떻게 고쳤는지 짧은 1문장",
    "- **핵심 문제명 (5~10자)** — 어떻게 고쳤는지 짧은 1문장",
    "",
    "**상태:** 한 줄 요약 (모든 지적이 수정되었으면 '수정 완료', 실패한 수정이 있을 때만 남은 사항 언급)",
    "",
    "지적 항목이 0건이면:",
    "**검토 결과:** 설계 범위 내 실제 결함 없음",
    "**상태:** 변경 없음",
    "",
    "규칙:",
    "- '검토 결과:', '수정 내역:' 같은 라벨을 여러 번 반복하지 마세요.",
    "- 모든 라운드에서 고친 내용을 중복 없이 통합해 항목당 1줄로만 쓰세요.",
    "- 마지막 라운드에서 이미 수정 성공한 항목을 '남아 있다'고 쓰지 마세요.",
    "",
    `총 지적 건수: ${allFindings.length}건 / 수정 실패 라운드: ${failedFixes.length}건`,
    roundText,
  ].join("\n");
}

export interface SelectedFileContext {
  relPath: string;
  lineCount: number;
  numberedContent: string;
  truncated: boolean;
}

export interface ConnectedFileContext {
  relPath: string;
  prunedSignatures: string;
}

export interface AuditContext {
  decisionsMd: string;
  taskMd: string;
  gitDiff: GitDiffSnapshot;
  localFacts: LocalFacts;
  selectedFiles?: SelectedFileContext[];
  connectedFiles?: ConnectedFileContext[];
  focusNote?: string;
}

export interface AuditPayload {
  systemPrompt: string;
  prompt: string;
  sections: string[];
}

export function verifyReportToSummary(report: VerifyReport | null | undefined): VerifySummary {
  if (!report) {
    return {
      ran: false,
      passed: null,
      status: "SKIPPED",
      command: null,
      errorCount: 0,
      summary: "검증 게이트를 실행하지 않았습니다.",
    };
  }
  const diagLines = report.serenaErrors
    .slice(0, 8)
    .map((d) => `${d.relPath}:${d.line}: ${d.message}`);
  return {
    ran: report.status !== "SKIPPED",
    passed: report.status === "SKIPPED" ? null : report.passed,
    status: report.status,
    command: report.commandExecuted,
    errorCount: report.serenaErrors.length + (report.commandExitCode && report.commandExitCode !== 0 ? 1 : 0),
    summary: [diagLines.join("\n"), (report.compressedLog || "").slice(0, 2400)].filter(Boolean).join("\n").trim(),
  };
}

function formatNumberedFile(contentLf: string, maxChars = 18_000): { text: string; lineCount: number; truncated: boolean } {
  const lines = contentLf.split("\n");
  const out: string[] = [];
  let chars = 0;
  let truncated = false;
  for (let i = 0; i < lines.length; i++) {
    const lineStr = `L${i + 1}: ${lines[i]}`;
    if (chars + lineStr.length + 1 > maxChars) {
      truncated = true;
      out.push(`... (${lines.length - i} more lines omitted) ...`);
      break;
    }
    out.push(lineStr);
    chars += lineStr.length + 1;
  }
  return { text: out.join("\n"), lineCount: lines.length, truncated };
}

/**
 * Reads user-selected target files (with exact line numbers so Claude knows what each file does)
 * and discovers bidirectional 1-hop connected files (imports + callers), compressing neighbors via AST signatures.
 */
export async function collectSelectedAndConnectedContext(
  workspaceRoot: string,
  rawSelectedRelPaths: string[]
): Promise<{ selectedFiles: SelectedFileContext[]; connectedFiles: ConnectedFileContext[] }> {
  const realRoot = fs.realpathSync(workspaceRoot);
  const selectedFiles: SelectedFileContext[] = [];
  const validRelPaths: string[] = [];
  let totalBudget = 64_000;

  for (const rawRel of rawSelectedRelPaths.slice(0, 12)) {
    try {
      const { fullPath, normalizedRel } = assertInsideWorkspace(realRoot, rawRel);
      if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
      if (validRelPaths.includes(normalizedRel)) continue;
      const buf = fs.readFileSync(fullPath);
      if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) continue;
      const lf = buf.toString("utf8").replace(/\r\n?/g, "\n");
      const perFileCap = Math.min(18_000, Math.max(4_000, totalBudget));
      const numbered = formatNumberedFile(lf, perFileCap);
      totalBudget = Math.max(0, totalBudget - numbered.text.length);
      validRelPaths.push(normalizedRel);
      selectedFiles.push({
        relPath: normalizedRel,
        lineCount: numbered.lineCount,
        numberedContent: numbered.text,
        truncated: numbered.truncated,
      });
    } catch {
      // ignore invalid or outside-workspace path
    }
  }

  const connectedFiles: ConnectedFileContext[] = [];
  if (validRelPaths.length > 0) {
    try {
      const graph = await expandSerenaOneHopRefs(realRoot, validRelPaths, { useSerenaLsp: false });
      const neighborCap = 12;
      for (const rel of graph.addedFiles.slice(0, neighborCap)) {
        try {
          const { fullPath, normalizedRel } = assertInsideWorkspace(realRoot, rel);
          if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
          const buf = fs.readFileSync(fullPath);
          if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) continue;
          const lf = buf.toString("utf8").replace(/\r\n?/g, "\n");
          const pruned = pruneToAstSignatures(normalizedRel, lf);
          connectedFiles.push({
            relPath: normalizedRel,
            prunedSignatures: pruned.outline.slice(0, 6_000),
          });
        } catch {
          // ignore unreadable neighbor
        }
      }
    } catch {
      // non-fatal if graph fails
    }
  }

  return { selectedFiles, connectedFiles };
}

/** Builds the audit input strictly from the 4 allowed sources (plus user-selected target files & 1-hop AST connectivity when chosen). */
export function buildAuditPayload(ctx: AuditContext): AuditPayload {
  const factsForModel = {
    changedFiles: ctx.localFacts.changedFiles,
    allowedScope: ctx.localFacts.allowedScope,
    selectedTargets: ctx.selectedFiles?.map((f) => f.relPath) || [],
    connectedOneHopFiles: ctx.connectedFiles?.map((f) => f.relPath) || [],
    structure: ctx.localFacts.structure,
    trickCounts: summarizeTricks(ctx.localFacts.tricks),
    tricks: ctx.localFacts.tricks,
    verify: ctx.localFacts.verify,
  };
  const diffBody = ctx.gitDiff.diffText.trim()
    ? ctx.gitDiff.diffText
    : `(변경 없음${ctx.gitDiff.note ? ` — ${ctx.gitDiff.note}` : ""})`;

  const extraSelectedBlocks: string[] = [];
  if (ctx.focusNote && ctx.focusNote.trim()) {
    extraSelectedBlocks.push(`## 사용자 감수 초점\n${ctx.focusNote.trim()}`);
  }
  if (ctx.selectedFiles && ctx.selectedFiles.length > 0) {
    extraSelectedBlocks.push(
      `### 감수 대상 파일 원문 (${ctx.selectedFiles.length}개 — 역할 파악 및 라인별 정밀 검토용)`,
      ...ctx.selectedFiles.map(
        (f) =>
          `#### FILE: ${f.relPath} (${f.lineCount} lines${f.truncated ? ", truncated" : ""})\n<<<FILE\n${f.numberedContent}\nFILE>>>`
      )
    );
  }
  if (ctx.connectedFiles && ctx.connectedFiles.length > 0) {
    extraSelectedBlocks.push(
      `### 연결된 1-hop 연관 파일 시그니처 (${ctx.connectedFiles.length}개 — import 대상 및 호출자 연결성 검증용)`,
      ...ctx.connectedFiles.map(
        (c) => `#### CONNECTED: ${c.relPath}\n<<<SIGNATURES\n${c.prunedSignatures}\nSIGNATURES>>>`
      )
    );
  }

  const prompt = [
    "# AUDIT INPUT (4 sources only)",
    "",
    `## [1] ${AUDIT_SECTIONS[0]}`,
    "<<<DECISIONS",
    ctx.decisionsMd.trim(),
    "DECISIONS>>>",
    "",
    `## [2] ${AUDIT_SECTIONS[1]}`,
    "<<<TASK",
    ctx.taskMd.trim(),
    "TASK>>>",
    "",
    `## [3] ${AUDIT_SECTIONS[2]} (.pidev/ excluded${ctx.gitDiff.truncated ? ", truncated" : ""})`,
    "<<<DIFF",
    diffBody,
    "DIFF>>>",
    ...(extraSelectedBlocks.length > 0 ? ["", ...extraSelectedBlocks] : []),
    "",
    `## [4] ${AUDIT_SECTIONS[3]} (0-token local static facts)`,
    "<<<FACTS",
    JSON.stringify(factsForModel, null, 1),
    "FACTS>>>",
    "",
    "Return the single JSON object now.",
  ].join("\n");
  return { systemPrompt: AUDIT_SYSTEM_PROMPT, prompt, sections: [...AUDIT_SECTIONS] };
}

export interface PrepareAuditOptions {
  verify?: (workspaceRoot: string, changedRelPaths: string[]) => Promise<VerifySummary>;
  serenaSymbols?: (workspaceRoot: string, relPath: string) => Promise<string[] | null>;
  selectedFiles?: string[];
  focusNote?: string;
}

/** Gathers the 4 audit sources (plus optional selected target files & 1-hop connected files). Chat history is never read here. */
export async function prepareAuditContext(
  workspaceRoot: string,
  opts: PrepareAuditOptions = {}
): Promise<AuditContext> {
  ensurePidevState(workspaceRoot);
  const { decisions, task } = readPidevDocs(workspaceRoot);
  const gitDiff = collectGitDiff(workspaceRoot);
  const hasSelected = Array.isArray(opts.selectedFiles) && opts.selectedFiles.length > 0;
  const verifyTargets = hasSelected
    ? opts.selectedFiles!
    : gitDiff.changedFiles.filter((c) => c.status !== "deleted").map((c) => c.path);
  const verify = opts.verify && verifyTargets.length > 0
    ? await opts.verify(workspaceRoot, verifyTargets).catch((e: unknown) => ({
        ran: false,
        passed: null,
        status: "ERROR",
        command: null,
        errorCount: 0,
        summary: `검증 실행 실패: ${e instanceof Error ? e.message : String(e)}`,
      }))
    : undefined;
  const localFacts = await collectLocalFacts({
    workspaceRoot,
    diffText: gitDiff.diffText,
    changedFiles: gitDiff.changedFiles,
    taskMd: task,
    verify,
    serenaSymbols: opts.serenaSymbols ? (rel) => opts.serenaSymbols!(workspaceRoot, rel) : undefined,
  });
  const base: AuditContext = { decisionsMd: decisions, taskMd: task, gitDiff, localFacts };
  if (hasSelected) {
    const { selectedFiles, connectedFiles } = await collectSelectedAndConnectedContext(
      workspaceRoot,
      opts.selectedFiles!
    );
    base.selectedFiles = selectedFiles;
    base.connectedFiles = connectedFiles;
  }
  if (opts.focusNote && opts.focusNote.trim()) {
    base.focusNote = opts.focusNote.trim();
  }
  return base;
}

// ---------------------------------------------------------------------------
// Safe response parser (JSON first, free-form markdown fallback — never throws)
// ---------------------------------------------------------------------------

function extractBalancedJson(text: string): string | null {
  const start = text.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function tryParseObject(candidate: string | null | undefined): Record<string, unknown> | null {
  if (!candidate) return null;
  try {
    const v = JSON.parse(candidate) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function normalizeSeverity(raw: unknown): AuditSeverity {
  const s = String(raw || "").toUpperCase();
  if (/CRIT|HIGH|BLOCK|SEVERE/.test(s)) return "CRITICAL";
  if (/WARN|MED|MAJOR/.test(s)) return "WARN";
  return "NIT";
}

function parseLocation(raw: unknown): { file: string | null; line: number | null } {
  const s = String(raw || "").trim();
  const m = s.match(/([\w./\\@-]+\.[\w]+)(?::L?(\d+))?/);
  if (!m) return { file: null, line: null };
  return { file: m[1].replace(/\\/g, "/"), line: m[2] ? Number(m[2]) : null };
}

function normalizeCompliance(obj: Record<string, unknown>): PlanCompliance {
  const raw = String(obj.planCompliance ?? obj.compliance ?? "").toUpperCase();
  if (raw.includes("DEVIAT") || raw.includes("MISMATCH") || raw === "NO") return "DEVIATED";
  if (raw.includes("PARTIAL")) return "PARTIAL";
  if (raw.includes("MATCH") || raw === "YES" || raw === "TRUE") return "MATCH";
  if (typeof obj.planMatch === "boolean") return obj.planMatch ? "MATCH" : "DEVIATED";
  return "UNKNOWN";
}

function normalizeFindings(rawList: unknown): AuditFinding[] {
  if (!Array.isArray(rawList)) return [];
  const out: AuditFinding[] = [];
  rawList.forEach((item, idx) => {
    if (!item || typeof item !== "object") return;
    const o = item as Record<string, unknown>;
    let file = typeof o.file === "string" && o.file.trim() ? o.file.trim().replace(/\\/g, "/") : null;
    let line = typeof o.line === "number" ? o.line : o.line ? Number(String(o.line).replace(/\D/g, "")) || null : null;
    if (!file && o.location) {
      const loc = parseLocation(o.location);
      file = loc.file;
      line = line ?? loc.line;
    } else if (file && /:\d+$/.test(file)) {
      const loc = parseLocation(file);
      file = loc.file;
      line = line ?? loc.line;
    }
    out.push({
      id: `f${idx + 1}`,
      severity: normalizeSeverity(o.severity ?? o.level),
      title: String(o.title ?? o.issue ?? o.description ?? "").trim() || "(제목 없음)",
      file,
      line,
      condition: String(o.condition ?? o.when ?? o.trigger ?? "").trim(),
      fix: String(o.fix ?? o.suggestion ?? o.recommendation ?? "").trim(),
    });
  });
  const order: Record<AuditSeverity, number> = { CRITICAL: 0, WARN: 1, NIT: 2 };
  return out.sort((a, b) => order[a.severity] - order[b.severity]);
}

function normalizeFlow(raw: unknown): AuditFlowStep[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((s): AuditFlowStep | null => {
      if (typeof s === "string") return { step: s, deviation: /이탈|불일치|deviat/i.test(s) };
      if (s && typeof s === "object") {
        const o = s as Record<string, unknown>;
        return {
          step: String(o.step ?? o.name ?? o.description ?? "").trim(),
          deviation: Boolean(o.deviation ?? o.deviates ?? false),
          note: o.note ? String(o.note) : undefined,
        };
      }
      return null;
    })
    .filter((s): s is AuditFlowStep => Boolean(s && s.step));
}

function heuristicFindingsFromMarkdown(text: string): AuditFinding[] {
  const out: AuditFinding[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const m = rawLine.match(/\b(CRITICAL|WARN(?:ING)?|NIT)\b[\]\)\s:*-]*(.*)$/i);
    if (!m) continue;
    const rest = m[2].replace(/\*\*/g, "").trim();
    const loc = parseLocation(rest);
    out.push({
      id: `f${out.length + 1}`,
      severity: normalizeSeverity(m[1]),
      title: rest.replace(/`/g, "") || m[1],
      file: loc.file,
      line: loc.line,
      condition: "",
      fix: "",
    });
  }
  return out;
}

function normalizeFileRoles(raw: unknown): AuditFileRole[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item): AuditFileRole | null => {
      if (!item || typeof item !== "object") return null;
      const o = item as Record<string, unknown>;
      const file = typeof o.file === "string" ? o.file.trim().replace(/\\/g, "/") : "";
      const role = typeof o.role === "string" ? o.role.trim() : "";
      return file && role ? { file, role } : null;
    })
    .filter((x): x is AuditFileRole => Boolean(x));
}

export function parseAuditResponse(rawText: string): ParsedAuditReport {
  const text = String(rawText || "").trim();
  const fenced = Array.from(text.matchAll(/```(?:json)?\s*\n?([\s\S]*?)```/gi)).map((m) => m[1].trim());
  const candidates = [text, ...fenced, extractBalancedJson(text), ...fenced.map((f) => extractBalancedJson(f))];
  for (const c of candidates) {
    const obj = tryParseObject(c);
    if (!obj) continue;
    if (!("findings" in obj) && !("verdict" in obj) && !("executionFlow" in obj)) continue;
    return {
      parsedAsJson: true,
      verdict: String(obj.verdict ?? obj.summary ?? "").trim() || "(총평 없음)",
      planCompliance: normalizeCompliance(obj),
      complianceNote: String(obj.complianceNote ?? obj.compliance_note ?? "").trim(),
      fileRoles: normalizeFileRoles(obj.fileRoles ?? obj.file_roles),
      executionFlow: normalizeFlow(obj.executionFlow ?? obj.flow),
      findings: normalizeFindings(obj.findings ?? obj.issues),
      rawMarkdown: text,
    };
  }
  const firstLine =
    text
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*|^[-*>]\s*|\*\*/g, "").trim())
      .find((l) => l.length > 0) || "(응답이 비어 있습니다)";
  return {
    parsedAsJson: false,
    verdict: firstLine.slice(0, 300),
    planCompliance: "UNKNOWN",
    complianceNote: "",
    executionFlow: [],
    findings: heuristicFindingsFromMarkdown(text),
    rawMarkdown: text,
  };
}

// ---------------------------------------------------------------------------
// Claude `Auto · Auto · Auto` resolution
// ---------------------------------------------------------------------------

const EDIT_INTENT_RE =
  /(수정해|고쳐|바꿔|적용해|구현해|추가해|삭제해|제거해|변경해|패치해|리팩터링해|리팩토링해|반영해|\bfix\b|\bedit\b|\bchange\b|\bimplement\b|\brefactor\b|\bapply\b|\bpatch\b)/i;
const HEAVY_DESIGN_RE = /(설계|아키텍처|전체|다중\s*파일|전면|architecture|design|cross-file|multi-file)/i;

export function resolveClaudeAuto(params: {
  message: string;
  model: ClaudeModelChoice;
  mode: ClaudeModeChoice;
  thinking: ThinkingChoice;
  diffFileCount?: number;
  forAudit?: boolean;
}): { model: "sonnet" | "opus" | "haiku"; mode: "audit" | "edit"; effort: "low" | "medium" | "high" | null } {
  const mode: "audit" | "edit" =
    params.mode === "edit"
      ? "edit"
      : params.mode === "audit" || params.forAudit
        ? "audit"
        : EDIT_INTENT_RE.test(params.message)
          ? "edit"
          : "audit";
  const heavy =
    (params.diffFileCount ?? 0) >= 5 || HEAVY_DESIGN_RE.test(params.message) || (mode === "edit" && !params.forAudit);
  const model: "sonnet" | "opus" | "haiku" = params.model === "auto" ? (heavy ? "opus" : "sonnet") : params.model;
  const effort: "low" | "medium" | "high" | null =
    params.thinking === "off"
      ? null
      : params.thinking === "auto"
        ? heavy
          ? "high"
          : "medium"
        : params.thinking;
  return { model, mode, effort };
}

// ---------------------------------------------------------------------------
// Audit orchestration + persistence
// ---------------------------------------------------------------------------

export interface AuditServiceDeps {
  claudeRunner: ClaudeCliRunner;
  fallback: AgyFallbackAuditor;
  prepare?: PrepareAuditOptions;
}

export class AuditService {
  private readonly deps: AuditServiceDeps;

  constructor(deps: AuditServiceDeps) {
    this.deps = deps;
  }

  async runAudit(params: {
    workspaceRoot: string;
    engine?: "auto" | "claude" | "gemini";
    model?: ClaudeModelChoice;
    thinking?: ThinkingChoice;
    selectedFiles?: string[];
    focusNote?: string;
    strictScopeForAutoFix?: boolean;
  }): Promise<AuditReport> {
    const started = Date.now();
    const root = fs.realpathSync(params.workspaceRoot);
    const ctx = await prepareAuditContext(root, {
      ...this.deps.prepare,
      selectedFiles: params.selectedFiles,
      focusNote: params.focusNote,
    });
    const payload = buildAuditPayload(ctx);
    const effectiveSystemPrompt = params.strictScopeForAutoFix
      ? payload.systemPrompt + AUTO_FIX_AUDIT_ADDENDUM
      : payload.systemPrompt;
    const auto = resolveClaudeAuto({
      message: ctx.taskMd + (params.focusNote ? `\n${params.focusNote}` : ""),
      model: params.model || "auto",
      mode: "audit",
      thinking: params.thinking || "auto",
      diffFileCount: Math.max(ctx.gitDiff.changedFiles.length, ctx.selectedFiles?.length || 0),
      forAudit: true,
    });

    let engineUsed: AuditReport["engineUsed"] = "gemini-fallback";
    let modelUsed = "";
    let fallbackReason: string | undefined;
    let rawText = "";

    const wantClaude = (params.engine || "auto") !== "gemini";
    if (wantClaude && this.deps.claudeRunner.isAvailable()) {
      const res = await this.deps.claudeRunner.run({
        mode: "audit",
        cwd: root,
        prompt: payload.prompt,
        systemPrompt: effectiveSystemPrompt,
        model: auto.model,
        effort: auto.effort,
      });
      if (res.ok) {
        engineUsed = "claude";
        modelUsed = `claude ${auto.model}`;
        rawText = res.text;
      } else {
        fallbackReason = res.limited
          ? "Claude 사용 한도 도달 → Gemini 분리 스트림으로 폴백"
          : `Claude 호출 실패 → Gemini 분리 스트림으로 폴백 (${(res.error || "").slice(0, 160)})`;
      }
    } else if (wantClaude) {
      fallbackReason = "claude CLI 미설치 → Gemini 분리 스트림 감사";
    } else {
      fallbackReason = "Gemini 감사 선택";
    }

    if (!rawText) {
      const fb = await this.deps.fallback.run({
        systemPrompt: effectiveSystemPrompt,
        prompt: payload.prompt,
        workspaceCwd: root,
        family: auto.model === "opus" ? "gemini-4-carbon" : "gemini-4-neon",
        effort: auto.effort || "medium",
        purpose: "audit",
      });
      engineUsed = "gemini-fallback";
      modelUsed = fb.modelSlug;
      rawText = fb.ok ? fb.text : `감사 실행 실패: ${fb.error || "알 수 없는 오류"}`;
    }

    const report: AuditReport = {
      id: `audit-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
      createdAt: Date.now(),
      workspaceRoot: root,
      engineUsed,
      modelUsed,
      fallbackReason,
      inputs: {
        sections: payload.sections,
        decisionsChars: ctx.decisionsMd.length,
        taskChars: ctx.taskMd.length,
        diffChars: ctx.gitDiff.diffText.length,
        changedFiles: ctx.gitDiff.changedFiles,
        selectedFiles: ctx.selectedFiles?.map((f) => f.relPath),
        connectedFiles: ctx.connectedFiles?.map((f) => f.relPath),
        diffTruncated: ctx.gitDiff.truncated,
      },
      localFacts: ctx.localFacts,
      parsed: parseAuditResponse(rawText),
      durationMs: Date.now() - started,
    };
    saveAuditReport(root, report);
    return report;
  }
}

export function saveAuditReport(workspaceRoot: string, report: AuditReport): void {
  const p = ensurePidevState(workspaceRoot);
  fs.writeFileSync(path.join(p.auditsDir, `${report.id}.json`), JSON.stringify(report, null, 2) + "\n", "utf8");
  writeRuntimeState(workspaceRoot, { latestAuditId: report.id });
}

export function loadAuditReport(workspaceRoot: string, auditId?: string | null): AuditReport | null {
  const id = auditId || readRuntimeState(workspaceRoot).latestAuditId;
  if (!id || !/^[\w.-]+$/.test(id)) return null;
  const file = path.join(getPidevPaths(workspaceRoot).auditsDir, `${id}.json`);
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as AuditReport;
  } catch {
    return null;
  }
}

export function countBySeverity(findings: AuditFinding[]): Record<AuditSeverity, number> {
  return {
    CRITICAL: findings.filter((f) => f.severity === "CRITICAL").length,
    WARN: findings.filter((f) => f.severity === "WARN").length,
    NIT: findings.filter((f) => f.severity === "NIT").length,
  };
}

const COMPLIANCE_LABEL: Record<PlanCompliance, string> = {
  MATCH: "도면 준수",
  PARTIAL: "도면 부분 이탈",
  DEVIATED: "도면 이탈",
  UNKNOWN: "도면 준수 판정 불가",
};

/** Short chat summary for the group timeline (never the full report). */
export function summarizeAuditForTimeline(report: AuditReport): string {
  const c = countBySeverity(report.parsed.findings);
  const engine =
    report.engineUsed === "claude"
      ? report.modelUsed
      : `Gemini 분리 스트림 (${report.modelUsed})${report.fallbackReason ? ` · ${report.fallbackReason}` : ""}`;
  const lines = [
    `**감사 완료** · CRITICAL ${c.CRITICAL} · WARN ${c.WARN} · NIT ${c.NIT} · ${COMPLIANCE_LABEL[report.parsed.planCompliance]}`,
    "",
    `> ${report.parsed.verdict}`,
  ];
  if (report.parsed.complianceNote) lines.push(`> ${report.parsed.complianceNote}`);
  const topCritical = report.parsed.findings.find((f) => f.severity === "CRITICAL");
  if (topCritical) {
    lines.push(`> 최우선: ${topCritical.title}${topCritical.file ? ` (\`${topCritical.file}${topCritical.line ? `:${topCritical.line}` : ""}\`)` : ""}`);
  }
  lines.push("", `<sub>엔진: ${engine} · 변경 파일 ${report.inputs.changedFiles.length}개 · ${Math.round(report.durationMs / 1000)}s</sub>`);
  return lines.join("\n");
}

function formatFindingForPrompt(f: AuditFinding, idx: number): string {
  return [
    `${idx + 1}. [${f.severity}] ${f.title}${f.file ? ` — ${f.file}${f.line ? `:${f.line}` : ""}` : ""}`,
    f.condition ? `   - 발생 조건: ${f.condition}` : "",
    f.fix ? `   - 수정 방향: ${f.fix}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** `[선택 항목 제미나이 수정]`: one-shot fix instruction for the main Gemini session (no silent retries). */
export function buildGeminiFixPrompt(findings: AuditFinding[]): string {
  return [
    "[독립 감사 지적 사항 수정 요청 — 1회 수정 후 사용자 확인 대기]",
    "아래 체크된 지적 항목만 최소 범위로 수정하세요. `.pidev/task.md`의 '수정 허용 파일 범위'와 '하지 않을 것'을 반드시 지키고, 무관한 리팩터링·에러 은폐·테스트 우회는 금지합니다.",
    "",
    ...findings.map(formatFindingForPrompt),
  ].join("\n");
}

export function buildClaudeEditPrompt(findings: AuditFinding[], extraInstruction = ""): string {
  return [
    "아래 감사 지적 항목을 워크스페이스 파일에 직접 최소 수정으로 반영하세요.",
    "규칙: 지적 범위 밖 파일·로직은 건드리지 말 것, 에러를 숨기거나 테스트를 건너뛰지 말 것, 수정 후 변경 파일과 요지를 한국어 3줄 이내로 보고할 것.",
    extraInstruction ? `추가 지시: ${extraInstruction}` : "",
    "",
    ...findings.map(formatFindingForPrompt),
  ]
    .filter((l) => l !== "")
    .join("\n");
}

// ---------------------------------------------------------------------------
// `[대화 결과 → 도면 반영]` distillation helpers
// ---------------------------------------------------------------------------

export const DISTILL_SYSTEM_PROMPT = `You convert an engineering discussion into a dry, precise task blueprint.
Discard chit-chat, intermediate trial-and-error, and raw code blocks. Keep ONLY agreed goals, checklist items, the agreed execution flow (inputs, branch criteria, outputs), allowed file scope, and rejected alternatives with one-line reasons. Never shorten in a way that blurs branch conditions or I/O contracts. Write in Korean.
Output EXACTLY this format and nothing else:
===TASK===
# Current Task
## 1. 최종 합의 목표
- ...
## 2. 진행할 체크리스트
- [ ] ...
## 3. 합의된 실행 흐름
- 입력 -> ... -> 출력
## 4. 수정 허용 파일 범위
- path/to/file
## 5. 하지 않을 것 (기각된 대안 및 사유)
- 대안: 사유
===DECISIONS===
(전역 원칙이 바뀐 경우에만 decisions.md 전문, 아니면 UNCHANGED)`;

export function stripConversationNoise(text: string): string {
  return String(text || "")
    .replace(/<!--pidev:[^>]*-->/g, "")
    .replace(/\[PIDEV-PATCH-V1\][\s\S]*?\[\/PIDEV-PATCH-V1\]/g, "[패치 생략]")
    .replace(/```[\s\S]*?```/g, "[코드 블록 생략]")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function buildDistillPrompt(params: {
  decisionsMd: string;
  taskMd: string;
  conversation: Array<{ role: string; text: string }>;
  maxChars?: number;
}): string {
  const maxChars = params.maxChars ?? 60_000;
  const turns: string[] = [];
  let used = 0;
  for (let i = params.conversation.length - 1; i >= 0; i--) {
    const t = params.conversation[i];
    const clean = stripConversationNoise(t.text);
    if (!clean) continue;
    const block = `[${t.role === "user" ? "사용자" : "모델"}] ${clean}`;
    if (used + block.length > maxChars) break;
    used += block.length;
    turns.unshift(block);
  }
  return [
    "## 현재 decisions.md",
    params.decisionsMd.trim(),
    "",
    "## 현재 task.md",
    params.taskMd.trim(),
    "",
    "## 정리할 대화 (최신순 정렬 유지)",
    turns.join("\n\n"),
  ].join("\n");
}

export function parseDistillOutput(raw: string): { task: string | null; decisions: string | null } {
  const text = String(raw || "").replace(/\r\n?/g, "\n");
  const taskMatch = text.match(/===TASK===\s*\n([\s\S]*?)(?:\n===DECISIONS===|$)/);
  const decMatch = text.match(/===DECISIONS===\s*\n([\s\S]*)$/);
  let task = taskMatch ? taskMatch[1].trim() : null;
  if (!task && /#\s*Current Task/.test(text)) task = text.slice(text.indexOf("# Current Task")).trim();
  if (task) task = task.replace(/^```(?:markdown|md)?\s*\n?|```\s*$/g, "").trim();
  if (task && !/^#\s*Current Task/m.test(task)) task = `# Current Task\n${task}`;
  let decisions = decMatch ? decMatch[1].replace(/^```(?:markdown|md)?\s*\n?|```\s*$/g, "").trim() : null;
  if (decisions && /^\(?UNCHANGED\)?$/i.test(decisions)) decisions = null;
  return { task, decisions };
}

// ---------------------------------------------------------------------------
// `[롤백]`
// ---------------------------------------------------------------------------

export function rollbackTask(
  workspaceRoot: string,
  checkpointManager: CheckpointManager
): {
  method: "claude-edit-checkpoint" | "git-baseline";
  restored: string[];
  deleted: string[];
  safetyCheckpointId?: string;
} {
  const root = fs.realpathSync(workspaceRoot);
  const state = readRuntimeState(root);
  if (state.lastEditCheckpointId && checkpointManager.hasCheckpoint(root, state.lastEditCheckpointId)) {
    const res = checkpointManager.rollback(root, state.lastEditCheckpointId);
    writeRuntimeState(root, { lastEditCheckpointId: null });
    return { method: "claude-edit-checkpoint", ...res };
  }

  const snap = collectGitDiff(root);
  if (!snap.isGitRepo) {
    throw new Error("롤백할 체크포인트가 없고 Git 저장소도 아니어서 기준선을 복원할 수 없습니다.");
  }
  if (snap.changedFiles.length === 0) {
    return { method: "git-baseline", restored: [], deleted: [] };
  }
  const safetyCheckpointId = `rollback-safety-${Date.now()}`;
  checkpointManager.createCheckpoint(
    root,
    safetyCheckpointId,
    snap.changedFiles.map((c) => c.path)
  );
  const restored: string[] = [];
  const deleted: string[] = [];
  for (const c of snap.changedFiles) {
    const full = path.join(root, c.path);
    const headBuf = c.status === "added" || c.status === "untracked" ? null : readHeadFileBuffer(root, c.path);
    if (headBuf) {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, headBuf);
      restored.push(c.path);
    } else if (fs.existsSync(full)) {
      fs.unlinkSync(full);
      deleted.push(c.path);
    }
  }
  return { method: "git-baseline", restored, deleted, safetyCheckpointId };
}
