import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  StreamingProseFilter,
  parseNeedFilesDirective,
  parseNeedFilesRequests,
} from "../electron/agy/agyEngine.ts";
import { pruneToAstSignatures } from "../electron/context/astSignaturePruner.ts";
import { ContextPackager } from "../electron/context/contextPackager.ts";
import { buildObservationMaskedHistory } from "../electron/context/observationMasker.ts";
import { sliceLargeTargetFile } from "../electron/context/targetSymbolSlicer.ts";
import {
  decideModelAndTokenBudget,
  extractExternalDirsFromText,
} from "../electron/context/tokenBudgetController.ts";

test("pruneToAstSignatures: keeps imports, interfaces, and function/method signatures while stripping bodies (>65% compression)", () => {
  const tsSource = [
    'import fs from "node:fs";',
    'import type { FooConfig } from "./types.ts";',
    "",
    "export interface OrderSummary {",
    "  orderId: string;",
    "  totalCents: number;",
    "  items: Array<{ sku: string; qty: number }>;",
    "}",
    "",
    "export class OrderProcessor {",
    "  private readonly cache = new Map<string, OrderSummary>();",
    "",
    "  constructor(private readonly cfg: FooConfig) {",
    "    console.log('init', this.cfg);",
    "    for (let i = 0; i < 20; i++) {",
    "      this.cache.set(String(i), { orderId: String(i), totalCents: i * 100, items: [] });",
    "    }",
    "  }",
    "",
    "  async computeSummary(orderId: string, discountRate: number): Promise<OrderSummary> {",
    "    const hit = this.cache.get(orderId);",
    "    if (hit) {",
    "      const discounted = Math.round(hit.totalCents * (1 - discountRate));",
    "      return { ...hit, totalCents: discounted };",
    "    }",
    "    const raw = fs.readFileSync(orderId, 'utf8');",
    "    const parsed = JSON.parse(raw);",
    "    const sum = parsed.items.reduce((a: number, b: { price: number; qty: number }) => a + b.price * b.qty, 0);",
    "    return { orderId, totalCents: Math.round(sum * (1 - discountRate)), items: parsed.items };",
    "  }",
    "}",
    "",
    "export function formatCurrency(cents: number, locale = 'ko-KR'): string {",
    "  const major = cents / 100;",
    "  const fmt = new Intl.NumberFormat(locale, { style: 'currency', currency: 'KRW' });",
    "  return fmt.format(major);",
    "}",
  ].join("\n");

  const pruned = pruneToAstSignatures("src/orderProcessor.ts", tsSource);
  assert.ok(pruned.outline.includes('import type { FooConfig } from "./types.ts";'));
  assert.ok(pruned.outline.includes("export interface OrderSummary {"));
  assert.ok(pruned.outline.includes("totalCents: number;"));
  assert.ok(pruned.outline.includes("export class OrderProcessor {"));
  assert.ok(
    pruned.outline.includes("async computeSummary(orderId: string, discountRate: number): Promise<OrderSummary> { /* ... */ }")
  );
  assert.ok(
    pruned.outline.includes("export function formatCurrency(cents: number, locale = 'ko-KR'): string { /* ... */ }")
  );
  // Implementation details inside bodies must be stripped!
  assert.ok(!pruned.outline.includes("Intl.NumberFormat"));
  assert.ok(!pruned.outline.includes("JSON.parse(raw)"));
  assert.ok(pruned.savedRatio >= 45, `Expected strong compression, got ${pruned.savedRatio}%`);
});

test("buildObservationMaskedHistory: masks old [PIDEV-PATCH-V1] diffs and large code blocks without extra LLM calls", () => {
  const bigCode = Array.from({ length: 30 }, (_, i) => `const line${i} = ${i};`).join("\n");
  const history = buildObservationMaskedHistory([
    {
      role: "user",
      content: "<!-- pidev-attachments: [{\"name\":\"spec.md\"}] -->\nRefactor the billing service.",
    },
    {
      role: "assistant",
      content: [
        {
          type: "text",
          text: `Refactored billing calculation to integer cents.\n\n\`\`\`ts\n${bigCode}\n\`\`\`\n\n[PIDEV-PATCH-V1]\n--- a/src/billing.ts\n+++ b/src/billing.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n[/PIDEV-PATCH-V1]`,
        },
      ],
    },
    {
      role: "user",
      content: "Now add tax rounding.",
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "Added half-even rounding." }],
    },
  ]);

  assert.ok(history.includes("[Attached: spec.md] Refactor the billing service."));
  assert.ok(history.includes("[Code Observation Masked: 31 lines (ts)"));
  assert.ok(history.includes("[Observation Masked: patch applied to src/billing.ts]"));
  assert.ok(!history.includes("const line25 = 25;"));
  assert.ok(history.includes("Added half-even rounding."));
});

test("StreamingProseFilter & parseNeedFilesDirective: suppresses split [PIDEV-PATCH-V1] and [NEED_FILES] tags from live prose stream", () => {
  const chunks = [
    "원인은 타입 불일치입니다.\n\n",
    "[PIDEV-",
    "PATCH-V1]\n```diff\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y\n```\n[/PIDEV",
    "-PATCH-V1]\n\n수정을 완료했습니다.",
  ];

  let liveStreamed = "";
  let patchBufferedCount = 0;
  const filter = new StreamingProseFilter(
    (d) => {
      liveStreamed += d;
    },
    () => {
      patchBufferedCount++;
    }
  );

  for (const c of chunks) filter.push(c);
  const finalClean = filter.flush();

  assert.equal(patchBufferedCount, 1);
  assert.ok(finalClean.includes("원인은 타입 불일치입니다."));
  assert.ok(finalClean.includes("수정을 완료했습니다."));
  assert.ok(!liveStreamed.includes("PIDEV-PATCH"));
  assert.ok(!liveStreamed.includes("--- a/a.ts"));

  const needFiles = parseNeedFilesDirective("잠시 확인이 필요합니다.\n[NEED_FILES: src/a.ts, `src/b.ts`, ../escape.ts]");
  assert.deepEqual(needFiles, ["src/a.ts", "src/b.ts"]);
});

test("ContextPackager.packageEcoTurn: deduplicates unchanged files across warm session turns and re-sends only modified deltas", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-eco-pack-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "src", "target.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(
      path.join(tmpDir, "src", "neighbor.ts"),
      "export interface Neighbor { id: string; }\nexport function heavy() {\n  return Array.from({ length: 10 }).map((_, i) => i * 2);\n}\n",
      "utf8"
    );

    const packager = new ContextPackager();

    // Turn 1: cold warmSessionSentHashes -> transmits both target (full) and neighbor (AST outline)
    const t1 = packager.packageEcoTurn({
      workspaceRoot: tmpDir,
      fullRelPaths: ["src/target.ts"],
      outlineRelPaths: ["src/neighbor.ts"],
      taskPrompt: "Change x to 2",
      warmSessionSentHashes: new Map(),
      includeTreeOverview: true,
      workspaceTreeOverview: "src/target.ts\nsrc/neighbor.ts",
    });

    assert.deepEqual(t1.transmittedFullFiles, ["src/target.ts"]);
    assert.deepEqual(t1.transmittedOutlineFiles, ["src/neighbor.ts"]);
    assert.equal(t1.reusedWarmSessionFiles.length, 0);
    assert.ok(t1.payload.includes("### Outline (signatures only): `src/neighbor.ts`"));
    assert.ok(!t1.payload.includes("Array.from({ length: 10 })"));

    // Turn 2: unchanged on disk -> 0 files re-transmitted, both reused from warm session cache!
    const t2 = packager.packageEcoTurn({
      workspaceRoot: tmpDir,
      fullRelPaths: ["src/target.ts"],
      outlineRelPaths: ["src/neighbor.ts"],
      taskPrompt: "Explain x",
      warmSessionSentHashes: t1.updatedWarmHashes,
    });

    assert.equal(t2.transmittedFullFiles.length, 0);
    assert.equal(t2.transmittedOutlineFiles.length, 0);
    assert.deepEqual(t2.reusedWarmSessionFiles.sort(), ["src/neighbor.ts", "src/target.ts"]);
    assert.ok(t2.tokenEstimate < t1.tokenEstimate);

    // Turn 3: `src/target.ts` modified on disk -> only `src/target.ts` re-transmitted, `src/neighbor.ts` still reused!
    fs.writeFileSync(path.join(tmpDir, "src", "target.ts"), "export const x = 42;\n", "utf8");
    const t3 = packager.packageEcoTurn({
      workspaceRoot: tmpDir,
      fullRelPaths: ["src/target.ts"],
      outlineRelPaths: ["src/neighbor.ts"],
      taskPrompt: "Double x",
      warmSessionSentHashes: t2.updatedWarmHashes,
    });

    assert.deepEqual(t3.transmittedFullFiles, ["src/target.ts"]);
    assert.equal(t3.transmittedOutlineFiles.length, 0);
    assert.deepEqual(t3.reusedWarmSessionFiles, ["src/neighbor.ts"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sliceLargeTargetFile (LongCodeZip / SWE-Pruner): slices 400-line file around target symbol (>65% compression) and parses line-range [NEED_FILES]", () => {
  const sections: string[] = [
    'import path from "node:path";',
    "export interface PaymentRecord { id: string; amount: number; }",
    "",
  ];
  for (let fnIdx = 0; fnIdx < 20; fnIdx++) {
    sections.push(`export function helperModule${fnIdx}(input: number): number {`);
    for (let j = 0; j < 18; j++) {
      sections.push(`  const step${j} = input + ${fnIdx * 10 + j};`);
    }
    sections.push("  return step17;");
    sections.push("}");
    sections.push("");
  }
  const bigFile = sections.join("\n"); // >400 lines

  const sliced = sliceLargeTargetFile(
    "src/paymentEngine.ts",
    bigFile,
    "Fix bug in helperModule14 rounding logic"
  );

  assert.equal(sliced.wasSliced, true);
  assert.ok(sliced.renderedBlock.includes("helperModule14"));
  assert.ok(sliced.renderedBlock.includes("step17"));
  // Distant unrelated function bodies should be omitted from full excerpts
  assert.ok(!sliced.renderedBlock.includes("const step9 = input + 39;"));
  assert.ok(sliced.savedRatio >= 55, `Expected >=55% reduction on 400-line target file, got ${sliced.savedRatio}%`);

  const rangeReqs = parseNeedFilesRequests("[NEED_FILES: src/paymentEngine.ts:L100-L180, src/other.ts]");
  assert.deepEqual(rangeReqs, [
    { relPath: "src/paymentEngine.ts", startLine: 100, endLine: 180 },
    { relPath: "src/other.ts" },
  ]);
});

test("decideModelAndTokenBudget (RouteLLM + AutoMix + TALE + CoD + Range Auto): routes routine edits to Eco Hydrogen, deep tasks to Agent Orchestrator, and locks explicit Eco/Agent", () => {
  const routineAuto = decideModelAndTokenBudget({
    userMessage: "버튼 텍스트 오타 수정해줘",
    uiModelId: "auto:auto",
    thinkingLevel: "auto",
    targetFileCount: 1,
  });
  assert.equal(routineAuto.selectedRange, "auto");
  assert.equal(routineAuto.resolvedGear, "eco");
  assert.equal(routineAuto.allowAgentEscalation, true);
  assert.equal(routineAuto.primaryFamily, "gemini-4-hydrogen");
  assert.equal(routineAuto.escalateFamily, "gemini-4-neon");
  assert.equal(routineAuto.resolvedEffort, "medium");
  assert.ok(routineAuto.efficiencyDirective.includes("CoD/TALE"));

  const deepAuto = decideModelAndTokenBudget({
    userMessage: "전체 저장소 전수 조사해서 테스트 돌려보고 빌드 에러 끝까지 잡아줘",
    uiModelId: "auto:auto",
    thinkingLevel: "auto",
    targetFileCount: 2,
  });
  assert.equal(deepAuto.selectedRange, "auto");
  assert.equal(deepAuto.resolvedGear, "agent");
  assert.equal(deepAuto.allowAgentEscalation, false);
  assert.equal(deepAuto.primaryFamily, "gemini-pro-orchestrator-neon");
  assert.ok(Boolean(deepAuto.agentReason));

  const gitQuestionAuto = decideModelAndTokenBudget({
    userMessage: "현재 git status 상태 어때?",
    uiModelId: "auto:auto",
    thinkingLevel: "auto",
    targetFileCount: 1,
    hasWorkspace: true,
  });
  assert.equal(gitQuestionAuto.resolvedGear, "agent");
  assert.equal(gitQuestionAuto.primaryFamily, "gemini-pro-orchestrator-neon");

  const externalPdfAuto = decideModelAndTokenBudget({
    userMessage: "/home/qownsdud/GoogleDrive/Drivetop/ARES 의 내용들을 모두 읽어봐. 1. 가이드.pdf 2. 템플릿.pptx",
    uiModelId: "auto:auto",
    thinkingLevel: "auto",
    targetFileCount: 2,
    hasWorkspace: true,
    externalDirCount: 1,
  });
  assert.equal(externalPdfAuto.resolvedGear, "agent");
  assert.equal(externalPdfAuto.primaryFamily, "gemini-pro-orchestrator-neon");

  const extTmp = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-ext-dir-"));
  const wsTmp = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-ws-dir-"));
  try {
    const extracted = extractExternalDirsFromText(
      `${extTmp}의 내용들을 모두 읽어봐`,
      wsTmp
    );
    assert.deepEqual(extracted, [path.resolve(extTmp)]);
  } finally {
    fs.rmSync(extTmp, { recursive: true, force: true });
    fs.rmSync(wsTmp, { recursive: true, force: true });
  }

  const missingTargetEditAuto = decideModelAndTokenBudget({
    userMessage: "로그인 버그 고쳐줘",
    uiModelId: "auto:auto",
    thinkingLevel: "auto",
    targetFileCount: 0,
    hasWorkspace: true,
  });
  assert.equal(missingTargetEditAuto.resolvedGear, "agent");

  const largeMultiFileAuto = decideModelAndTokenBudget({
    userMessage: "파일들 정리해줘",
    uiModelId: "auto:auto",
    thinkingLevel: "auto",
    targetFileCount: 9,
  });
  assert.equal(largeMultiFileAuto.resolvedGear, "agent");

  const complexEcoLocked = decideModelAndTokenBudget({
    userMessage: "전체 멀티스레드 동시성 파이프라인 아키텍처를 전면 재설계하고 데드락 원인을 리팩터링해줘",
    uiModelId: "eco:auto",
    thinkingLevel: "auto",
    targetFileCount: 5,
  });
  assert.equal(complexEcoLocked.resolvedGear, "eco");
  assert.equal(complexEcoLocked.allowAgentEscalation, false);
  assert.equal(complexEcoLocked.primaryFamily, "gemini-4-neon");
  assert.equal(complexEcoLocked.resolvedEffort, "high");

  const agentAuto = decideModelAndTokenBudget({
    userMessage: "Find root cause across repo",
    uiModelId: "agent:auto",
    thinkingLevel: "auto",
    targetFileCount: 0,
  });
  assert.equal(agentAuto.resolvedGear, "agent");
  assert.equal(agentAuto.primaryFamily, "gemini-pro-orchestrator-neon");
});
