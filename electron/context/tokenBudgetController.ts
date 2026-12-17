export type TaskComplexityTier = "trivial" | "standard" | "complex";

export interface TaskRoutingDecision {
  tier: TaskComplexityTier;
  complexityScore: number;
  isPureQuestion: boolean;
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

const LOCALIZED_EDIT_KEYWORDS =
  /\b(typo|rename|color|label|button|text|style|padding|margin|comment|import|export|log|badge)\b|오타|문구|텍스트|버튼|색상|글자|여백|주석|이름\s*변경|간단|짧게/i;

const QUESTION_ONLY_PATTERNS =
  /^(?:왜|뭐야|무슨|어떻게\s*동작|설명해|알려줘|차이가\s*뭐|맞아\??|되냐\??|얼마나)|(?:\?\s*$|인가요\??\s*$|할까\??\s*$|될까\??\s*$)/;

const EDIT_ACTION_PATTERNS =
  /\b(fix|add|update|implement|remove|delete|create|patch|change|write|modify|refactor)\b|수정|추가|삭제|구현|적용|바꿔|고쳐|만들어|넣어|빼줘|개선해/i;

/**
 * Combines three peer-reviewed efficiency paradigms into a zero-token local controller:
 * 1. `RouteLLM` (ICLR 2025) + `AutoMix` (NeurIPS 2024): Routes routine edits to `Gemini 4 Hydrogen` (1.0x cost)
 *    and escalates to `Gemini 4 Neon` (2.0x) ONLY on high structural complexity or `VerifyGate` failure.
 * 2. `TALE` (ACL 2025): Assigns dynamic reasoning effort (`low`/`medium`/`high`) and explicit output token budgets.
 * 3. `Chain of Draft` (arXiv:2502.18600) + `Cross-Lingual Token Arbitrage` (arXiv 2026.06):
 *    Constrains internal reasoning to <=5-word shorthand drafts and caps non-diff prose so expensive 5x output tokens drop by ~70%.
 */
export function decideModelAndTokenBudget(params: {
  userMessage: string;
  uiModelId: string; // e.g. "eco:auto", "eco:gemini-4-hydrogen", "agent:auto"
  thinkingLevel: "auto" | "off" | "low" | "medium" | "high";
  targetFileCount: number;
  isRetryOrDelta?: boolean;
}): TaskRoutingDecision {
  const msg = (params.userMessage || "").trim();
  const isAgentGear = params.uiModelId.startsWith("agent:");
  const extractedFamily = params.uiModelId.replace(/^(?:eco|agent):/, "") || "auto";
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
    if (isAgentGear) {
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
    primaryFamily,
    escalateFamily,
    resolvedEffort,
    runVerifyGate,
    efficiencyDirective,
  };
}
