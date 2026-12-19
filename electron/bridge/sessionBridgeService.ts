import crypto from "node:crypto";
import fs from "node:fs";
import type { IsolatedAgyRunner } from "../auditor/agyFallbackAuditor.ts";
import {
  type ConversationEntry,
  loadCompatStore,
  readSessionMessages,
} from "../compat/conversationStore.ts";
import { selectEcoContextPlan } from "../context/autoContextSelector.ts";
import { ContextPackager } from "../context/contextPackager.ts";
import { buildObservationMaskedHistory } from "../context/observationMasker.ts";
import type { HostGatewayManager } from "../daemon/hostGateway.ts";
import { getPaths } from "../shared/paths.ts";

export const BRIDGE_MARKER_PREFIX = "<!--pidev:bridge=";

export interface BridgeTargetSession {
  sessionId: string; // "local:<convId>" or "<hostId>:<convId>"
  hostId: string; // "local" or paired remote host id
  hostLabel: string;
  conversationId: string;
  title: string;
  projectName: string | null;
  projectPath?: string | null;
  scopePath?: string | null;
  cwd: string;
  online: true;
  latencyMs: number;
}

export interface BridgeRequestPacket {
  bridgeVersion: 1;
  bridgeId: string;
  fromSessionId: string;
  fromLabel?: string;
  targetSessionId: string;
  question: string;
  codeHint?: string;
  roundIndex: number;
  allowPingPong: boolean;
  maxRounds: number;
  /** Strictly enforced `hopLimit = 1`: target B cannot forward or chain to a 3rd session C. */
  hopDepth: number;
}

export interface BridgeResponsePacket {
  answer: string;
  status: "RESOLVED" | "NEED_CLARIFICATION";
  followUpQuestion?: string;
  codeHint?: string;
}

export interface BridgeRoundRecord {
  round: number;
  questionFromA: string;
  answerFromB: string;
  statusFromB: "RESOLVED" | "NEED_CLARIFICATION";
  followUpFromB?: string;
}

export interface BridgeConsultationResult {
  bridgeId: string;
  fromSessionId: string;
  targetSessionId: string;
  targetTitle: string;
  allowPingPong: boolean;
  maxRounds: number;
  roundsExecuted: number;
  finalStatus: "RESOLVED" | "MAX_ROUNDS_SUMMARY" | "ABORTED";
  finalSummary: string;
  rounds: BridgeRoundRecord[];
  durationMs: number;
  timelineMarkdown: string;
}

interface ActiveBridgeLoopState {
  bridgeId: string;
  fromConversationId: string;
  pingPongEnabled: boolean;
  aborted: boolean;
}

export class HopLimitExceededError extends Error {
  readonly statusCode = 403;
  constructor(msg = "제3 세션 연쇄 전파 차단(hopLimit = 1): 브리지 수신 세션은 다른 세션을 연쇄 호출할 수 없습니다.") {
    super(msg);
    this.name = "HopLimitExceededError";
  }
}

export function buildBridgeTimelineMessage(meta: {
  bridgeId: string;
  targetSessionId: string;
  targetTitle: string;
  roundsExecuted: number;
  finalStatus: string;
  finalSummary: string;
  rounds: BridgeRoundRecord[];
  durationMs: number;
}): string {
  const encoded = Buffer.from(JSON.stringify(meta), "utf8").toString("base64");
  const firstLineSummary = meta.finalSummary.replace(/\r?\n+/g, " ").slice(0, 220);
  const roundSuffix = meta.roundsExecuted > 1 ? ` (${meta.roundsExecuted} rounds)` : "";
  return `${BRIDGE_MARKER_PREFIX}${encoded}-->\n**[Queried ${meta.targetTitle}${roundSuffix}]** (${meta.finalStatus})\n\n${firstLineSummary}`;
}

function parseJsonResponsePacket(
  rawText: string,
  allowPingPong: boolean
): BridgeResponsePacket {
  const trimmed = String(rawText || "").trim();
  const fenced = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)```/i)?.[1]?.trim();
  const startIdx = trimmed.indexOf("{");
  const endIdx = trimmed.lastIndexOf("}");
  const candidates = [
    trimmed,
    fenced,
    startIdx !== -1 && endIdx > startIdx ? trimmed.slice(startIdx, endIdx + 1) : null,
  ].filter(Boolean) as string[];

  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand) as Record<string, unknown>;
      if (typeof obj.answer === "string" && obj.answer.trim()) {
        const rawStatus = String(obj.status || "RESOLVED").toUpperCase();
        const wantsClarification =
          allowPingPong &&
          rawStatus === "NEED_CLARIFICATION" &&
          typeof obj.followUpQuestion === "string" &&
          obj.followUpQuestion.trim().length > 0;
        return {
          answer: obj.answer.trim(),
          status: wantsClarification ? "NEED_CLARIFICATION" : "RESOLVED",
          followUpQuestion: wantsClarification
            ? String(obj.followUpQuestion).trim()
            : undefined,
          codeHint: typeof obj.codeHint === "string" ? obj.codeHint.trim() : undefined,
        };
      }
    } catch {
      // fall through to plain text fallback
    }
  }

  return {
    answer: trimmed || "(No response)",
    status: "RESOLVED",
  };
}

export interface SessionBridgeDeps {
  hostGateway: HostGatewayManager;
  agyRunner: IsolatedAgyRunner;
  resolveEcoModelSlug: () => string;
  broadcast: (type: string, data: unknown) => void;
  appendTimelineMessage: (conversationId: string, role: "user" | "assistant", text: string) => void;
}

export class SessionBridgeService {
  private readonly deps: SessionBridgeDeps;
  private readonly packager = new ContextPackager();
  private activeLoops = new Map<string, ActiveBridgeLoopState>();

  constructor(deps: SessionBridgeDeps) {
    this.deps = deps;
  }

  /**
   * Lists ONLY currently live/online open conversations:
   * - Open conversations on this local PC
   * - Open conversations on paired remote `pidevd` PCs responding to a <=1.5s healthcheck.
   * Offline machines and unbooted dual-boot OSes are strictly excluded.
   */
  async listOnlineTargets(opts: {
    excludeConversationId?: string | null;
    healthTimeoutMs?: number;
  } = {}): Promise<BridgeTargetSession[]> {
    const timeoutMs = Math.min(3000, Math.max(300, opts.healthTimeoutMs ?? 1500));
    const localStore = loadCompatStore();
    const projById = new Map(localStore.projects.map((p) => [p.id, p]));

    const targets: BridgeTargetSession[] = [];
    for (const c of localStore.conversations) {
      if (opts.excludeConversationId && c.id === opts.excludeConversationId) continue;
      if (c.cwd && !fs.existsSync(c.cwd)) continue;
      const proj = c.projectId ? projById.get(c.projectId) || null : null;
      targets.push({
        sessionId: `local:${c.id}`,
        hostId: "local",
        hostLabel: "Local",
        conversationId: c.id,
        title: c.title || "Conversation",
        projectName: proj?.name || null,
        projectPath: proj?.path || null,
        scopePath: c.scopePath || null,
        cwd: c.cwd,
        online: true,
        latencyMs: 0,
      });
    }

    const remoteProbes = await this.deps.hostGateway.probeAllHosts(timeoutMs);
    const onlineRemotes = remoteProbes.filter((h) => h.online);

    await Promise.all(
      onlineRemotes.map(async (host) => {
        try {
          const ws = await this.deps.hostGateway.fetchJsonFromRemote<{
            projects?: Array<{ id: string; name: string; path?: string }>;
            conversations?: ConversationEntry[];
          }>(host.id, "/api/workspace", { method: "GET", timeoutMs });
          const rProjById = new Map((ws.projects || []).map((p) => [p.id, p]));
          for (const rc of ws.conversations || []) {
            const rProj = rc.projectId ? rProjById.get(rc.projectId) || null : null;
            targets.push({
              sessionId: `${host.id}:${rc.id}`,
              hostId: host.id,
              hostLabel: host.label,
              conversationId: rc.id,
              title: rc.title || "Remote Conversation",
              projectName: rProj?.name || null,
              projectPath: rProj?.path || null,
              scopePath: rc.scopePath || null,
              cwd: rc.cwd,
              online: true,
              latencyMs: host.latencyMs ?? 0,
            });
          }
        } catch {
          // Remote failed within timeout: exclude cleanly
        }
      })
    );

    return targets;
  }

  private resolveLocalConvAndRoot(convId: string): {
    conv: ConversationEntry;
    workspaceRoot: string | null;
  } {
    const store = loadCompatStore();
    const conv = store.conversations.find((c) => c.id === convId);
    if (!conv) {
      throw new Error(`대상 세션을 찾을 수 없습니다: ${convId}`);
    }
    const proj = conv.projectId
      ? store.projects.find((p) => p.id === conv.projectId) || null
      : null;
    const workspaceRoot = proj
      ? proj.path
      : conv.cwd !== getPaths().emptyWorkspace && fs.existsSync(conv.cwd)
        ? conv.cwd
        : null;
    return { conv, workspaceRoot };
  }

  private async runIsolatedQuotaSavingQuery(params: {
    tag: string;
    conv: ConversationEntry;
    workspaceRoot: string | null;
    questionForSlicing: string;
    taskInstruction: string;
  }): Promise<string> {
    const isolatedId = `bridge-${params.tag}-${crypto.randomUUID()}`;
    const slug = this.deps.resolveEcoModelSlug();
    const prior = readSessionMessages(params.conv.id);
    const maskedSummary =
      prior.length > 0 ? buildObservationMaskedHistory(prior, 3) : "";

    let payload = "";
    if (params.workspaceRoot && fs.existsSync(params.workspaceRoot)) {
      const plan = await selectEcoContextPlan({
        workspaceRoot: params.workspaceRoot,
        scopeCwd: params.conv.cwd,
        focusFilePath: params.conv.isFile ? params.conv.scopePath : null,
        userMessage: params.questionForSlicing,
        attachedFullPaths: [],
        touchedRelPaths: [],
        fullByteBudget: 36_000,
        outlineByteBudget: 16_000,
      });
      const packed = this.packager.packageEcoTurn({
        workspaceRoot: params.workspaceRoot,
        sessionScopeKey: isolatedId,
        fullRelPaths: plan.fullRelPaths,
        outlineRelPaths: plan.outlineRelPaths,
        workspaceTreeOverview: plan.workspaceTreeOverview,
        includeTreeOverview: false,
        includePatchContract: false,
        allowNeedFilesBounce: false,
        userMessageForSlicing: params.questionForSlicing,
        efficiencyDirective:
          "[Session Bridge Budget — CoD/TALE] Reply with minimal, exact interface facts only (<=110 words). Never dump unrelated files.",
        taskPrompt: [maskedSummary, params.taskInstruction].filter(Boolean).join("\n\n"),
      });
      payload = packed.payload;
    } else {
      payload = [
        maskedSummary,
        "[Session Bridge Budget — CoD/TALE] Reply with minimal, exact facts only (<=110 words).",
        params.taskInstruction,
      ]
        .filter(Boolean)
        .join("\n\n");
    }

    try {
      const res = await this.deps.agyRunner.runTurn({
        conversationId: isolatedId,
        gear: "eco",
        modelSlug: slug,
        workspaceCwd: params.conv.cwd,
        prompt: payload,
      });
      if (res.status !== "SUCCESS") {
        throw new Error(res.error || `Bridge agy status: ${res.status}`);
      }
      return res.rawResponse;
    } finally {
      this.deps.agyRunner.invalidateConversation(isolatedId);
    }
  }

  /**
   * Executes on Session B (`targetSessionId`) to answer a minimal Bridge Request Packet.
   * Strictly enforces `hopDepth <= 1` (blocks 3rd-session chaining!) and never merges chat transcripts.
   */
  async handleIncomingBridgePacket(packet: BridgeRequestPacket): Promise<BridgeResponsePacket> {
    if ((packet.hopDepth ?? 1) > 1) {
      throw new HopLimitExceededError();
    }
    const rawTarget = String(packet.targetSessionId || "");
    const colonIdx = rawTarget.indexOf(":");
    const targetConvId = colonIdx !== -1 ? rawTarget.slice(colonIdx + 1) : rawTarget;

    const { conv, workspaceRoot } = this.resolveLocalConvAndRoot(targetConvId);
    const canAskBack = Boolean(packet.allowPingPong);
    const isFinalAllowedRound = packet.roundIndex >= (packet.maxRounds || 4);

    const schemaInstruction = canAskBack
      ? [
          "당신은 다른 활성 작업 세션의 인터페이스/상태 질의에 답변하는 브리지 응답 세션입니다 (제3의 다른 세션을 호출할 수 없음).",
          isFinalAllowedRound
            ? "이번이 마지막 허용 왕복 라운드이므로 가능한 한 status를 \"RESOLVED\"로 결론짓고, 끝내 미결인 쟁점이 남아 있을 때만 \"NEED_CLARIFICATION\"으로 표시하세요."
            : "충분히 답변 가능하면 status를 \"RESOLVED\"로 반환하고, 상대 세션에 반드시 확인해야 할 핵심 전제가 1가지 있을 때만 status를 \"NEED_CLARIFICATION\"과 followUpQuestion(1문장)으로 반환하세요.",
          '출력 형식 (순수 JSON 1개만): {"answer":"핵심 답변","status":"RESOLVED|NEED_CLARIFICATION","followUpQuestion":"역질문 또는 미결 쟁점(필요 시만)"}',
        ].join("\n")
      : [
          "당신은 다른 활성 작업 세션의 인터페이스/상태 질의에 1회 단답으로 정확히 응답하는 브리지 응답 세션입니다 (`핑퐁: OFF` — 역질문 금지).",
          '출력 형식 (순수 JSON 1개만): {"answer":"핵심 규격·상태 답변","status":"RESOLVED"}',
        ].join("\n");

    const promptBlock = [
      schemaInstruction,
      `[발신 세션]: ${packet.fromSessionId} (Round ${packet.roundIndex}/${packet.maxRounds || 1})`,
      `[질문]: ${packet.question.trim()}`,
      packet.codeHint?.trim() ? `[코드 힌트]:\n${packet.codeHint.trim().slice(0, 2400)}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const startedAt = Date.now();
    const fromLabel = (packet.fromLabel || packet.fromSessionId || "Peer Session").trim();

    // Notify conversation B live UI that an incoming query from A has arrived
    this.deps.broadcast("bridge", {
      type: "bridge_incoming_start",
      conversationId: targetConvId,
      bridgeId: packet.bridgeId,
      fromSessionId: packet.fromSessionId,
      fromLabel,
      round: packet.roundIndex,
      maxRounds: packet.maxRounds || 1,
      question: packet.question.trim(),
    });

    const raw = await this.runIsolatedQuotaSavingQuery({
      tag: "b-resp",
      conv,
      workspaceRoot,
      questionForSlicing: `${packet.question}\n${packet.codeHint || ""}`,
      taskInstruction: promptBlock,
    });

    const parsed = parseJsonResponsePacket(raw, canAskBack);
    const durationMs = Date.now() - startedAt;

    const incomingMeta = {
      bridgeId: packet.bridgeId,
      direction: "incoming" as const,
      targetSessionId: packet.fromSessionId,
      targetTitle: fromLabel,
      roundsExecuted: packet.roundIndex,
      finalStatus: parsed.status,
      finalSummary: parsed.answer,
      durationMs,
      rounds: [
        {
          round: packet.roundIndex,
          questionFromA: packet.question.trim(),
          answerFromB: parsed.answer,
          statusFromB: parsed.status,
          followUpFromB: parsed.followUpQuestion,
        },
      ],
    };
    const encoded = Buffer.from(JSON.stringify(incomingMeta), "utf8").toString("base64");
    const roundSuffix = packet.roundIndex > 1 ? ` (R${packet.roundIndex})` : "";
    const bTimelineMarkdown =
      `${BRIDGE_MARKER_PREFIX}${encoded}-->\n` +
      `[Replied to ${fromLabel}${roundSuffix}]\n\n${parsed.answer}`;

    try {
      this.deps.appendTimelineMessage(targetConvId, "assistant", bTimelineMarkdown);
    } catch {
      // non-fatal if target session log is unavailable
    }

    this.deps.broadcast("bridge", {
      type: "bridge_incoming_done",
      conversationId: targetConvId,
      bridgeId: packet.bridgeId,
      fromSessionId: packet.fromSessionId,
      fromLabel,
      round: packet.roundIndex,
      question: packet.question.trim(),
      answer: parsed.answer,
      status: parsed.status,
      followUpQuestion: parsed.followUpQuestion,
      durationMs,
      timelineMarkdown: bTimelineMarkdown,
    });

    return parsed;
  }

  private async dispatchPacketToTarget(
    hostId: string,
    packet: BridgeRequestPacket
  ): Promise<BridgeResponsePacket> {
    if (hostId === "local") {
      return this.handleIncomingBridgePacket(packet);
    }
    // Verify remote host is online within 1.5s before sending
    const probe = await this.deps.hostGateway.probeHostHealth(hostId, 1500);
    if (!probe.online) {
      throw new Error(
        `오프라인 또는 응답 없는 원격 호스트(${probe.label})와는 세션 브리지를 실행할 수 없습니다.`
      );
    }
    const remoteRes = await this.deps.hostGateway.fetchJsonFromRemote<{
      ok: boolean;
      packet: BridgeResponsePacket;
    }>(hostId, "/api/bridge/respond", {
      method: "POST",
      body: { packet },
      timeoutMs: 45_000,
    });
    return remoteRes.packet;
  }

  controlActiveBridge(opts: {
    fromConversationId?: string;
    abort?: boolean;
  }): void {
    for (const st of this.activeLoops.values()) {
      if (opts.fromConversationId && st.fromConversationId === opts.fromConversationId && opts.abort) {
        st.aborted = true;
        st.pingPongEnabled = false;
      }
    }
  }

  /**
   * Runs a Session A <-> Session B horizontal consultation without merging chat histories.
   * - `allowPingPong === false` (default `[핑퐁: OFF]`): 1 fixed round-trip (`A -> B`) and immediate return.
   * - `allowPingPong === true` (`[핑퐁: ON]`): bounded by `maxRounds` (default 4), `hopLimit = 1`, and instant manual abort.
   */
  async runConsultation(params: {
    fromConversationId: string;
    targetSessionId: string;
    question: string;
    codeHint?: string;
    allowPingPong?: boolean;
    maxRounds?: number;
    hopDepth?: number;
    persistToTimeline?: boolean;
  }): Promise<BridgeConsultationResult> {
    if ((params.hopDepth ?? 0) >= 1) {
      throw new HopLimitExceededError();
    }
    const question = String(params.question || "").trim();
    if (!question) throw new Error("브리지 질문을 입력하세요.");

    const { conv: fromConv, workspaceRoot: fromRoot } = this.resolveLocalConvAndRoot(
      params.fromConversationId
    );
    const rawTarget = String(params.targetSessionId || "").trim();
    if (!rawTarget) throw new Error("브리지 대상 세션을 선택하세요.");

    const colonIdx = rawTarget.indexOf(":");
    const targetHostId = colonIdx !== -1 ? rawTarget.slice(0, colonIdx) : "local";
    const targetConvId = colonIdx !== -1 ? rawTarget.slice(colonIdx + 1) : rawTarget;
    if (targetHostId === "local" && targetConvId === params.fromConversationId) {
      throw new Error("자기 자신 세션으로는 브리지 질의를 보낼 수 없습니다.");
    }

    // Resolve target title & confirm online status
    let targetTitle = targetConvId;
    if (targetHostId === "local") {
      const { conv: tConv } = this.resolveLocalConvAndRoot(targetConvId);
      targetTitle = tConv.title || "Local Session";
    } else {
      const targets = await this.listOnlineTargets({
        excludeConversationId: params.fromConversationId,
        healthTimeoutMs: 1500,
      });
      const hit = targets.find((t) => t.sessionId === rawTarget);
      if (!hit) {
        throw new Error(
          `대상 세션(${rawTarget})이 현재 온라인 상태가 아니거나 열려 있지 않습니다.`
        );
      }
      targetTitle = `[${hit.hostLabel}] ${hit.title}`;
    }

    const allowPingPong = Boolean(params.allowPingPong);
    const maxRounds = allowPingPong
      ? Math.min(8, Math.max(1, Number(params.maxRounds) || 4))
      : 1;

    const bridgeId = `br-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const startedAt = Date.now();
    const loopState: ActiveBridgeLoopState = {
      bridgeId,
      fromConversationId: params.fromConversationId,
      pingPongEnabled: allowPingPong,
      aborted: false,
    };
    this.activeLoops.set(bridgeId, loopState);

    const rounds: BridgeRoundRecord[] = [];
    let currentQuestion = question;
    let currentCodeHint = params.codeHint;
    let finalStatus: BridgeConsultationResult["finalStatus"] = "RESOLVED";
    let finalSummary = "";

    this.deps.broadcast("bridge", {
      type: "bridge_started",
      bridgeId,
      fromConversationId: params.fromConversationId,
      targetSessionId: rawTarget,
      targetTitle,
      allowPingPong,
      maxRounds,
    });

    try {
      for (let round = 1; round <= maxRounds; round++) {
        if (loopState.aborted) {
          finalStatus = "ABORTED";
          break;
        }

        const reqPacket: BridgeRequestPacket = {
          bridgeVersion: 1,
          bridgeId,
          fromSessionId: `local:${params.fromConversationId}`,
          fromLabel: fromConv.title || "Peer Session",
          targetSessionId: rawTarget,
          question: currentQuestion,
          codeHint: currentCodeHint,
          roundIndex: round,
          allowPingPong: loopState.pingPongEnabled,
          maxRounds,
          hopDepth: 1,
        };

        const respPacket = await this.dispatchPacketToTarget(targetHostId, reqPacket);

        rounds.push({
          round,
          questionFromA: currentQuestion,
          answerFromB: respPacket.answer,
          statusFromB: respPacket.status,
          followUpFromB: respPacket.followUpQuestion,
        });

        this.deps.broadcast("bridge", {
          type: "bridge_round",
          bridgeId,
          fromConversationId: params.fromConversationId,
          round,
          maxRounds,
          record: rounds[rounds.length - 1],
        });

        if (loopState.aborted) {
          finalStatus = "ABORTED";
          finalSummary = respPacket.answer;
          break;
        }

        if (
          !loopState.pingPongEnabled ||
          respPacket.status === "RESOLVED" ||
          !respPacket.followUpQuestion
        ) {
          finalStatus = "RESOLVED";
          finalSummary = respPacket.answer;
          break;
        }

        if (round >= maxRounds) {
          finalStatus = "MAX_ROUNDS_SUMMARY";
          const roundBullets = rounds
            .map(
              (r) =>
                `- R${r.round} Answer: ${r.answerFromB}${r.followUpFromB ? ` (Open follow-up: ${r.followUpFromB})` : ""}`
            )
            .join("\n");
          finalSummary = `[Stopped at max rounds (${maxRounds})]\n${roundBullets}`;
          break;
        }

        // Session A formulates a concise clarification back to Session B (0 history merge!)
        const replyFromA = await this.runIsolatedQuotaSavingQuery({
          tag: "a-clarify",
          conv: fromConv,
          workspaceRoot: fromRoot,
          questionForSlicing: `${question}\n${respPacket.followUpQuestion}`,
          taskInstruction: [
            `상대 세션(${targetTitle})의 중간 답변: ${respPacket.answer}`,
            `상대 세션의 보충 역질문: ${respPacket.followUpQuestion}`,
            "위 역질문에 대해 현재 워크스페이스 기준으로 2~3문장 이내로 명확히 답변하고 원래 질문의 최종 합의를 요청하세요.",
          ].join("\n\n"),
        });
        currentQuestion = replyFromA.trim();
        currentCodeHint = undefined;
      }

      if (!finalSummary && rounds.length > 0) {
        finalSummary = rounds[rounds.length - 1].answerFromB;
      } else if (!finalSummary) {
        finalSummary = "(Cancelled before query started.)";
      }

      const durationMs = Date.now() - startedAt;
      const timelineMarkdown = buildBridgeTimelineMessage({
        bridgeId,
        targetSessionId: rawTarget,
        targetTitle,
        roundsExecuted: rounds.length,
        finalStatus,
        finalSummary,
        rounds,
        durationMs,
      });

      if (params.persistToTimeline !== false) {
        this.deps.appendTimelineMessage(
          params.fromConversationId,
          "assistant",
          timelineMarkdown
        );
      }

      const out: BridgeConsultationResult = {
        bridgeId,
        fromSessionId: `local:${params.fromConversationId}`,
        targetSessionId: rawTarget,
        targetTitle,
        allowPingPong,
        maxRounds,
        roundsExecuted: rounds.length,
        finalStatus,
        finalSummary,
        rounds,
        durationMs,
        timelineMarkdown,
      };

      this.deps.broadcast("bridge", {
        type: "bridge_done",
        fromConversationId: params.fromConversationId,
        result: out,
      });

      return out;
    } finally {
      this.activeLoops.delete(bridgeId);
    }
  }
}
