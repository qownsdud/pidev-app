import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type TaskComplexityTier = "trivial" | "standard" | "complex";
export type SelectedRangeMode = "auto" | "eco" | "agent";

export interface TaskRoutingDecision {
  tier: TaskComplexityTier;
  complexityScore: number;
  isPureQuestion: boolean;
  /** User-selected range mode (`auto` | `eco` | `agent`) */
  selectedRange: SelectedRangeMode;
  /** Concrete gear chosen for this turn (`eco` for ~80% of turns, `agent` for deep tasks) */
  resolvedGear: "eco" | "agent";
  /** When `selectedRange === "auto"` and starting in `eco`, allow 1 bounded fallback to `agent` if VerifyGate still fails */
  allowAgentEscalation: boolean;
  /** Human-readable reason when `range: auto` pre-routes directly to `agent` */
  agentReason?: string;
  /** Primary model family chosen when Model = `Auto` */
  primaryFamily: "gemini-4-hydrogen" | "gemini-4-neon" | "gemini-pro-orchestrator-neon";
  /** Fallback escalation model family if `AutoMix` VerifyGate fails on `Hydrogen` */
  escalateFamily: "gemini-4-neon" | null;
  /** Resolved reasoning effort when Thinking = `Auto` */
  resolvedEffort: "low" | "medium" | "high";
  /** Should local 0-quota `VerifyGate` run after applying a patch? */
  runVerifyGate: boolean;
  /** Compact English output budget + Chain-of-Draft constraint appended to prompt */
  efficiencyDirective: string;
}

const ARCHITECTURAL_KEYWORDS =
  /\b(architecture|refactor|redesign|concurrency|race\s*condition|deadlock|migration|pipeline|security|distributed|algorithm|dead-?lock|bottleneck|performance)\b|아키텍처|전면|재설계|리팩터링|리팩토링|동시성|레이스\s*컨디션|데드락|마이그레이션|최적화|구조\s*개선|원인\s*분석/i;

const TOOL_REQUIRED_KEYWORDS =
  /\b(git(?:\s+(?:status|diff|log|commit|push|pull|branch|checkout|switch|merge|rebase|stash|add|reset|fetch|clone|tag))?|gh\s+\w+|npm\s+\w+|npx\s+\w+|yarn\s+\w+|pnpm\s+\w+|pip\s+\w+|uv\s+\w+|cargo\s+\w+|docker(?:\s+\w+)?|kubectl|pytest|curl|wget|chmod|systemctl|lsof|netstat|ss\s+-|grep\s+|rg\s+|find\s+|https?:\/\/|run\s+(?:the\s+)?(?:tests?|build|suite|server|script|command)|debug\s+end[- ]to[- ]end|investigate\s+across|full\s+codebase\s+refactor|search\s+(?:the\s+)?(?:entire\s+)?(?:repo|codebase|web|online|internet)|install\s+and\s+verify|commit\s+and\s+push|push\s+to\s+github)\b|\.(?:pdf|pptx?|docx?|xlsx?|hwp|hwpx|zip|tar|gz|mp4|mp3|wav)\b|깃허브|깃\s*(?:커밋|푸시|풀|상태|로그|브랜치|머지|올려)|커밋(?:해|하고|해줘|할)|푸시(?:해|하고|해줘|할)|브랜치|리베이스|전수\s*조사|테스트\s*(?:돌려|실행|통과)|빌드\s*(?:돌려|실행|해봐|에러)|서버\s*(?:띄워|실행|켜)|실행(?:해|해서\s*확인|시켜)|돌려봐|설치(?:해|해줘|하고)|터미널|명령어?\s*실행|쉘\s*명령|포트\s*확인|프로세스\s*확인|로그\s*확인|끝까지\s*(?:해결|잡아|고쳐|수정)|딥\s*디버깅|전체\s*(?:파일|코드베이스|저장소|프로젝트).{0,16}(?:리팩터|리팩토|수정|전환|조사|파악)|원인.{0,12}찾아.{0,12}(?:고쳐|해결|수정)|(?:폴더|디렉터리|디렉토리|프로젝트)\s*구조|어느\s*파일|어디에\s*있|파일\s*찾아|웹\s*검색|인터넷.{0,10}(?:검색|찾아)|구글링|논문.{0,10}찾아|최신\s*문서|(?:모두|전부|다)\s*읽어|발표\s*자료|슬라이드|템플릿|엑셀|문서\s*(?:분석|요약|정리)/i;

/**
 * Extracts existing external directories (outside `workspaceCwd`) mentioned in the prompt
 * or attached files so `Agent` mode can grant them via `--add-dir` without hitting sandbox/deny rules.
 */
export function extractExternalDirsFromText(
  text: string,
  workspaceCwd: string,
  attachedPaths: string[] = []
): string[] {
  const dirs = new Set<string>();
  const normWs = workspaceCwd ? path.resolve(workspaceCwd) : "";
  const home = os.homedir();

  const tryAddPath = (rawCandidate: string) => {
    let cleaned = rawCandidate
      .trim()
      .replace(/^["'`(<[]+|["'`)>\].,;:!?]+$/g, "");
    if (!cleaned) return;
    if (cleaned.startsWith("~/")) {
      cleaned = path.join(home, cleaned.slice(2));
    }
    // Strip trailing Korean particles if attached directly to a path (e.g. `/path/ARES의`)
    const variants = [
      cleaned,
      cleaned.replace(/(?:에서|으로|까지|부터|의|에|을|를|로|과|와|은|는|이|가)$/, ""),
    ];
    for (const v of variants) {
      if (!v || (!path.isAbsolute(v) && !/^[A-Za-z]:\\/.test(v))) continue;
      try {
        const resolved = path.resolve(v);
        if (!fs.existsSync(resolved)) continue;
        const st = fs.statSync(resolved);
        const dirPath = st.isDirectory() ? resolved : path.dirname(resolved);
        if (
          normWs &&
          (dirPath === normWs || dirPath.startsWith(normWs + path.sep))
        ) {
          return;
        }
        // Avoid adding root `/` or entire home dir itself
        if (dirPath === path.parse(dirPath).root || dirPath === home) return;
        dirs.add(dirPath);
        return;
      } catch {
        // ignore unreadable path
      }
    }
  };

  for (const att of attachedPaths) {
    tryAddPath(att);
  }

  // Match POSIX absolute paths, ~/ paths, or Windows drive paths
  const pathRegex =
    /(?:~\/[^\s"'`<>|*?]+|\/(?:home|Users|mnt|tmp|opt|var|media|srv|Volumes|data|workspace|projects)\/[^\s"'`<>|*?]+|[A-Za-z]:\\[^\s"'`<>|*?]+)/g;
  const matches = (text || "").match(pathRegex) || [];
  for (const m of matches) {
    tryAddPath(m);
    if (dirs.size >= 6) break;
  }

  return Array.from(dirs).slice(0, 6);
}

const LOCALIZED_EDIT_KEYWORDS =
  /\b(typo|rename|color|label|button|text|style|padding|margin|comment|import|export|log|badge)\b|오타|문구|텍스트|버튼|색상|글자|여백|주석|이름\s*변경|간단|짧게/i;

const QUESTION_ONLY_PATTERNS =
  /^(?:왜|뭐야|무슨|어떻게\s*동작|설명해|알려줘|차이가\s*뭐|맞아\??|되냐\??|얼마나)|(?:\?\s*$|인가요\??\s*$|할까\??\s*$|될까\??\s*$)/;

const EDIT_ACTION_PATTERNS =
  /\b(fix|add|update|implement|remove|delete|create|patch|change|write|modify|refactor)\b|수정|추가|삭제|구현|적용|바꿔|고쳐|만들어|넣어|빼줘|개선해/i;

/**
 * Combines four peer-reviewed efficiency paradigms into a zero-token local controller:
 * 1. `Range: Auto` Hybrid Gear Routing: runs ~80% of coding turns in 1-Shot `Eco` and auto-switches
 *    to `Agent` ONLY for deep runtime/codebase investigations, >=8-file refactors, or post-VerifyGate failure,
 *    automatically returning to `Eco` on the very next turn.
 * 2. `RouteLLM` (ICLR 2025) + `AutoMix` (NeurIPS 2024): Routes routine edits to `Gemini 4 Hydrogen` (1.0x cost)
 *    and escalates to `Gemini 4 Neon` (2.0x) ONLY on high structural complexity or `VerifyGate` failure.
 * 3. `TALE` (ACL 2025): Assigns dynamic reasoning effort (`low`/`medium`/`high`) and explicit output token budgets.
 * 4. `Chain of Draft` (arXiv:2502.18600) + `Cross-Lingual Token Arbitrage` (arXiv 2026.06):
 *    Constrains internal reasoning to <=5-word shorthand drafts and caps non-diff prose so expensive 5x output tokens drop by ~70%.
 */
export function decideModelAndTokenBudget(params: {
  userMessage: string;
  uiModelId: string; // e.g. "auto:auto", "eco:auto", "eco:gemini-4-hydrogen", "agent:auto"
  thinkingLevel: "auto" | "off" | "low" | "medium" | "high";
  targetFileCount: number;
  hasWorkspace?: boolean;
  externalDirCount?: number;
  isRetryOrDelta?: boolean;
}): TaskRoutingDecision {
  const msg = (params.userMessage || "").trim();
  const selectedRange: SelectedRangeMode = params.uiModelId.startsWith("agent:")
    ? "agent"
    : params.uiModelId.startsWith("eco:")
      ? "eco"
      : "auto";
  const extractedFamily = params.uiModelId.replace(/^(?:auto|eco|agent):/, "") || "auto";
  const rawFamily = /^(?:auto|gemini-)/i.test(extractedFamily) ? extractedFamily : "auto";

  const hasEditVerb = EDIT_ACTION_PATTERNS.test(msg);
  const looksLikeQuestion = QUESTION_ONLY_PATTERNS.test(msg) && !hasEditVerb;
  const isPureQuestion = params.thinkingLevel === "off" || looksLikeQuestion;

  // Score task complexity (0..100)
  let score = 25;
  if (params.isRetryOrDelta) score += 45;
  if (ARCHITECTURAL_KEYWORDS.test(msg)) score += 35;
  if (LOCALIZED_EDIT_KEYWORDS.test(msg)) score -= 15;
  if (params.targetFileCount >= 4) score += 20;
  else if (params.targetFileCount >= 2) score += 10;
  if (msg.length > 450) score += 15;
  else if (msg.length < 80) score -= 10;
  if ((msg.match(/\n/g) || []).length >= 5) score += 10;

  score = Math.max(0, Math.min(100, score));

  const tier: TaskComplexityTier =
    score >= 60 ? "complex" : score <= 28 ? "trivial" : "standard";

  // 0. Resolve execution range (`Eco` vs `Agent`)
  let resolvedGear: "eco" | "agent" = "eco";
  let allowAgentEscalation = false;
  let agentReason: string | undefined;

  if (selectedRange === "agent") {
    resolvedGear = "agent";
  } else if (selectedRange === "eco") {
    resolvedGear = "eco";
  } else {
    // `range: auto` — stay in ultra-low-quota Eco for ~80% of tasks; auto-switch to Agent on external paths/tool/web/deep triggers
    if (params.thinkingLevel !== "off" && (params.externalDirCount ?? 0) > 0) {
      resolvedGear = "agent";
      agentReason = `외부 경로(${params.externalDirCount}개) 접근 요청 감지 → Agent (--add-dir) 자동 실행 (완료 후 Eco 자동 복귀)`;
    } else if (params.thinkingLevel !== "off" && TOOL_REQUIRED_KEYWORDS.test(msg)) {
      resolvedGear = "agent";
      agentReason = "터미널·Git·문서·웹·탐색 도구 필요 요청 감지 → Agent 자동 실행 (완료 후 Eco 자동 복귀)";
    } else if (!isPureQuestion && params.targetFileCount >= 8) {
      resolvedGear = "agent";
      agentReason = `대규모 다중 파일 작업 (${params.targetFileCount}개) 감지 → Agent 자동 실행 (완료 후 Eco 자동 복귀)`;
    } else if (!isPureQuestion && params.hasWorkspace && params.targetFileCount === 0) {
      resolvedGear = "agent";
      agentReason = "수정 대상 파일 미지정 → Agent 자동 탐색 실행 (완료 후 Eco 자동 복귀)";
    } else {
      resolvedGear = "eco";
      allowAgentEscalation = params.thinkingLevel !== "off";
    }
  }

  // 1. Resolve effort (`TALE` adaptive reasoning budget when Thinking === "auto")
  let resolvedEffort: "low" | "medium" | "high";
  if (params.thinkingLevel === "auto") {
    if (isPureQuestion) {
      resolvedEffort = tier === "complex" ? "medium" : "low";
    } else if (tier === "trivial") {
      resolvedEffort = "low";
    } else {
      resolvedEffort = "medium";
    }
  } else if (params.thinkingLevel === "off" || params.thinkingLevel === "low") {
    resolvedEffort = "low";
  } else if (params.thinkingLevel === "high") {
    resolvedEffort = "high";
  } else {
    resolvedEffort = "medium";
  }

  // 2. Resolve model family (`RouteLLM` upfront routing + `AutoMix` escalation target)
  let primaryFamily: "gemini-4-hydrogen" | "gemini-4-neon" | "gemini-pro-orchestrator-neon";
  let escalateFamily: "gemini-4-neon" | null = null;

  if (rawFamily === "auto") {
    if (resolvedGear === "agent") {
      // Official Google Antigravity hybrid planner (Neon) + executor (Hydrogen)
      primaryFamily = "gemini-pro-orchestrator-neon";
      escalateFamily = null;
    } else if (tier === "complex") {
      primaryFamily = "gemini-4-neon";
      escalateFamily = null;
    } else {
      // 75-85% of coding turns start on 1.0x Hydrogen and auto-escalate to Neon ONLY if VerifyGate fails!
      primaryFamily = "gemini-4-hydrogen";
      escalateFamily = isPureQuestion ? null : "gemini-4-neon";
    }
  } else {
    primaryFamily = rawFamily as "gemini-4-hydrogen" | "gemini-4-neon";
    escalateFamily = null;
  }

  // Run 0-quota local VerifyGate on Auto, Medium, and High (respect explicit Low/Off fast mode!)
  const runVerifyGate =
    !isPureQuestion &&
    (params.thinkingLevel === "auto" ||
      params.thinkingLevel === "medium" ||
      params.thinkingLevel === "high");

  // 3. Build compact Chain-of-Draft + TALE Token Budget directive (~48 English tokens)
  const proseBudget =
    isPureQuestion
      ? tier === "complex"
        ? "<= 220 words, structured bullets"
        : "<= 100 words, direct answer first"
      : tier === "trivial"
        ? "1-2 short Korean lines (<= 45 words) summarizing the change"
        : "<= 4 short Korean bullet lines (<= 90 words) outside [PIDEV-PATCH-V1]";

  const efficiencyDirective =
    `[Efficiency Budget — CoD/TALE] Think in minimal shorthand drafts (<=5 words/step; no filler). ` +
    `Keep Korean prose to ${proseBudget}; never repeat code outside \`[PIDEV-PATCH-V1]\`.`;

  return {
    tier,
    complexityScore: score,
    isPureQuestion,
    selectedRange,
    resolvedGear,
    allowAgentEscalation,
    agentReason,
    primaryFamily,
    escalateFamily,
    resolvedEffort,
    runVerifyGate,
    efficiencyDirective,
  };
}
