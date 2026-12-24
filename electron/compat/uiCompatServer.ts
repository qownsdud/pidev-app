import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { enrichProcessPath, findExecutable } from "../shared/paths.ts";
import { fileURLToPath } from "node:url";
import {
  type AgyTurnUsage,
  AgySessionManager,
  type MockAgyTurnHandler,
  parseNeedFilesRequests,
} from "../agy/agyEngine.ts";
import {
  AgyQuotaService,
  DEFAULT_UI_MODELS,
  type UIModelOption,
} from "../agy/agyQuotaService.ts";
import { selectEcoContextPlan } from "../context/autoContextSelector.ts";
import { pruneToAstSignatures } from "../context/astSignaturePruner.ts";
import { createAuditorRouter } from "../auditor/auditorRoutes.ts";
import { createBridgeRouter } from "../bridge/bridgeRoutes.ts";
import { SessionBridgeService } from "../bridge/sessionBridgeService.ts";
import { ContextPackager } from "../context/contextPackager.ts";
import {
  computeElasticVisionPolicy,
  filterNewNeedFilesRequests,
} from "../context/elasticVisionController.ts";
import { buildObservationMaskedHistory } from "../context/observationMasker.ts";
import type { LineRange } from "../context/targetSymbolSlicer.ts";
import {
  decideModelAndTokenBudget,
  extractExternalDirsFromText,
} from "../context/tokenBudgetController.ts";
import { HostGatewayManager } from "../daemon/hostGateway.ts";
import { createHostRouter } from "../daemon/hostRoutes.ts";
import { verifyBearerTokenConstantTime } from "../daemon/secretStore.ts";
import {
  pullOllamaModelWithProgress,
  runDoctorDiagnostics,
  runEnvironmentSetup,
} from "../doctor/doctorService.ts";
import {
  commitEvaluatedOutcomesToDisk,
  previewCascadePatch,
} from "../patch/cascadePatchEngine.ts";
import { CheckpointManager } from "../patch/checkpointManager.ts";
import { detectValidPatchForWorkspace } from "../patch/patchNormalizer.ts";
import { PtyManager } from "../pty/ptyManager.ts";
import { getPaths, isUnsafeRootOrHome } from "../shared/paths.ts";
import { serenaPool } from "../shared/serenaClient.ts";
import { detectRecommendedVerifyCommand } from "../shared/workspaceStore.ts";
import { AsyncSyncEngine } from "../sync/syncEngine.ts";
import { createSyncRouter } from "../sync/syncRoutes.ts";
import { runTier1MicroRepairLoop } from "../verify/tier1MicroRepair.ts";
import { buildTier2FailureDeltaPrompt } from "../verify/tier2DeltaBuilder.ts";
import { runVerifyGate } from "../verify/verifyGate.ts";
import {
  type AttachmentItem,
  formatTranscriptUserMessage,
  registerLocalAttachment,
  resolveViewerRootAndRel,
  saveUploadedAttachment,
} from "./attachmentsService.ts";
import {
  type ConversationEntry,
  type SessionMessageBlock,
  addCompatProject,
  appendSessionMessage,
  assertAllowedRoot,
  computeUsageSummary,
  countSessionUserTurns,
  createConversation,
  deleteConversation,
  getEffectiveSettings,
  indexProjectFilesCompat,
  listProjectDirCompat,
  loadCompatStore,
  moveConversation,
  readProjectFileCompat,
  readSessionMessages,
  removeCompatProject,
  renameConversation,
  reorderScopeConversations,
  resolveCandidatePaths,
  resolveProjectFileCompat,
  resolveScope,
  touchConversation,
  truncateSessionBeforeUserTurn,
  updateCompatSettings,
  updateConversationRefWorkspaces,
  writeProjectFileCompat,
} from "./conversationStore.ts";
import {
  type ActiveTurnTracker,
  beginTurnTracker,
  capturePrePatchFileImage,
  deleteConversationCheckpoints,
  finalizeTurnTracker,
  getRollbackPreview,
  pruneCheckpointsFromTurn,
  rollbackFromTurn,
} from "./turnCheckpoints.ts";

const MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".jsx": "text/plain; charset=utf-8",
  ".py": "text/plain; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

const AGY_WRITE_TOOLS = new Set([
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
]);

interface QueuedPromptItem {
  id: string;
  message: string;
  attachments: AttachmentItem[];
  createdAt: number;
}

interface TouchedFileRecord {
  root: string;
  relPath: string;
  fullPath: string;
  name: string;
  action: "created" | "modified";
  updatedAt: number;
}

interface ActivityState {
  phase: string;
  detail: string;
  startedAt: number;
  lastEventAt: number;
  thinkingPreview: string;
  toolOutputPreview: string;
  activeTools: Array<{
    toolCallId: string;
    toolName: string;
    summary: string;
    startedAt: number;
  }>;
}

interface CompatSession {
  conversationId: string;
  cwd: string;
  noSession: boolean;
  isStreaming: boolean;
  uiModelId: string;
  thinkingLevel: "auto" | "off" | "low" | "medium" | "high";
  queue: QueuedPromptItem[];
  liveAssistantText: string;
  liveThinkingText: string;
  activity: ActivityState | null;
  touchedFiles: Map<string, TouchedFileRecord>;
  activeTurnTracker: ActiveTurnTracker | null;
  lastFailureDelta: string | null;
  abortToken: number;
  pendingInvalidate?: boolean;
  suppressAbortPersistToken?: number;
}

function normalizeStoredModelId(saved?: string): string {
  if (!saved) return DEFAULT_UI_MODELS[0].id;
  if (DEFAULT_UI_MODELS.some((m) => m.id === saved)) return saved;
  if (
    saved.startsWith("auto:") ||
    saved.startsWith("eco:") ||
    saved.startsWith("agent:")
  ) {
    const prefix = saved.slice(0, saved.indexOf(":") + 1);
    const fam = saved.slice(saved.indexOf(":") + 1);
    return /^(?:auto|gemini-)/i.test(fam) ? saved : `${prefix}auto`;
  }
  return DEFAULT_UI_MODELS[0].id;
}

const TOOL_DENIAL_REFUSAL_RE =
  /거부\s*규칙|deny\s*rule|도구\s*실행이\s*차단|권한.{0,12}(?:차단|없어|열\s*수\s*없)|명령.{0,16}실행할\s*수\s*없|터미널.{0,16}(?:차단|접근할\s*수\s*없|사용할\s*수\s*없)|unsandboxed|run_command.{0,12}(?:차단|blocked|denied)|tools?\s+(?:are|is)\s+(?:blocked|disabled|denied)|cannot\s+(?:execute|run)\s+(?:shell|terminal|git|commands?)/i;

function detectToolDeniedRefusal(rawText: string): boolean {
  if (!rawText) return false;
  if (rawText.includes("[PIDEV-PATCH-V1]")) return false;
  return TOOL_DENIAL_REFUSAL_RE.test(rawText);
}

function findUiModelOption(uiModelId: string): UIModelOption {
  return (
    DEFAULT_UI_MODELS.find((m) => m.id === uiModelId) || DEFAULT_UI_MODELS[0]
  );
}

function resolvePublicDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "public"),
    path.resolve(here, "..", "..", "public"),
    path.resolve(process.cwd(), "public"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "index.html"))) return c;
  }
  return path.resolve(process.cwd(), "public");
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      try {
        resolve(data ? (JSON.parse(data) as Record<string, unknown>) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function readRawBuffer(req: http.IncomingMessage, maxBytes = 52 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("파일 업로드 용량 제한(50MB)을 초과했습니다."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, obj: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

function stripPatchAndDirectivesFromMarkdown(
  rawText: string,
  patchedRelPaths: string[]
): string {
  const normalized = rawText.replace(/\r\n?/g, "\n");
  const stripped = normalized
    .replace(/\[PIDEV-PATCH-V1\][\s\S]*?\[\/PIDEV-PATCH-V1\]/g, "\n")
    .replace(/\[NEED_FILES:[^\]]*\]/gi, "")
    .trim();

  if (stripped.length > 0) {
    const missingRefs = patchedRelPaths.filter((rel) => !stripped.includes(rel));
    if (missingRefs.length > 0) {
      return `${stripped}\n\n---\n적용된 파일: ${missingRefs.map((r) => `\`${r}\``).join(", ")}`;
    }
    return stripped;
  }

  if (patchedRelPaths.length > 0) {
    return `패치가 적용되었습니다:\n${patchedRelPaths.map((r) => `- \`${r}\``).join("\n")}`;
  }
  return normalized.trim();
}

function mapAgyToolToUiToolName(agyTool: string): string {
  if (agyTool === "view_file" || agyTool === "list_dir") return "read";
  if (agyTool === "write_to_file") return "write";
  if (
    agyTool === "replace_file_content" ||
    agyTool === "multi_replace_file_content" ||
    agyTool === "sed_file"
  ) {
    return "edit";
  }
  if (agyTool === "run_command") return "bash";
  if (agyTool === "grep_search" || agyTool === "find_by_name") return "find_by_name";
  return agyTool;
}

function extractAgyToolFileTarget(parameters: Record<string, unknown>): string | null {
  const cand =
    parameters.TargetFile ||
    parameters.AbsolutePath ||
    parameters.FilePath ||
    parameters.Path ||
    parameters.path;
  return typeof cand === "string" && cand.trim() ? cand.trim() : null;
}

export interface StartCompatServerOptions {
  port?: number;
  bindHost?: string;
  authToken?: string | null;
  /** When true, requests from this machine's loopback interface skip the bearer-token check (desktop window). */
  loopbackBypassAuth?: boolean;
  checkpointsDir?: string;
  fallbackCheckpointsDirs?: string[];
  mockAgyTurnHandler?: MockAgyTurnHandler;
  /** Override `claude` binary (tests). `""` disables Claude; omitted = auto-detect (disabled in mock mode). */
  claudeBinPath?: string | null;
}

export function buildFallbackCompletionMarkdown(opts: {
  patchedRelPaths?: string[];
  toolCount?: number;
} = {}): string {
  const patchedRelPaths = Array.isArray(opts.patchedRelPaths)
    ? opts.patchedRelPaths.filter(Boolean)
    : [];
  const toolCount = Number(opts.toolCount || 0);
  if (patchedRelPaths.length > 0) {
    return `작업이 완료되었습니다.\n\n변경된 파일:\n${patchedRelPaths.map((r) => `- \`${r}\``).join("\n")}`;
  }
  if (toolCount > 0) {
    return `작업이 완료되었습니다. (실행 단계 ${toolCount}개)`;
  }
  return "작업이 완료되었습니다.";
}

export function extractCompletionPreview(rawMarkdown: string, maxLen = 120): string {
  const cleaned = String(rawMarkdown || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/```[\s\S]*?```/g, " [코드] ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/(\*\*|__|\*|_|~~)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd() + "…";
}

export async function startCompatUiServer(opts: StartCompatServerOptions = {}): Promise<{
  server: http.Server;
  port: number;
  url: string;
  hostGateway: HostGatewayManager;
  shutdown: () => Promise<void>;
}> {
  const serverStartedAt = Date.now();
  const bindHost = (opts.bindHost || "127.0.0.1").trim() || "127.0.0.1";
  const requiredAuthToken = opts.authToken?.trim() || null;

  const publicDir = resolvePublicDir();
  const indexHtmlPath = path.join(publicDir, "index.html");
  const fontsDir = path.join(publicDir, "fonts");
  const bundleDir = path.join(publicDir, "bundle");

  const contextPackager = new ContextPackager();
  const checkpointManager = new CheckpointManager(
    opts.checkpointsDir,
    30,
    opts.fallbackCheckpointsDirs || []
  );
  const agyManager = new AgySessionManager({
    mockTurnHandler: opts.mockAgyTurnHandler,
  });
  const quotaService = new AgyQuotaService({
    mockMode: Boolean(opts.mockAgyTurnHandler),
  });
  const ptyManager = new PtyManager();
  const hostGateway = new HostGatewayManager();
  const syncEngine = new AsyncSyncEngine();
  const installingClis = new Set<string>();
  let boundPort = opts.port ?? 0;

  const sessions = new Map<string, CompatSession>();
  const completedConvs = new Set<string>();
  const sseClients = new Set<http.ServerResponse>();
  let activeCwd: string | null = null;
  let activeConversationId: string | null = null;

  // Pre-warm available `agy` model slugs, quota snapshot, & async peer sync non-blockingly
  void quotaService.getQuotaSnapshot(false);
  syncEngine.bootSyncNonBlocking();

  const broadcast = (type: string, data: unknown): void => {
    const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        // ignore closed client
      }
    }
  };

  function getRunningConvs(): string[] {
    const ids: string[] = [];
    for (const [id, s] of sessions.entries()) {
      if (s.isStreaming) ids.push(id);
    }
    return ids;
  }

  const hostRouter = createHostRouter({
    hostGateway,
    startedAt: serverStartedAt,
    getActiveSessionsCount: () => sessions.size,
    getStreamingSessionsCount: () => getRunningConvs().length,
    getDaemonAuthRequired: () => Boolean(requiredAuthToken),
    getDaemonPairingHint: () => ({ bindHost, port: boundPort }),
    readJsonBody,
    sendJson,
  });
  const resolveConvWorkspaceRoot = (convId: string | null): string | null => {
    const conv = getConvMeta(convId);
    if (!conv) return null;
    const projectRoot = getConvProjectRoot(convId);
    if (projectRoot) {
      return projectRoot;
    }
    return conv.projectId && conv.cwd !== getPaths().emptyWorkspace ? conv.cwd : null;
  };
  const auditor = createAuditorRouter({
    broadcast,
    resolveWorkspaceRoot: resolveConvWorkspaceRoot,
    getConversationCwd: (convId) => getConvMeta(convId)?.cwd || null,
    appendTimelineMessage: (convId, role, text) => {
      const conv = getConvMeta(convId);
      if (!conv) return;
      appendSessionMessage(convId, conv.cwd, {
        role,
        content: role === "user" ? text : [{ type: "text", text }],
      });
    },
    readConversationTurns: (convId) =>
      readSessionMessages(convId)
        .filter((m) => m.role === "user" || m.role === "assistant")
        .map((m) => ({
          role: m.role,
          text:
            typeof m.content === "string"
              ? m.content
              : m.content
                  .filter((b) => b.type === "text" && typeof b.text === "string")
                  .map((b) => b.text as string)
                  .join("\n"),
        }))
        .filter((t) => t.text.trim().length > 0),
    agyRunner: agyManager,
    resolveAgySlug: (family, effort) =>
      quotaService.resolveConcreteModelSlug(`eco:${family}`, effort).slug,
    checkpointManager,
    getSettings: (root) => getEffectiveSettings(root),
    runVerify: opts.mockAgyTurnHandler
      ? undefined
      : (root, rels) => {
          const settings = getEffectiveSettings(root);
          return runVerifyGate(root, rels, {
            ...settings,
            verifyEnabled: true,
            verifyCommand: settings.verifyCommand || detectRecommendedVerifyCommand(root),
          });
        },
    serenaSymbolsOverview: opts.mockAgyTurnHandler
      ? undefined
      : (root, rel) => serenaPool.getSymbolsOverview(root, rel),
    claudeBinPath:
      opts.claudeBinPath !== undefined ? opts.claudeBinPath : opts.mockAgyTurnHandler ? "" : undefined,
    onAuditorStateChanged: (root, isAudit) => {
      syncEngine.recordBlueprintAndAuditLocalFirst(root, {
        incrementAuditCount: Boolean(isAudit),
      });
    },
    readJsonBody,
    sendJson,
  });

  function getRunningActivities(): Record<
    string,
    { phase: string; detail: string; startedAt: number; lastEventAt: number }
  > {
    const out: Record<
      string,
      { phase: string; detail: string; startedAt: number; lastEventAt: number }
    > = {};
    for (const [id, s] of sessions.entries()) {
      if (s.isStreaming && s.activity) {
        out[id] = {
          phase: s.activity.phase,
          detail: s.activity.detail,
          startedAt: s.activity.startedAt,
          lastEventAt: s.activity.lastEventAt,
        };
      }
    }
    return out;
  }

  function broadcastStatus(extra: Record<string, unknown> = {}): void {
    const activeSess = activeConversationId ? sessions.get(activeConversationId) : null;
    broadcast("status", {
      activeCwd,
      activeConversationId,
      running: true,
      isStreaming: Boolean(activeSess?.isStreaming),
      runningConvs: getRunningConvs(),
      completedConvs: Array.from(completedConvs),
      runningActivities: getRunningActivities(),
      activity: activeSess?.activity || null,
      ...extra,
    });
  }

  function broadcastActivity(sess: CompatSession): void {
    broadcast("activity", {
      conversationId: sess.conversationId,
      isStreaming: sess.isStreaming,
      activity: sess.activity,
      runningActivities: getRunningActivities(),
    });
  }

  function getConvMeta(convId: string | null): ConversationEntry | null {
    if (!convId) return null;
    const store = loadCompatStore();
    return store.conversations.find((c) => c.id === convId) || null;
  }

  function getConvProjectRoot(convId: string | null): string | null {
    const conv = getConvMeta(convId);
    if (!conv?.projectId) return null;
    const store = loadCompatStore();
    const proj = store.projects.find((p) => p.id === conv.projectId);
    return proj?.path || null;
  }

  function ensureSessionObject(conv: ConversationEntry): CompatSession {
    let sess = sessions.get(conv.id);
    if (!sess) {
      const uiModelId = normalizeStoredModelId(conv.modelStrategy);
      const pol =
        conv.verifyPolicy === "auto" ||
        conv.verifyPolicy === "off" ||
        conv.verifyPolicy === "low" ||
        conv.verifyPolicy === "medium" ||
        conv.verifyPolicy === "high"
          ? conv.verifyPolicy
          : "auto";
      sess = {
        conversationId: conv.id,
        cwd: conv.cwd,
        noSession: false,
        isStreaming: false,
        uiModelId,
        thinkingLevel: pol,
        queue: [],
        liveAssistantText: "",
        liveThinkingText: "",
        activity: null,
        touchedFiles: new Map(),
        activeTurnTracker: null,
        lastFailureDelta: null,
        abortToken: 0,
        pendingInvalidate: false,
      };
      sessions.set(conv.id, sess);
    } else {
      sess.cwd = conv.cwd;
    }
    return sess;
  }

  function restoreTouchedFilesFromHistory(sess: CompatSession): void {
    const messages = readSessionMessages(sess.conversationId);
    const projectRoot = getConvProjectRoot(sess.conversationId);
    for (const m of messages) {
      if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
      for (const blk of m.content) {
        if (blk.type === "toolCall" || blk.type === "tool_use") {
          const tName = blk.name || blk.toolName;
          const fileArg = blk.arguments?.path as string | undefined;
          if ((tName === "write" || tName === "edit") && fileArg) {
            const base = projectRoot || sess.cwd;
            const full = path.isAbsolute(fileArg) ? fileArg : path.resolve(base, fileArg);
            if (fs.existsSync(full) && fs.statSync(full).isFile()) {
              const info = resolveViewerRootAndRel(full, [projectRoot, sess.cwd]);
              sess.touchedFiles.set(info.fullPath, {
                root: info.root,
                relPath: info.relPath,
                fullPath: info.fullPath,
                name: path.basename(info.fullPath),
                action: tName === "write" ? "created" : "modified",
                updatedAt: Date.now(),
              });
            }
          }
        }
      }
    }
  }

  function emitToolStep(
    sess: CompatSession,
    params: {
      toolName: string;
      args: Record<string, unknown>;
      outputText: string;
      isError?: boolean;
      durationMs?: number;
    }
  ): {
    toolBlock: SessionMessageBlock;
    resultEntry: { toolCallId: string; text: string; isError: boolean };
  } {
    const toolCallId = `tc-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
    broadcast("rpc", {
      conversationId: sess.conversationId,
      event: {
        type: "tool_execution_start",
        toolCallId,
        toolName: params.toolName,
        args: params.args,
      },
    });
    broadcast("rpc", {
      conversationId: sess.conversationId,
      event: {
        type: "tool_execution_end",
        toolCallId,
        toolName: params.toolName,
        isError: Boolean(params.isError),
        durationMs: params.durationMs ?? 12,
        result: {
          content: [{ type: "text", text: params.outputText }],
        },
      },
    });

    return {
      toolBlock: {
        type: "toolCall",
        id: toolCallId,
        name: params.toolName,
        arguments: params.args,
      },
      resultEntry: {
        toolCallId,
        text: params.outputText,
        isError: Boolean(params.isError),
      },
    };
  }

  function addUsage(acc: AgyTurnUsage, next: AgyTurnUsage): AgyTurnUsage {
    return {
      inputTokens: acc.inputTokens + next.inputTokens,
      outputTokens: acc.outputTokens + next.outputTokens,
      thinkingTokens: acc.thinkingTokens + next.thinkingTokens,
      cacheReadTokens: acc.cacheReadTokens + next.cacheReadTokens,
      totalTokens: acc.totalTokens + next.totalTokens,
    };
  }

  /**
   * Executes a complete in-app turn via `agy` (ZERO Web Gemini browser opening, ZERO clipboard touch!).
   * Supports:
   * - Gear 1 (`Eco 1-Shot`, default): 0-tool isolated warm session + AST Signature Pruning +
   *   JetBrains Observation Masking + `[NEED_FILES]` 1-bounce auto-fetch + 0-quota Cascade Patch + VerifyGate.
   * - Gear 2 (`Deep Agent`): Autonomous `agy` workspace agent streaming live tool steps and file checkpoints.
   */
  async function dispatchInAppAgyPrompt(
    sess: CompatSession,
    message: string,
    attachments: AttachmentItem[] = [],
    preselectedRanges?: Map<string, LineRange[]>
  ): Promise<void> {
    const runToken = ++sess.abortToken;
    const conv = getConvMeta(sess.conversationId);
    const projectRoot = getConvProjectRoot(sess.conversationId);
    const workspaceRoot = projectRoot
      ? projectRoot
      : conv?.projectId && sess.cwd !== getPaths().emptyWorkspace
        ? sess.cwd
        : null;
    const hasWorkspace = Boolean(workspaceRoot && fs.existsSync(workspaceRoot));
    const settings = getEffectiveSettings(workspaceRoot);

    const isExplicitRetry = (message === "/retry" || message === "/delta") && Boolean(sess.lastFailureDelta);
    const effectiveUserPrompt = isExplicitRetry ? sess.lastFailureDelta! : message;

    const titleSeed =
      message ||
      (attachments.length > 0 ? `[파일 첨부] ${attachments.map((a) => a.name).join(", ")}` : "");
    if (!sess.noSession && titleSeed && !isExplicitRetry) {
      const updated = touchConversation(sess.conversationId, { title: titleSeed });
      broadcast("workspace", updated);
    }

    // Read prior messages BEFORE appending current user turn (for Observation-Masked rotation seed)
    const priorMessages = readSessionMessages(sess.conversationId);
    const turnIndex = countSessionUserTurns(sess.conversationId);
    const { transcriptText, externalAttachmentPromptSection } = formatTranscriptUserMessage(
      message,
      attachments
    );

    if (!sess.noSession) {
      completedConvs.delete(sess.conversationId);
      sess.activeTurnTracker = beginTurnTracker({
        convId: sess.conversationId,
        turnIndex,
        userMessage: message,
        projectRoot,
        cwd: sess.cwd,
      });
      appendSessionMessage(sess.conversationId, sess.cwd, {
        role: "user",
        content: transcriptText,
        timestamp: Date.now(),
      });
    }

    const startedAt = Date.now();
    const turnStartedAt = startedAt;
    let turnLiveText = "";
    let hadError = false;
    sess.isStreaming = true;
    sess.liveAssistantText = "";
    sess.liveThinkingText = "";

    // Pre-compute context plan once so RouteLLM/TALE complexity router sees real target file count
    const touchedRelPathsInit = Array.from(sess.touchedFiles.values()).map((t) => t.relPath);
    const initialEcoPlan =
      hasWorkspace && workspaceRoot && !sess.uiModelId.startsWith("agent:")
        ? await selectEcoContextPlan({
            workspaceRoot,
            scopeCwd: sess.cwd,
            focusFilePath: conv?.isFile ? conv.scopePath : null,
            userMessage: effectiveUserPrompt,
            attachedFullPaths: attachments.map((a) => a.fullPath),
            touchedRelPaths: touchedRelPathsInit,
          })
        : null;

    const convRefWorkspaces = Array.isArray(conv?.refWorkspaces)
      ? conv.refWorkspaces.filter((p) => p && fs.existsSync(p) && p !== workspaceRoot)
      : [];

    const externalDirs = Array.from(
      new Set([
        ...extractExternalDirsFromText(
          effectiveUserPrompt,
          sess.cwd,
          attachments.map((a) => a.fullPath)
        ),
        ...convRefWorkspaces,
      ])
    ).slice(0, 8);

    // Build lightweight 0-token AST outlines from attached Reference Workspaces (read-only context)
    let refWorkspacesPromptSection = "";
    if (convRefWorkspaces.length > 0) {
      const refBlocks: string[] = [];
      for (const refRoot of convRefWorkspaces.slice(0, 4)) {
        try {
          const refPlan = await selectEcoContextPlan({
            workspaceRoot: refRoot,
            scopeCwd: refRoot,
            userMessage: effectiveUserPrompt,
            attachedFullPaths: [],
            touchedRelPaths: [],
            fullByteBudget: 12_000,
            outlineByteBudget: 8_000,
            treeMaxPaths: 40,
          });
          const candRels = Array.from(
            new Set([...refPlan.fullRelPaths, ...refPlan.outlineRelPaths])
          ).slice(0, 6);
          const outlines: string[] = [];
          for (const rel of candRels) {
            const full = path.join(refRoot, rel);
            if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
            const raw = fs.readFileSync(full, "utf8");
            const pruned = pruneToAstSignatures(rel, raw);
            if (pruned.outline) {
              outlines.push(`#### Ref File: \`${path.basename(refRoot)}/${rel}\`\n\`\`\`\n${pruned.outline.slice(0, 2200)}\n\`\`\``);
            }
          }
          refBlocks.push(
            `### Reference Workspace (Read-Only): \`${refRoot}\`\n` +
              (outlines.length > 0
                ? outlines.join("\n\n")
                : `File map:\n\`\`\`text\n${refPlan.workspaceTreeOverview.slice(0, 1200)}\n\`\`\``)
          );
        } catch {
          // ignore unreadable ref workspace
        }
      }
      if (refBlocks.length > 0) {
        refWorkspacesPromptSection = `# Attached Reference Workspaces (Read-Only Context)\n\n${refBlocks.join("\n\n")}`;
      }
    }

    const routeDecision = decideModelAndTokenBudget({
      userMessage: effectiveUserPrompt,
      uiModelId: sess.uiModelId,
      thinkingLevel: sess.thinkingLevel,
      targetFileCount: initialEcoPlan ? initialEcoPlan.fullRelPaths.length : 0,
      hasWorkspace: Boolean(hasWorkspace && workspaceRoot),
      externalDirCount: externalDirs.length,
      isRetryOrDelta: isExplicitRetry,
    });

    const resolvedModel = quotaService.resolveConcreteModelSlug(
      `${routeDecision.resolvedGear}:${routeDecision.primaryFamily}`,
      routeDecision.resolvedEffort
    );
    const escalateModelSlug = routeDecision.escalateFamily
      ? quotaService.resolveConcreteModelSlug(
          `eco:${routeDecision.escalateFamily}`,
          "medium"
        ).slug
      : null;
    const rawModelFamily = sess.uiModelId.replace(/^(?:auto|eco|agent):/, "") || "auto";
    const agentEscalationSlug = quotaService.resolveConcreteModelSlug(
      `agent:${rawModelFamily}`,
      routeDecision.resolvedEffort
    ).slug;

    sess.activity = {
      phase: "tool_preparing",
      detail:
        resolvedModel.gear === "eco"
          ? `컨텍스트 슬라이싱 및 라우팅 (${resolvedModel.slug})...`
          : `Agent (${resolvedModel.slug}) 준비 중...`,
      startedAt,
      lastEventAt: startedAt,
      thinkingPreview: "",
      toolOutputPreview: "",
      activeTools: [],
    };
    broadcastStatus();
    broadcastActivity(sess);

    const allToolCalls: SessionMessageBlock[] = [];
    const allToolResults: Array<{ toolCallId: string; text: string; isError: boolean }> = [];
    const patchedRelPaths: string[] = [];
    const extraMarkdownNotes: string[] = [];
    let totalTurnUsage: AgyTurnUsage = {
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
    };
    let finalAssistantMd = "";

    const runDeepAgentTurn = async (agentPromptText: string, agentSlug: string, reasonLabel?: string) => {
      if (reasonLabel) {
        const autoSwitchStep = emitToolStep(sess, {
          toolName: "find_context",
          args: { name_path_pattern: `range:auto → Agent (${agentSlug})` },
          outputText: reasonLabel,
        });
        allToolCalls.push(autoSwitchStep.toolBlock);
        allToolResults.push(autoSwitchStep.resultEntry);
      }

      const openAgentTools = new Map<
        number,
        { toolCallId: string; uiToolName: string; args: Record<string, unknown>; targetPath: string | null }
      >();

      sess.activity = {
        phase: "thinking",
        detail: `Agent (${agentSlug}) 자율 탐색 중...`,
        startedAt,
        lastEventAt: Date.now(),
        thinkingPreview: "",
        toolOutputPreview: "",
        activeTools: [],
      };
      broadcastActivity(sess);

      // When switching from Eco -> Agent (or starting a fresh Agent process), inherit masked prior conversation history
      const agentWarmState = agyManager.getWarmSentHashes(
        sess.conversationId,
        "agent",
        agentSlug,
        sess.cwd
      );
      let effectiveAgentPrompt = agentPromptText;
      if (!agentWarmState.isWarmContinuation && !sess.noSession) {
        const priorMsgs = readSessionMessages(sess.conversationId).slice(0, -1);
        const maskedPrior = buildObservationMaskedHistory(priorMsgs, 3);
        if (maskedPrior) {
          effectiveAgentPrompt = `${maskedPrior}\n\n${agentPromptText}`;
        }
      }

      const turnRes = await agyManager.runTurn(
        {
          conversationId: sess.conversationId,
          gear: "agent",
          modelSlug: agentSlug,
          workspaceCwd: sess.cwd,
          prompt: effectiveAgentPrompt,
          extraDirs: externalDirs,
        },
        {
          onProseDelta: (delta) => {
            if (sess.abortToken !== runToken) return;
            sess.liveAssistantText += delta;
            turnLiveText += delta;
            broadcast("rpc", {
              conversationId: sess.conversationId,
              event: {
                type: "message_update",
                assistantMessageEvent: {
                  type: "text_delta",
                  delta,
                },
              },
            });
          },
          onAgentToolStart: (ev) => {
            if (sess.abortToken !== runToken) return;
            const uiToolName = mapAgyToolToUiToolName(ev.toolName);
            const rawTarget = extractAgyToolFileTarget(ev.parameters);
            let resolvedTargetFull: string | null = null;
            let resolvedRel = rawTarget || "";

            if (rawTarget && hasWorkspace && workspaceRoot) {
              resolvedTargetFull = path.isAbsolute(rawTarget)
                ? rawTarget
                : path.resolve(sess.cwd, rawTarget);
              if (resolvedTargetFull.startsWith(workspaceRoot)) {
                resolvedRel = path.relative(workspaceRoot, resolvedTargetFull).replace(/\\/g, "/");
              }
              // Capture pre-edit image BEFORE `agy` writes to disk so `✎`/`×` turn rollback works in Deep Agent mode too!
              if (AGY_WRITE_TOOLS.has(ev.toolName) && sess.activeTurnTracker) {
                capturePrePatchFileImage(
                  sess.activeTurnTracker,
                  resolvedTargetFull,
                  resolvedRel
                );
              }
            }

            const toolCallId = `tc-${Date.now()}-${ev.stepIndex}`;
            const uiArgs: Record<string, unknown> = resolvedRel
              ? { path: resolvedRel, ...ev.parameters }
              : ev.parameters;

            openAgentTools.set(ev.stepIndex, {
              toolCallId,
              uiToolName,
              args: uiArgs,
              targetPath: resolvedTargetFull,
            });

            sess.activity = {
              phase: "tool_running",
              detail: `${ev.toolName}${resolvedRel ? `: ${resolvedRel}` : ""}`,
              startedAt,
              lastEventAt: Date.now(),
              thinkingPreview: "",
              toolOutputPreview: "",
              activeTools: [
                {
                  toolCallId,
                  toolName: uiToolName,
                  summary: `${ev.toolName} ${resolvedRel}`,
                  startedAt: Date.now(),
                },
              ],
            };
            broadcastActivity(sess);
            broadcast("rpc", {
              conversationId: sess.conversationId,
              event: {
                type: "tool_execution_start",
                toolCallId,
                toolName: uiToolName,
                args: uiArgs,
              },
            });
          },
          onAgentToolEnd: (ev) => {
            if (sess.abortToken !== runToken) return;
            const tracked = openAgentTools.get(ev.stepIndex);
            if (!tracked) return;
            openAgentTools.delete(ev.stepIndex);

            const outTxt = (ev.output || "").slice(0, 4000);
            broadcast("rpc", {
              conversationId: sess.conversationId,
              event: {
                type: "tool_execution_end",
                toolCallId: tracked.toolCallId,
                toolName: tracked.uiToolName,
                isError: Boolean(ev.isError),
                durationMs: ev.durationMs ?? 20,
                result: {
                  content: [{ type: "text", text: outTxt }],
                },
              },
            });

            allToolCalls.push({
              type: "toolCall",
              id: tracked.toolCallId,
              name: tracked.uiToolName,
              arguments: tracked.args,
            });
            allToolResults.push({
              toolCallId: tracked.toolCallId,
              text: outTxt,
              isError: Boolean(ev.isError),
            });

            if (
              AGY_WRITE_TOOLS.has(ev.toolName) &&
              !ev.isError &&
              tracked.targetPath &&
              fs.existsSync(tracked.targetPath)
            ) {
              const viewerInfo = resolveViewerRootAndRel(tracked.targetPath, [
                projectRoot,
                sess.cwd,
              ]);
              const touched: TouchedFileRecord = {
                root: viewerInfo.root,
                relPath: viewerInfo.relPath,
                fullPath: viewerInfo.fullPath,
                name: path.basename(viewerInfo.fullPath),
                action: ev.toolName === "write_to_file" ? "created" : "modified",
                updatedAt: Date.now(),
              };
              sess.touchedFiles.set(touched.fullPath, touched);
              patchedRelPaths.push(touched.relPath);
              broadcast("file_touched", {
                conversationId: sess.conversationId,
                file: touched,
              });
            }
          },
        }
      );

      if (sess.abortToken !== runToken) throw new Error("ABORTED");
      totalTurnUsage = addUsage(totalTurnUsage, turnRes.usage);
      if (turnRes.status !== "SUCCESS") {
        throw new Error(turnRes.error || `Deep Agent 오류 (${turnRes.status})`);
      }
      return stripPatchAndDirectivesFromMarkdown(turnRes.rawResponse, patchedRelPaths);
    };

    try {
      if (resolvedModel.gear === "eco") {
        // --- GEAR 1: ECO 1-SHOT (LongCodeZip Slicing + AST Outlines + CoD/TALE + Elastic Vision + AutoMix Escalation) ---
        const emptyWs = getPaths().emptyWorkspace;
        fs.mkdirSync(emptyWs, { recursive: true });

        const visionPolicy = computeElasticVisionPolicy({
          tier: routeDecision.tier,
          resolvedGear: resolvedModel.gear,
          isRetryOrDelta: isExplicitRetry,
          hadRecentVerifyFailure: Boolean(sess.lastFailureDelta),
          targetFileCount: initialEcoPlan ? initialEcoPlan.fullRelPaths.length : 0,
        });

        let promotedRelPaths: string[] = preselectedRanges
          ? Array.from(preselectedRanges.keys())
          : [];
        const forceUnslicedRelPaths = new Set<string>();
        const requestedLineRanges = new Map<string, LineRange[]>();
        if (preselectedRanges) {
          for (const [rel, ranges] of preselectedRanges.entries()) {
            requestedLineRanges.set(rel, [...ranges]);
          }
        }
        let lastTurnResText = "";

        for (let bounce = 0; bounce <= visionPolicy.maxBounces; bounce++) {
          if (sess.abortToken !== runToken) throw new Error("ABORTED");

          const warmState = agyManager.getWarmSentHashes(
            sess.conversationId,
            "eco",
            resolvedModel.slug,
            emptyWs
          );

          // Only attach Observation-Masked history on Turn 1 of a fresh/rotated warm process!
          const maskedHistory =
            !warmState.isWarmContinuation && priorMessages.length > 0
              ? buildObservationMaskedHistory(priorMessages, 6)
              : "";

          let finalPayload = "";
          let updatedWarmHashes = warmState.sentHashes;

          if (hasWorkspace && workspaceRoot) {
            const touchedRelPaths = Array.from(sess.touchedFiles.values()).map((t) => t.relPath);
            const ecoPlan =
              bounce === 0 && initialEcoPlan && !visionPolicy.useSerenaOneHop
                ? initialEcoPlan
                : await selectEcoContextPlan({
                    workspaceRoot,
                    scopeCwd: sess.cwd,
                    focusFilePath: conv?.isFile ? conv.scopePath : null,
                    userMessage: effectiveUserPrompt,
                    attachedFullPaths: attachments.map((a) => a.fullPath),
                    touchedRelPaths,
                    promotedRelPaths,
                    promotedByteCap: visionPolicy.promotedByteBudget,
                    treeMaxPaths: visionPolicy.treeMaxPaths,
                    useSerenaLsp: visionPolicy.useSerenaOneHop && bounce > 0,
                  });

            const taskBody = [
              externalAttachmentPromptSection,
              refWorkspacesPromptSection,
              maskedHistory,
              sess.thinkingLevel === "off"
                ? `${effectiveUserPrompt || "첨부한 파일을 분석해 주세요."}\n\n(Answer directly in concise Korean Markdown without generating diff patches.)`
                : `If modifying, creating, or deleting workspace files, wrap ALL file diffs inside \`[PIDEV-PATCH-V1]\` and \`[/PIDEV-PATCH-V1]\`. If no code changes are needed, answer directly in Markdown.\n\n${effectiveUserPrompt || "첨부한 파일을 확인해 주세요."}`,
            ]
              .filter(Boolean)
              .join("\n\n");

            const canStillBounce = bounce < visionPolicy.maxBounces && sess.thinkingLevel !== "off";
            const packed = contextPackager.packageEcoTurn({
              workspaceRoot,
              sessionScopeKey: sess.conversationId,
              fullRelPaths: ecoPlan.fullRelPaths,
              outlineRelPaths: ecoPlan.outlineRelPaths,
              workspaceTreeOverview: ecoPlan.workspaceTreeOverview,
              warmSessionSentHashes: warmState.sentHashes,
              includeTreeOverview: !warmState.isWarmContinuation,
              includePatchContract: sess.thinkingLevel !== "off",
              allowNeedFilesBounce: canStillBounce,
              userMessageForSlicing: effectiveUserPrompt,
              forceUnslicedRelPaths,
              requestedLineRanges,
              efficiencyDirective: routeDecision.efficiencyDirective,
              taskPrompt: taskBody,
            });

            finalPayload = packed.payload;
            updatedWarmHashes = packed.updatedWarmHashes;

            const sliceStep = emitToolStep(sess, {
              toolName: "find_context",
              args: {
                name_path_pattern:
                  bounce === 0
                    ? `${resolvedModel.slug} · 타깃 ${packed.transmittedFullFiles.length}개(슬라이스 ${packed.transmittedSlicedFiles.length}) · AST ${packed.transmittedOutlineFiles.length}개 · 캐시 ${packed.reusedWarmSessionFiles.length}개 (-${packed.savedPercent}%)`
                    : `탄력 시야 보충 로드 (#${bounce}/${visionPolicy.maxBounces}): ${promotedRelPaths.join(", ")}`,
              },
              outputText: [
                `RouteLLM Tier: ${routeDecision.tier} (score ${routeDecision.complexityScore}) -> ${resolvedModel.slug}${escalateModelSlug ? ` (AutoMix fallback: ${escalateModelSlug})` : ""}`,
                `Elastic Vision: ${visionPolicy.policyLabel}`,
                `Warm Session: ${warmState.isWarmContinuation ? "YES (cache_read hit)" : "INIT"}`,
                packed.transmittedFullFiles.length > 0
                  ? `Targets (${packed.transmittedFullFiles.length}, smart-sliced ${packed.transmittedSlicedFiles.length}): ${packed.transmittedFullFiles.join(", ")}`
                  : "",
                packed.transmittedOutlineFiles.length > 0
                  ? `AST Outlines (${packed.transmittedOutlineFiles.length}): ${packed.transmittedOutlineFiles.join(", ")}`
                  : "",
                packed.reusedWarmSessionFiles.length > 0
                  ? `Warm Cache Reused (${packed.reusedWarmSessionFiles.length}): ${packed.reusedWarmSessionFiles.join(", ")}`
                  : "",
                `Payload Estimate: ~${packed.tokenEstimate} tok (vs ~${packed.rawEquivalentTokens} raw unpruned tok)`,
              ]
                .filter(Boolean)
                .join("\n"),
            });
            allToolCalls.push(sliceStep.toolBlock);
            allToolResults.push(sliceStep.resultEntry);
          } else {
            finalPayload = [
              externalAttachmentPromptSection,
              maskedHistory,
              routeDecision.efficiencyDirective,
              effectiveUserPrompt || "첨부한 파일을 확인해 주세요.",
            ]
              .filter(Boolean)
              .join("\n\n");
          }

          sess.activity = {
            phase: "thinking",
            detail:
              bounce === 0
                ? `${resolvedModel.slug} 응답 생성 중...`
                : `보충 컨텍스트(#${bounce}) 반영 후 ${resolvedModel.slug} 생성 중...`,
            startedAt,
            lastEventAt: Date.now(),
            thinkingPreview: "",
            toolOutputPreview: "",
            activeTools: [],
          };
          broadcastActivity(sess);

          const turnRes = await agyManager.runTurn(
            {
              conversationId: sess.conversationId,
              gear: "eco",
              modelSlug: resolvedModel.slug,
              workspaceCwd: sess.cwd,
              prompt: finalPayload,
            },
            {
              onProseDelta: (delta) => {
                if (sess.abortToken !== runToken) return;
                sess.liveAssistantText += delta;
                turnLiveText += delta;
                sess.activity = {
                  phase: "responding",
                  detail: "응답 스트리밍 중...",
                  startedAt,
                  lastEventAt: Date.now(),
                  thinkingPreview: "",
                  toolOutputPreview: "",
                  activeTools: [],
                };
                broadcast("rpc", {
                  conversationId: sess.conversationId,
                  event: {
                    type: "message_update",
                    assistantMessageEvent: {
                      type: "text_delta",
                      delta,
                    },
                  },
                });
              },
              onPatchBuffering: () => {
                if (sess.abortToken !== runToken) return;
                sess.activity = {
                  phase: "tool_running",
                  detail: "코드 패치 블록 수신 중...",
                  startedAt,
                  lastEventAt: Date.now(),
                  thinkingPreview: "",
                  toolOutputPreview: "",
                  activeTools: [],
                };
                broadcastActivity(sess);
              },
            }
          );

          if (sess.abortToken !== runToken) throw new Error("ABORTED");

          totalTurnUsage = addUsage(totalTurnUsage, turnRes.usage);
          if (turnRes.status !== "SUCCESS") {
            throw new Error(turnRes.error || `agy 호출 실패 (${turnRes.status})`);
          }

          agyManager.commitWarmSentHashes(sess.conversationId, updatedWarmHashes);
          lastTurnResText = turnRes.rawResponse;

          // Elastic `[NEED_FILES]` escape hatch (`bounce < visionPolicy.maxBounces`, deduplicated against warm hashes)
          if (bounce < visionPolicy.maxBounces && hasWorkspace && workspaceRoot) {
            const rawReqs = parseNeedFilesRequests(turnRes.rawResponse);
            const reqItems = filterNewNeedFilesRequests({
              requests: rawReqs,
              workspaceRoot,
              alreadyForcedFull: forceUnslicedRelPaths,
              alreadyRequestedRanges: requestedLineRanges,
              warmSentHashes: updatedWarmHashes,
            });
            if (reqItems.length > 0) {
              const nextPromoted = new Set(promotedRelPaths);
              for (const item of reqItems) {
                nextPromoted.add(item.relPath);
                if (item.startLine && item.endLine) {
                  const list = requestedLineRanges.get(item.relPath) || [];
                  list.push({ startLine: item.startLine, endLine: item.endLine });
                  requestedLineRanges.set(item.relPath, list);
                } else {
                  forceUnslicedRelPaths.add(item.relPath);
                }
              }
              promotedRelPaths = Array.from(nextPromoted);
              continue;
            }
          }
          break;
        }

        // Apply `[PIDEV-PATCH-V1]` or unified diff locally at 0 Antigravity quota!
        const canApplyPatch =
          hasWorkspace &&
          Boolean(workspaceRoot) &&
          sess.thinkingLevel !== "off" &&
          detectValidPatchForWorkspace(lastTurnResText, workspaceRoot);

        let cascadeOutcome: { passed: boolean; failureDelta: string | null } = {
          passed: true,
          failureDelta: null,
        };
        if (canApplyPatch && workspaceRoot) {
          cascadeOutcome = await applyAndVerifyLocalCascade({
            sess,
            runToken,
            startedAt,
            workspaceRoot,
            projectRoot,
            rawReplyText: lastTurnResText,
            resolvedModelSlug: resolvedModel.slug,
            escalateModelSlug,
            forceRunVerify: routeDecision.runVerifyGate,
            suppressManualRetryNote: routeDecision.allowAgentEscalation,
            settings,
            allToolCalls,
            allToolResults,
            patchedRelPaths,
            extraMarkdownNotes,
            onExtraUsage: (u) => {
              totalTurnUsage = addUsage(totalTurnUsage, u);
            },
          });
        }

        // `range: Auto` safety net #1: if Eco refused because tools/commands were denied,
        // seamlessly re-run ONCE in Agent mode (with full tool access), then return to Eco on next turn!
        const hitToolDenial = !canApplyPatch && detectToolDeniedRefusal(lastTurnResText);
        if (
          hitToolDenial &&
          routeDecision.allowAgentEscalation &&
          sess.abortToken === runToken
        ) {
          if (sess.liveAssistantText) {
            sess.liveAssistantText = "";
            turnLiveText = "";
            broadcast("rpc", {
              conversationId: sess.conversationId,
              event: { type: "reset_live_assistant" },
            });
          }
          const agentRetryPrompt = [
            externalAttachmentPromptSection,
            effectiveUserPrompt || "첨부한 파일을 확인해 주세요.",
          ]
            .filter(Boolean)
            .join("\n\n");
          finalAssistantMd = await runDeepAgentTurn(
            agentRetryPrompt,
            agentEscalationSlug,
            "Eco 도구 제한 감지 → Agent 자동 승격 실행 (완료 후 다음 턴 Eco 자동 복귀)"
          );
        } else if (
          // `range: Auto` safety net #2: if Eco (+ AutoMix Neon) STILL failed local VerifyGate,
          // escalate ONCE to Agent with the compressed failure delta, then next turn returns to Eco automatically!
          routeDecision.allowAgentEscalation &&
          !cascadeOutcome.passed &&
          cascadeOutcome.failureDelta &&
          sess.abortToken === runToken
        ) {
          const escalationPrompt = [
            "Eco 1-Shot 패치 후 로컬 검증에서 오류가 남아 1회 한정 Agent 자동 승격으로 전환되었습니다.",
            "아래 압축된 오류 로그를 기준으로 최소한의 탐색과 수정으로 오류를 끝까지 해결하세요.",
            "",
            cascadeOutcome.failureDelta,
            "",
            `원래 사용자 요청: ${effectiveUserPrompt}`,
          ].join("\n");
          const agentFollowupMd = await runDeepAgentTurn(
            escalationPrompt,
            agentEscalationSlug,
            "Eco + AutoMix 검증 미통과 → Agent 1회 자동 승격 (해결 후 다음 턴 Eco 자동 복귀)"
          );
          sess.lastFailureDelta = null;
          finalAssistantMd = [agentFollowupMd, ...extraMarkdownNotes].filter(Boolean).join("\n\n");
        } else {
          if (hitToolDenial && routeDecision.selectedRange === "eco") {
            extraMarkdownNotes.push(
              "> **[안내]** 현재 `range: Eco` 고정 모드라 터미널·도구 실행이 차단되어 있습니다. 하단 `range`를 `Auto` 또는 `Agent`로 바꾸면 바로 실행됩니다."
            );
          }
          const cleanBody = stripPatchAndDirectivesFromMarkdown(lastTurnResText, patchedRelPaths);
          finalAssistantMd = [cleanBody, ...extraMarkdownNotes].filter(Boolean).join("\n\n");
        }
      } else {
        // --- GEAR 2: DEEP AGENT (Explicit `range: Agent` or `range: Auto` deep-task escalation) ---
        const agentPrompt = [
          externalAttachmentPromptSection,
          convRefWorkspaces.length > 0
            ? `[참고 워크스페이스 (읽기 참고용 — --add-dir 권한 부여됨)]\n${convRefWorkspaces.map((d) => `- ${d}`).join("\n")}`
            : "",
          effectiveUserPrompt || "첨부한 파일을 확인해 주세요.",
        ]
          .filter(Boolean)
          .join("\n\n");

        finalAssistantMd = await runDeepAgentTurn(
          agentPrompt,
          resolvedModel.slug,
          routeDecision.agentReason
        );
      }

      if (!finalAssistantMd || !finalAssistantMd.trim()) {
        finalAssistantMd = buildFallbackCompletionMarkdown({
          patchedRelPaths,
          toolCount: allToolCalls.length,
        });
      }

      // Append any post-patch notes (e.g. file links or verify notes) that weren't streamed yet
      if (finalAssistantMd.length > sess.liveAssistantText.length && finalAssistantMd.startsWith(sess.liveAssistantText)) {
        const tailDelta = finalAssistantMd.slice(sess.liveAssistantText.length);
        sess.liveAssistantText = finalAssistantMd;
        turnLiveText = finalAssistantMd;
        broadcast("rpc", {
          conversationId: sess.conversationId,
          event: {
            type: "message_update",
            assistantMessageEvent: {
              type: "text_delta",
              delta: tailDelta,
            },
          },
        });
      } else if (!sess.liveAssistantText && finalAssistantMd) {
        sess.liveAssistantText = finalAssistantMd;
        turnLiveText = finalAssistantMd;
        broadcast("rpc", {
          conversationId: sess.conversationId,
          event: {
            type: "message_update",
            assistantMessageEvent: {
              type: "text_delta",
              delta: finalAssistantMd,
            },
          },
        });
      }

      // Persist turn to `.jsonl` transcript with real `agy` token & cache_read_tokens telemetry!
      if (!sess.noSession) {
        if (allToolCalls.length > 0) {
          appendSessionMessage(sess.conversationId, sess.cwd, {
            role: "assistant",
            content: allToolCalls,
          });
          for (const tr of allToolResults) {
            appendSessionMessage(sess.conversationId, sess.cwd, {
              role: "toolResult",
              toolCallId: tr.toolCallId,
              isError: tr.isError,
              content: [{ type: "text", text: tr.text }],
            });
          }
        }

        appendSessionMessage(sess.conversationId, sess.cwd, {
          role: "assistant",
          content: [{ type: "text", text: finalAssistantMd }],
          usage: {
            input: totalTurnUsage.inputTokens,
            output: totalTurnUsage.outputTokens + totalTurnUsage.thinkingTokens,
            cacheRead: totalTurnUsage.cacheReadTokens,
            totalTokens:
              totalTurnUsage.totalTokens ||
              totalTurnUsage.inputTokens + totalTurnUsage.outputTokens,
          },
        });

        // 0ms Local-First telemetry recording (`dirty = true` + 60s idle debounce)
        syncEngine.recordTurnUsageLocalFirst({
          inputTokens: totalTurnUsage.inputTokens,
          outputTokens: totalTurnUsage.outputTokens + totalTurnUsage.thinkingTokens,
          cacheReadTokens: totalTurnUsage.cacheReadTokens,
          totalTokens:
            totalTurnUsage.totalTokens ||
            totalTurnUsage.inputTokens + totalTurnUsage.outputTokens,
        });

        if (sess.activeTurnTracker) {
          finalizeTurnTracker(sess.activeTurnTracker);
          sess.activeTurnTracker = null;
        }
      }

      // Refresh live Antigravity quota in background after turn settles
      void quotaService.getQuotaSnapshot(true).then(() => {
        broadcast("auth-done", { refreshedAt: Date.now() });
      });
      auditor.onImplementationTurnFinished(sess.conversationId, patchedRelPaths);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      hadError = msg !== "ABORTED";
      if (msg !== "ABORTED") {
        const errMd = `> **오류:** ${msg}`;
        broadcast("rpc", {
          conversationId: sess.conversationId,
          event: {
            type: "message_update",
            assistantMessageEvent: {
              type: "text_delta",
              delta: (turnLiveText ? "\n\n" : "") + errMd,
            },
          },
        });
        if (!sess.noSession) {
          appendSessionMessage(sess.conversationId, sess.cwd, {
            role: "assistant",
            content: [
              {
                type: "text",
                text: (turnLiveText ? turnLiveText + "\n\n" : "") + errMd,
              },
            ],
          });
        }
      } else if (!sess.noSession && sess.suppressAbortPersistToken !== runToken) {
        if (allToolCalls.length > 0) {
          appendSessionMessage(sess.conversationId, sess.cwd, {
            role: "assistant",
            content: allToolCalls,
          });
          for (const tr of allToolResults) {
            appendSessionMessage(sess.conversationId, sess.cwd, {
              role: "toolResult",
              toolCallId: tr.toolCallId,
              isError: tr.isError,
              content: [{ type: "text", text: tr.text }],
            });
          }
        }
        appendSessionMessage(sess.conversationId, sess.cwd, {
          role: "assistant",
          content: [
            {
              type: "text",
              text:
                (turnLiveText.trim() ? turnLiveText + "\n\n" : "") +
                "> **작업 중단:** 사용자 요청으로 작업이 중단되었습니다.",
            },
          ],
        });
      }
      if (sess.activeTurnTracker) {
        finalizeTurnTracker(sess.activeTurnTracker);
        sess.activeTurnTracker = null;
      }
    } finally {
      if (sess.abortToken === runToken) {
        const preview = extractCompletionPreview(turnLiveText || sess.liveAssistantText);
        const queueRemaining = sess.queue.length;
        const durationMs = Math.max(0, Date.now() - turnStartedAt);

        sess.isStreaming = false;
        sess.liveAssistantText = "";
        sess.liveThinkingText = "";
        sess.activity = null;

        if (!sess.noSession && queueRemaining === 0) {
          completedConvs.add(sess.conversationId);
        }

        broadcastActivity(sess);
        broadcastStatus();
        broadcast("rpc", {
          conversationId: sess.conversationId,
          event: {
            type: "agent_settled",
            preview,
            queueRemaining,
            durationMs,
            toolCount: allToolCalls.length,
            patchedCount: patchedRelPaths.length,
            isError: hadError,
          },
        });

        if (sess.pendingInvalidate) {
          sess.pendingInvalidate = false;
          agyManager.invalidateConversation(sess.conversationId);
        }

        // Auto-dispatch next queued prompt if user queued messages while streaming
        if (sess.queue.length > 0) {
          const next = sess.queue.shift()!;
          broadcast("queue", { conversationId: sess.conversationId, queue: sess.queue });
          broadcast("queue_dispatched", {
            conversationId: sess.conversationId,
            item: next,
            mode: "prompt",
          });
          void dispatchInAppAgyPrompt(sess, next.message, next.attachments || []);
        }
      }
    }
  }

  async function applyAndVerifyLocalCascade(params: {
    sess: CompatSession;
    runToken: number;
    startedAt: number;
    workspaceRoot: string;
    projectRoot: string | null;
    rawReplyText: string;
    resolvedModelSlug: string;
    escalateModelSlug?: string | null;
    forceRunVerify?: boolean;
    suppressManualRetryNote?: boolean;
    settings: ReturnType<typeof getEffectiveSettings>;
    allToolCalls: SessionMessageBlock[];
    allToolResults: Array<{ toolCallId: string; text: string; isError: boolean }>;
    patchedRelPaths: string[];
    extraMarkdownNotes: string[];
    onExtraUsage: (u: AgyTurnUsage) => void;
  }): Promise<{ passed: boolean; failureDelta: string | null }> {
    const {
      sess,
      runToken,
      startedAt,
      workspaceRoot,
      projectRoot,
      settings,
      allToolCalls,
      allToolResults,
      patchedRelPaths,
      extraMarkdownNotes,
    } = params;

    const shotId = `shot-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
    sess.activity = {
      phase: "tool_running",
      detail: "로컬 0쿼터 Cascade 패치 적용 중 (mpatch → Fuzzy-TS → Neural-1.7B)...",
      startedAt,
      lastEventAt: Date.now(),
      thinkingPreview: "",
      toolOutputPreview: "",
      activeTools: [],
    };
    broadcastActivity(sess);

    const preview = await previewCascadePatch(workspaceRoot, params.rawReplyText, settings);

    if (sess.activeTurnTracker) {
      for (const out of preview.outcomes) {
        capturePrePatchFileImage(sess.activeTurnTracker, out.fullPath, out.relPath);
      }
    }

    commitEvaluatedOutcomesToDisk(
      workspaceRoot,
      shotId,
      preview.outcomes,
      checkpointManager
    );

    // Invalidate warm hash entries for modified files so follow-up turns send updated disk delta
    const emptyWs = getPaths().emptyWorkspace;
    const warmState = agyManager.getWarmSentHashes(
      sess.conversationId,
      "eco",
      params.resolvedModelSlug,
      emptyWs
    );
    if (warmState.sentHashes.size > 0) {
      for (const out of preview.outcomes) {
        if (out.applied) {
          warmState.sentHashes.delete(out.relPath);
        }
      }
      agyManager.commitWarmSentHashes(sess.conversationId, warmState.sentHashes);
    }

    for (const out of preview.outcomes) {
      const toolName = out.operation === "create" ? "write" : "edit";
      const step = emitToolStep(sess, {
        toolName,
        args: {
          path: out.relPath,
          matcher: out.stage,
          operation: out.operation,
        },
        isError: out.needsManualMerge,
        outputText: out.needsManualMerge
          ? `[수동 병합 필요] 자동 매칭 보류 (원본 보존됨): ${out.error || ""}\n\n${out.rawPatchSnippet}`
          : `[${out.stage}] ${out.operation.toUpperCase()} 적용 완료 (${out.relPath}, EOL: ${out.eol})`,
      });
      allToolCalls.push(step.toolBlock);
      allToolResults.push(step.resultEntry);

      if (out.applied && !out.needsManualMerge) {
        patchedRelPaths.push(out.relPath);
        if (out.operation !== "delete" && fs.existsSync(out.fullPath)) {
          const viewerInfo = resolveViewerRootAndRel(out.fullPath, [projectRoot, sess.cwd]);
          const touched: TouchedFileRecord = {
            root: viewerInfo.root,
            relPath: viewerInfo.relPath,
            fullPath: viewerInfo.fullPath,
            name: path.basename(viewerInfo.fullPath),
            action: out.operation === "create" ? "created" : "modified",
            updatedAt: Date.now(),
          };
          sess.touchedFiles.set(touched.fullPath, touched);
          broadcast("file_touched", {
            conversationId: sess.conversationId,
            file: touched,
          });
        }
      } else if (out.needsManualMerge) {
        if (!params.suppressManualRetryNote) {
          extraMarkdownNotes.push(
            `> **[수동 병합 필요]** \`${out.relPath}\` 파일은 컨텍스트 차이가 커서 원본을 보존했습니다. 상단 \`STEPS\` 카드의 패치 스니펫을 참고해 우측 에디터(\`Ctrl+S\`)에서 반영하세요.`
          );
        }
      }
    }

    const manualMergeFailures = preview.outcomes.filter((o) => o.needsManualMerge);
    if (manualMergeFailures.length > 0 && params.suppressManualRetryNote) {
      const mergeDelta = manualMergeFailures
        .map(
          (o) =>
            `Patch match failed for ${o.relPath}: ${o.error || "context mismatch"}\n${o.rawPatchSnippet.slice(0, 1200)}`
        )
        .join("\n\n");
      return { passed: false, failureDelta: mergeDelta };
    }

    const shouldVerify =
      patchedRelPaths.length > 0 &&
      (Boolean(params.forceRunVerify) ||
        sess.thinkingLevel === "auto" ||
        sess.thinkingLevel === "medium" ||
        sess.thinkingLevel === "high") &&
      settings.verifyEnabled;

    if (!shouldVerify || sess.abortToken !== runToken) {
      return { passed: true, failureDelta: null };
    }

    const effectiveVerifyCmd =
      settings.verifyCommand || detectRecommendedVerifyCommand(workspaceRoot);
    sess.activity = {
      phase: "tool_running",
      detail: `0쿼터 자동 검증 실행 중 (Serena LSP${effectiveVerifyCmd ? ` + ${effectiveVerifyCmd}` : ""})...`,
      startedAt,
      lastEventAt: Date.now(),
      thinkingPreview: "",
      toolOutputPreview: "",
      activeTools: [],
    };
    broadcastActivity(sess);

    let report = await runVerifyGate(workspaceRoot, patchedRelPaths, {
      ...settings,
      verifyCommand: effectiveVerifyCmd,
      verifyEnabled: true,
    });

    const verifyStep = emitToolStep(sess, {
      toolName: "bash",
      args: {
        command: effectiveVerifyCmd
          ? `verify: serena-lsp + ${effectiveVerifyCmd}`
          : "verify: serena-lsp diagnostics",
      },
      isError: !report.passed,
      durationMs: report.durationMs,
      outputText: [
        `Status: ${report.status} (${report.durationMs}ms)`,
        report.serenaErrors.length > 0
          ? `Diagnostics (${report.serenaErrors.length}):\n` +
            report.serenaErrors.map((d) => `  - ${d.relPath}:${d.line}: ${d.message}`).join("\n")
          : "Serena LSP Errors: 0",
        report.compressedLog ? `\nOutput (${report.compressedBy}):\n${report.compressedLog}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    });
    allToolCalls.push(verifyStep.toolBlock);
    allToolResults.push(verifyStep.resultEntry);

    // 1. Try 0-Quota Local Ollama Micro-Repair first (`<= 3` localized errors, `MAX_MICRO_RETRIES = 2`)
    if (!report.passed && (sess.thinkingLevel === "high" || settings.tier1AutoRepair)) {
      sess.activity = {
        phase: "tool_running",
        detail: "0쿼터 로컬 Ollama 마이크로 수리 시도 중...",
        startedAt,
        lastEventAt: Date.now(),
        thinkingPreview: "",
        toolOutputPreview: "",
        activeTools: [],
      };
      broadcastActivity(sess);

      const tier1 = await runTier1MicroRepairLoop(
        workspaceRoot,
        preview.outcomes,
        report,
        {
          ...settings,
          verifyCommand: effectiveVerifyCmd,
          tier1AutoRepair: true,
        }
      );
      report = tier1.finalReport;

      for (const att of tier1.attempts) {
        const t1Step = emitToolStep(sess, {
          toolName: "edit",
          args: {
            path: att.patchedFiles.join(", ") || "tier1-micro-repair",
            attempt: att.attempt,
            model: att.model,
          },
          isError: !att.passed,
          outputText: `[Tier-1 로컬 수리 #${att.attempt} · ${att.model}] ${att.summary}`,
        });
        allToolCalls.push(t1Step.toolBlock);
        allToolResults.push(t1Step.resultEntry);
      }
    }

    // 2. AutoMix Oracle Escalation / Failure-Delta Self-Healing (escalates Hydrogen -> Neon automatically when Auto!)
    if (!report.passed) {
      const deltaPrompt = await buildTier2FailureDeltaPrompt(
        workspaceRoot,
        preview.outcomes,
        report
      );
      sess.lastFailureDelta = deltaPrompt;

      const shouldAutoHealOrEscalate =
        (Boolean(params.escalateModelSlug) || settings.tier2AutoReload) &&
        sess.abortToken === runToken;

      if (shouldAutoHealOrEscalate) {
        const healSlug = params.escalateModelSlug || params.resolvedModelSlug;
        sess.activity = {
          phase: "thinking",
          detail: params.escalateModelSlug
            ? `AutoMix 검증 승격 중 (${params.resolvedModelSlug} → ${healSlug})...`
            : "검증 오류 자동 수리 중 (압축 Failure-Delta 1회 호출)...",
          startedAt,
          lastEventAt: Date.now(),
          thinkingPreview: "",
          toolOutputPreview: "",
          activeTools: [],
        };
        broadcastActivity(sess);

        const healRes = await agyManager.runTurn({
          conversationId: sess.conversationId,
          gear: "eco",
          modelSlug: healSlug,
          workspaceCwd: sess.cwd,
          prompt: deltaPrompt,
        });
        params.onExtraUsage(healRes.usage);

        if (
          healRes.status === "SUCCESS" &&
          detectValidPatchForWorkspace(healRes.rawResponse, workspaceRoot)
        ) {
          const healPreview = await previewCascadePatch(
            workspaceRoot,
            healRes.rawResponse,
            settings
          );
          if (sess.activeTurnTracker) {
            for (const ho of healPreview.outcomes) {
              capturePrePatchFileImage(sess.activeTurnTracker, ho.fullPath, ho.relPath);
            }
          }
          commitEvaluatedOutcomesToDisk(
            workspaceRoot,
            `${shotId}-heal`,
            healPreview.outcomes,
            checkpointManager
          );
          const healedRels = healPreview.outcomes
            .filter((ho) => ho.applied)
            .map((ho) => ho.relPath);
          if (healedRels.length > 0) {
            agyManager.evictWarmFileHashes(sess.conversationId, healedRels);
          }
          for (const ho of healPreview.outcomes) {
            if (ho.applied && !ho.needsManualMerge && !patchedRelPaths.includes(ho.relPath)) {
              patchedRelPaths.push(ho.relPath);
            }
          }
          const reVerify = await runVerifyGate(workspaceRoot, patchedRelPaths, {
            ...settings,
            verifyCommand: effectiveVerifyCmd,
            verifyEnabled: true,
          });
          const healStep = emitToolStep(sess, {
            toolName: "edit",
            args: { path: patchedRelPaths.join(", "), stage: "auto-heal-delta" },
            isError: !reVerify.passed,
            outputText: `Failure-Delta 인앱 자동 수리 결과: ${reVerify.status}`,
          });
          allToolCalls.push(healStep.toolBlock);
          allToolResults.push(healStep.resultEntry);

          if (reVerify.passed) {
            sess.lastFailureDelta = null;
            return { passed: true, failureDelta: null };
          } else {
            const nextDelta = await buildTier2FailureDeltaPrompt(
              workspaceRoot,
              healPreview.outcomes,
              reVerify
            );
            sess.lastFailureDelta = nextDelta;
            if (!params.suppressManualRetryNote) {
              extraMarkdownNotes.push(
                `> **[검증 경고]** 자동 수리 후에도 진단을 통과하지 못했습니다. 채팅창에 \`/retry\` 를 입력하면 추가 수리를 진행합니다.`
              );
            }
            return { passed: false, failureDelta: nextDelta };
          }
        }
      } else if (!params.suppressManualRetryNote) {
        extraMarkdownNotes.push(
          `> **[자동 검증 실패]** 진단 오류가 감지되었습니다. 채팅창에 \`/retry\` 를 입력하면 압축 에러 로그(Failure-Delta)로 즉시 수리합니다.`
        );
      }
      return { passed: false, failureDelta: deltaPrompt };
    } else {
      sess.lastFailureDelta = null;
      return { passed: true, failureDelta: null };
    }
  }

  function openCompatSession(
    conv: ConversationEntry,
    opts: { passive?: boolean; isNew?: boolean } = {}
  ) {
    if (!opts.passive) {
      activeCwd = conv.cwd;
      activeConversationId = conv.id;
      completedConvs.delete(conv.id);
    }

    const sess = ensureSessionObject(conv);
    if (!opts.isNew && sess.touchedFiles.size === 0) {
      restoreTouchedFilesFromHistory(sess);
    }
    const messages = opts.isNew ? [] : readSessionMessages(conv.id);
    const modelOpt = findUiModelOption(sess.uiModelId);

    const stateData = {
      model: {
        provider: modelOpt.provider,
        id: modelOpt.id,
      },
      thinkingLevel: sess.thinkingLevel,
      isStreaming: sess.isStreaming,
    };

    if (!opts.passive) {
      broadcastStatus({ state: stateData });
    }
    return {
      state: stateData,
      messages,
      models: DEFAULT_UI_MODELS,
      queue: sess.queue,
      liveAssistantText: sess.liveAssistantText,
      liveThinkingText: sess.liveThinkingText,
      activity: sess.activity,
      touchedFiles: Array.from(sess.touchedFiles.values()),
    };
  }

  ptyManager.on("data", (ev) => {
    broadcast("pty_data", ev);
  });

  ptyManager.on("exit", (ev) => {
    broadcast("pty_exit", ev);
  });

  const bridgeService = new SessionBridgeService({
    hostGateway,
    agyRunner: agyManager,
    resolveEcoModelSlug: () =>
      quotaService.resolveConcreteModelSlug("eco:gemini-4-hydrogen", "low").slug,
    broadcast,
    appendTimelineMessage: (convId, role, text) => {
      const conv = getConvMeta(convId);
      if (!conv) return;
      appendSessionMessage(convId, conv.cwd, {
        role,
        content: role === "user" ? text : [{ type: "text", text }],
      });
    },
  });

  const bridgeRouter = createBridgeRouter({
    bridgeService,
    onAfterBridgePromptToSession: async ({ conversationId, followUpPrompt }) => {
      const conv = getConvMeta(conversationId);
      if (!conv) return;
      const sess = ensureSessionObject(conv);
      if (sess.isStreaming) {
        sess.queue.push({
          id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          message: followUpPrompt,
          attachments: [],
          createdAt: Date.now(),
        });
        broadcast("queue", { conversationId: sess.conversationId, queue: sess.queue });
      } else {
        void dispatchInAppAgyPrompt(sess, followUpPrompt, []);
      }
    },
    readJsonBody,
    sendJson,
  });

  const syncRouter = createSyncRouter({
    syncEngine,
    hostGateway,
    resolveActiveWorkspaceRoot: (explicitRoot, convId) => {
      if (explicitRoot && fs.existsSync(explicitRoot)) return explicitRoot;
      if (convId) {
        const cr = resolveConvWorkspaceRoot(convId);
        if (cr && fs.existsSync(cr)) return cr;
      }
      if (activeConversationId) {
        const cr = resolveConvWorkspaceRoot(activeConversationId);
        if (cr && fs.existsSync(cr)) return cr;
      }
      if (activeCwd && activeCwd !== getPaths().emptyWorkspace && fs.existsSync(activeCwd)) {
        return activeCwd;
      }
      return null;
    },
    readJsonBody,
    sendJson,
  });

  // --- HTTP & SSE Server ---
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const pathname = url.pathname;

    // Daemon Bearer-Token Authentication Guard (when bound for remote LAN/Tailscale/SSH control)
    const remoteAddr = String(req.socket.remoteAddress || "");
    const isLoopbackPeer =
      remoteAddr === "127.0.0.1" || remoteAddr === "::1" || remoteAddr === "::ffff:127.0.0.1";
    if (
      requiredAuthToken &&
      pathname.startsWith("/api/") &&
      !(opts.loopbackBypassAuth && isLoopbackPeer)
    ) {
      const authHdr = String(req.headers.authorization || "");
      const bearer = authHdr.toLowerCase().startsWith("bearer ")
        ? authHdr.slice(7).trim()
        : "";
      const xToken = String(req.headers["x-pidev-token"] || "").trim();
      const queryToken = (url.searchParams.get("token") || "").trim();
      const candidate = bearer || xToken || queryToken;
      if (!verifyBearerTokenConstantTime(requiredAuthToken, candidate)) {
        res.writeHead(401, {
          "Content-Type": "application/json; charset=utf-8",
          "WWW-Authenticate": 'Bearer realm="pidevd"',
        });
        res.end(JSON.stringify({ error: "Unauthorized: 유효한 pidevd 페어링 토큰이 필요합니다." }));
        return;
      }
    }

    if (await hostRouter.handle(req, res, url, pathname)) {
      return;
    }

    if (await bridgeRouter.handle(req, res, url, pathname)) {
      return;
    }

    if (await syncRouter.handle(req, res, url, pathname)) {
      return;
    }

    if (pathname.startsWith("/api/auditor/") && (await auditor.handle(req, res, url, pathname))) {
      return;
    }

    if (req.method === "GET" && pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(fs.readFileSync(indexHtmlPath, "utf8"));
      return;
    }

    if (req.method === "GET" && pathname.startsWith("/fonts/")) {
      const fileName = path.basename(decodeURIComponent(pathname.slice("/fonts/".length)));
      const ext = path.extname(fileName).toLowerCase();
      const mime = MIME_MAP[ext];
      const fontPath = path.join(fontsDir, fileName);
      if (mime && fs.existsSync(fontPath) && fs.statSync(fontPath).isFile()) {
        res.writeHead(200, {
          "Content-Type": mime,
          "Cache-Control": "public, max-age=31536000, immutable",
        });
        fs.createReadStream(fontPath).pipe(res);
        return;
      }
      res.writeHead(404);
      res.end("Font not found");
      return;
    }

    if (req.method === "GET" && pathname.startsWith("/bundle/")) {
      const fileName = path.basename(decodeURIComponent(pathname.slice("/bundle/".length)));
      const ext = path.extname(fileName).toLowerCase();
      const mime = MIME_MAP[ext] || "application/octet-stream";
      const target = path.join(bundleDir, fileName);
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        res.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-cache" });
        fs.createReadStream(target).pipe(res);
        return;
      }
      res.writeHead(404);
      res.end("Bundle asset not found");
      return;
    }

    if (req.method === "GET" && pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const activeSess = activeConversationId ? sessions.get(activeConversationId) : null;
      res.write(
        `event: status\ndata: ${JSON.stringify({
          activeCwd,
          activeConversationId,
          running: true,
          isStreaming: Boolean(activeSess?.isStreaming),
          runningConvs: getRunningConvs(),
          completedConvs: Array.from(completedConvs),
          runningActivities: getRunningActivities(),
          activity: activeSess?.activity || null,
        })}\n\n`
      );
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    // --- Workspace & Conversations ---
    if (req.method === "GET" && pathname === "/api/workspace") {
      const store = loadCompatStore();
      sendJson(res, 200, {
        ...store,
        activeConversationId,
        activeCwd,
        running: true,
        runningConvs: getRunningConvs(),
        completedConvs: Array.from(completedConvs),
        runningActivities: getRunningActivities(),
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/fs/browse") {
      try {
        const homePath = os.homedir();
        const rawPath = (url.searchParams.get("path") || "").trim();
        const showHidden = url.searchParams.get("showHidden") === "1";
        const targetDir = path.resolve(rawPath || homePath);
        if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
          sendJson(res, 400, { error: `Directory not found: ${targetDir}` });
          return;
        }
        const dirents = fs.readdirSync(targetDir, { withFileTypes: true });
        const entries: Array<{ name: string; path: string; isDir: boolean }> = [];
        for (const d of dirents) {
          if (!showHidden && d.name.startsWith(".")) continue;
          let isDir = d.isDirectory();
          const full = path.join(targetDir, d.name);
          if (!isDir && d.isSymbolicLink()) {
            try {
              isDir = fs.statSync(full).isDirectory();
            } catch {
              isDir = false;
            }
          }
          if (!isDir) continue;
          entries.push({ name: d.name, path: full, isDir: true });
        }
        entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
        const parentCand = path.dirname(targetDir);
        const parentPath = parentCand && parentCand !== targetDir ? parentCand : null;
        sendJson(res, 200, {
          ok: true,
          currentPath: targetDir,
          parentPath,
          homePath,
          entries,
        });
      } catch (err) {
        sendJson(res, 400, { error: (err as Error).message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/projects") {
      try {
        const body = await readJsonBody(req);
        const { project, store } = addCompatProject(String(body.path || ""));
        broadcast("workspace", store);
        sendJson(res, 200, { ok: true, project, ...store });
      } catch (e) {
        sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    const delProjMatch = req.method === "DELETE" && pathname.match(/^\/api\/projects\/([^/]+)$/);
    if (delProjMatch) {
      const delId = decodeURIComponent(delProjMatch[1]);
      const prevStore = loadCompatStore();
      for (const c of prevStore.conversations) {
        if (c.projectId === delId) {
          agyManager.invalidateConversation(c.id);
          completedConvs.delete(c.id);
          deleteConversationCheckpoints(c.id);
          sessions.delete(c.id);
          if (activeConversationId === c.id) {
            activeConversationId = null;
            activeCwd = null;
          }
        }
      }
      const store = removeCompatProject(delId);
      broadcast("workspace", store);
      broadcastStatus();
      sendJson(res, 200, { ok: true, ...store });
      return;
    }

    if (req.method === "POST" && pathname === "/api/scope/select") {
      try {
        const body = await readJsonBody(req);
        const { scopePath, cwd, isFile } = resolveScope(
          (body.projectId as string) || null,
          (body.scopePath as string) || null
        );
        const store = loadCompatStore();
        activeCwd = cwd;
        activeConversationId = null;
        broadcastStatus();
        sendJson(res, 200, {
          ok: true,
          projectId: body.projectId || null,
          scopePath,
          cwd,
          isFile,
          ...store,
        });
      } catch (e) {
        sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/conversations") {
      try {
        const body = await readJsonBody(req);
        const { conversation, store } = createConversation({
          projectId: (body.projectId as string) || null,
          scopePath: (body.scopePath as string) || null,
          title: body.title as string | undefined,
        });
        const session = openCompatSession(conversation, { isNew: true });
        broadcast("workspace", store);
        sendJson(res, 200, { ok: true, conversation, ...store, ...session });
      } catch (e) {
        sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    const ackConvMatch =
      req.method === "POST" && pathname.match(/^\/api\/conversations\/([^/]+)\/ack$/);
    if (ackConvMatch) {
      const convId = decodeURIComponent(ackConvMatch[1]);
      if (completedConvs.delete(convId)) broadcastStatus();
      sendJson(res, 200, { ok: true, completedConvs: Array.from(completedConvs) });
      return;
    }

    const openConvMatch =
      req.method === "POST" && pathname.match(/^\/api\/conversations\/([^/]+)\/open$/);
    if (openConvMatch) {
      try {
        const convId = decodeURIComponent(openConvMatch[1]);
        const passive = url.searchParams.get("passive") === "1";
        const store = loadCompatStore();
        const conv = store.conversations.find((c) => c.id === convId);
        if (!conv) return sendJson(res, 404, { error: "대화를 찾을 수 없습니다." });
        if (!fs.existsSync(conv.cwd)) {
          return sendJson(res, 400, { error: `작업 경로가 존재하지 않습니다: ${conv.cwd}` });
        }
        const session = openCompatSession(conv, { passive });
        sendJson(res, 200, { ok: true, conversation: conv, ...session });
      } catch (e) {
        sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    const refWsMatch =
      req.method === "POST" && pathname.match(/^\/api\/conversations\/([^/]+)\/refs$/);
    if (refWsMatch) {
      try {
        const convId = decodeURIComponent(refWsMatch[1]);
        const body = await readJsonBody(req);
        const { conversation, store } = updateConversationRefWorkspaces(convId, {
          addPath: typeof body.addPath === "string" ? body.addPath : undefined,
          removePath: typeof body.removePath === "string" ? body.removePath : undefined,
          setPaths: Array.isArray(body.refWorkspaces)
            ? (body.refWorkspaces as string[])
            : undefined,
        });
        broadcast("workspace", store);
        sendJson(res, 200, { ok: true, conversation, ...store });
      } catch (e) {
        sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    const renameConvMatch =
      req.method === "POST" && pathname.match(/^\/api\/conversations\/([^/]+)\/rename$/);
    if (renameConvMatch) {
      try {
        const convId = decodeURIComponent(renameConvMatch[1]);
        const body = await readJsonBody(req);
        const { conversation, store } = renameConversation(convId, String(body.title || ""));
        broadcast("workspace", store);
        sendJson(res, 200, { ok: true, conversation, ...store });
      } catch (e) {
        sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    const moveConvMatch =
      req.method === "POST" && pathname.match(/^\/api\/conversations\/([^/]+)\/move$/);
    if (moveConvMatch) {
      try {
        const convId = decodeURIComponent(moveConvMatch[1]);
        const body = await readJsonBody(req);
        const { conversation, store, cwdChanged } = moveConversation(convId, {
          projectId: (body.projectId as string) || null,
          scopePath: (body.scopePath as string) || null,
        });
        if (cwdChanged) {
          agyManager.invalidateConversation(convId);
        }
        let session = null;
        if (activeConversationId === convId) {
          activeCwd = conversation.cwd;
          session = openCompatSession(conversation);
        }
        broadcast("workspace", store);
        sendJson(res, 200, {
          ok: true,
          conversation,
          cwdChanged,
          ...store,
          ...(session || {}),
        });
      } catch (e) {
        sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/conversations/reorder") {
      try {
        const body = await readJsonBody(req);
        const store = reorderScopeConversations({
          projectId: (body.projectId as string) || null,
          scopePath: (body.scopePath as string) || null,
          orderedIds: Array.isArray(body.orderedIds) ? (body.orderedIds as string[]) : [],
        });
        broadcast("workspace", store);
        sendJson(res, 200, { ok: true, ...store });
      } catch (e) {
        sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    const rollbackPreviewMatch =
      req.method === "GET" && pathname.match(/^\/api\/conversations\/([^/]+)\/rollback-preview$/);
    if (rollbackPreviewMatch) {
      try {
        const convId = decodeURIComponent(rollbackPreviewMatch[1]);
        const fromTurn = Math.max(0, Number(url.searchParams.get("fromTurn") || 0));
        const preview = getRollbackPreview(convId, fromTurn);
        sendJson(res, 200, { ok: true, ...preview });
      } catch (e) {
        sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    const mutateTurnMatch =
      req.method === "POST" && pathname.match(/^\/api\/conversations\/([^/]+)\/turns\/mutate$/);
    if (mutateTurnMatch) {
      try {
        const convId = decodeURIComponent(mutateTurnMatch[1]);
        const body = await readJsonBody(req);
        const action = body.action === "edit" ? "edit" : "delete";
        const turnIndex = Number(body.turnIndex);
        const rollbackFiles = Boolean(body.rollbackFiles);
        const newMessage = String(body.newMessage || "").trim();

        if (!Number.isInteger(turnIndex) || turnIndex < 0) {
          return sendJson(res, 400, { error: "유효한 대화 위치(turnIndex)가 아닙니다." });
        }
        if (action === "edit" && !newMessage) {
          return sendJson(res, 400, { error: "수정할 메시지를 입력하세요." });
        }

        const conv = getConvMeta(convId);
        if (!conv) return sendJson(res, 404, { error: "대화를 찾을 수 없습니다." });

        const prevSess = sessions.get(convId);
        if (prevSess) {
          prevSess.suppressAbortPersistToken = prevSess.abortToken;
          prevSess.abortToken += 1;
          if (prevSess.activeTurnTracker) {
            finalizeTurnTracker(prevSess.activeTurnTracker);
            prevSess.activeTurnTracker = null;
          }
          prevSess.isStreaming = false;
          prevSess.activity = null;
        }
        // Reset warm `agy` process so edited/truncated turn starts cleanly without stale context
        agyManager.invalidateConversation(convId);
        completedConvs.delete(convId);

        let rollbackResult = {
          restoredFiles: [] as string[],
          deletedFiles: [] as string[],
          skippedFiles: [] as string[],
        };
        if (rollbackFiles) {
          rollbackResult = rollbackFromTurn(convId, turnIndex);
        } else {
          pruneCheckpointsFromTurn(convId, turnIndex);
        }

        const trunc = truncateSessionBeforeUserTurn(convId, turnIndex);
        const session = openCompatSession(conv);

        let editedDispatched = false;
        if (action === "edit") {
          const freshSess = sessions.get(convId);
          if (freshSess) {
            void dispatchInAppAgyPrompt(
              freshSess,
              newMessage,
              (trunc.originalAttachments as AttachmentItem[]) || []
            );
            editedDispatched = true;
          }
        }

        const updatedStore = loadCompatStore();
        broadcast("workspace", updatedStore);
        sendJson(res, 200, {
          ok: true,
          action,
          rollbackFiles,
          rollbackResult,
          editedDispatched,
          editedMessage: action === "edit" ? newMessage : "",
          editedAttachments: action === "edit" ? trunc.originalAttachments || [] : [],
          conversation: conv,
          ...updatedStore,
          ...session,
          state: {
            ...session.state,
            isStreaming: editedDispatched,
          },
        });
      } catch (e) {
        sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    const delConvMatch =
      req.method === "DELETE" && pathname.match(/^\/api\/conversations\/([^/]+)$/);
    if (delConvMatch) {
      const convId = decodeURIComponent(delConvMatch[1]);
      agyManager.invalidateConversation(convId);
      completedConvs.delete(convId);
      deleteConversationCheckpoints(convId);
      sessions.delete(convId);
      if (activeConversationId === convId) {
        activeConversationId = null;
        activeCwd = null;
      }
      const store = deleteConversation(convId);
      broadcast("workspace", store);
      broadcastStatus();
      sendJson(res, 200, { ok: true, ...store });
      return;
    }

    // --- Explorer Tree & File Viewer ---
    if (req.method === "GET" && pathname === "/api/files/tree") {
      try {
        const root = url.searchParams.get("root") || activeCwd;
        const dir = url.searchParams.get("dir") || "";
        if (!root || !fs.existsSync(root)) {
          return sendJson(res, 400, { error: "프로젝트 경로가 선택되지 않았습니다." });
        }
        const safeRoot = assertAllowedRoot(root);
        const items = listProjectDirCompat(safeRoot, dir);
        sendJson(res, 200, { root: safeRoot, dir, items });
      } catch (e) {
        sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (req.method === "GET" && pathname === "/api/files/index") {
      try {
        const root = url.searchParams.get("root") || activeCwd;
        if (!root || !fs.existsSync(root)) {
          return sendJson(res, 200, { root: null, files: [], truncated: false });
        }
        const safeRoot = assertAllowedRoot(root);
        const result = indexProjectFilesCompat(safeRoot);
        sendJson(res, 200, result);
      } catch (e) {
        sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/files/resolve-batch") {
      try {
        const body = await readJsonBody(req);
        const resolved = resolveCandidatePaths(
          {
            projectRoot: (body.projectRoot as string) || null,
            cwd: (body.cwd as string) || activeCwd || null,
          },
          Array.isArray(body.candidates) ? (body.candidates as string[]) : []
        );
        sendJson(res, 200, { ok: true, resolved });
      } catch (e) {
        sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    const SENSITIVE_PATH_RE =
      /(?:^|[\\/])\.(?:ssh|gnupg|aws|kube|netrc|git-credentials)(?:$|[\\/])|(?:^|[\\/])id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$/i;

    const assertReadableLocalPath = (rawPath: string): string => {
      const cleaned = String(rawPath || "").trim();
      if (!cleaned) throw new Error("경로가 비어 있습니다.");
      const resolved = fs.existsSync(cleaned)
        ? fs.realpathSync(cleaned)
        : path.resolve(cleaned);
      if (SENSITIVE_PATH_RE.test(resolved)) {
        throw new Error("민감한 보안 파일에는 접근할 수 없습니다.");
      }
      const home = fs.realpathSync(os.homedir());
      const tmp = fs.realpathSync(os.tmpdir());
      const underHome = resolved === home || resolved.startsWith(home + path.sep);
      const underTmp = resolved === tmp || resolved.startsWith(tmp + path.sep);
      if (!underHome && !underTmp) {
        // Also allow if inside an explicitly registered project root
        assertAllowedRoot(path.dirname(resolved));
      }
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        throw new Error("파일을 찾을 수 없습니다.");
      }
      return resolved;
    };

    if (req.method === "GET" && pathname === "/api/files/read") {
      try {
        const fullParam = url.searchParams.get("fullPath") || "";
        const root = url.searchParams.get("root") || activeCwd;
        const filePath = url.searchParams.get("path") || "";
        if (fullParam) {
          const safeFull = assertReadableLocalPath(fullParam);
          const data = readProjectFileCompat(path.dirname(safeFull), path.basename(safeFull));
          sendJson(res, 200, data);
          return;
        }
        if (!root || !filePath) {
          return sendJson(res, 400, { error: "root와 path 파라미터가 필요합니다." });
        }
        let safeRoot: string;
        try {
          safeRoot = assertAllowedRoot(root);
        } catch {
          const safeFull = assertReadableLocalPath(path.resolve(root, filePath));
          safeRoot = path.dirname(safeFull);
        }
        const data = readProjectFileCompat(safeRoot, path.basename(filePath) === filePath ? filePath : path.relative(safeRoot, path.resolve(root, filePath)));
        sendJson(res, 200, data);
      } catch (e) {
        sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/files/write") {
      try {
        const body = await readJsonBody(req);
        const root = (body.root as string) || activeCwd;
        const filePath = (body.path as string) || "";
        if (!root || !filePath) {
          return sendJson(res, 400, { error: "root와 path가 필요합니다." });
        }
        const safeRoot = assertAllowedRoot(root);
        const result = writeProjectFileCompat(safeRoot, filePath, String(body.content ?? ""));
        agyManager.evictWarmFileHashes(null, [result.path]);
        sendJson(res, 200, result);
      } catch (e) {
        sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (req.method === "GET" && pathname === "/api/files/raw") {
      try {
        const fullParam = url.searchParams.get("fullPath") || "";
        if (fullParam) {
          const safeFull = assertReadableLocalPath(fullParam);
          const st = fs.statSync(safeFull);
          const ext = path.extname(safeFull).toLowerCase();
          const mime = MIME_MAP[ext] || "application/octet-stream";
          res.writeHead(200, {
            "Content-Type": mime,
            "Content-Length": st.size,
            "Content-Disposition": "inline",
            "Cache-Control": "no-store",
          });
          fs.createReadStream(safeFull).pipe(res);
          return;
        }
        const root = url.searchParams.get("root") || activeCwd;
        const filePath = url.searchParams.get("path") || "";
        if (!root || !filePath) {
          return sendJson(res, 400, { error: "root와 path 파라미터가 필요합니다." });
        }
        let info: { fullPath: string; size: number; ext: string };
        try {
          const safeRoot = assertAllowedRoot(root);
          info = resolveProjectFileCompat(safeRoot, filePath);
        } catch {
          const safeFull = assertReadableLocalPath(path.resolve(root, filePath));
          const st = fs.statSync(safeFull);
          info = {
            fullPath: safeFull,
            size: st.size,
            ext: path.extname(safeFull).toLowerCase(),
          };
        }
        const mime = MIME_MAP[info.ext] || "application/octet-stream";
        res.writeHead(200, {
          "Content-Type": mime,
          "Content-Length": info.size,
          "Content-Disposition": "inline",
          "Cache-Control": "no-store",
        });
        fs.createReadStream(info.fullPath).pipe(res);
      } catch (e) {
        sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    // --- File Attachments ---
    if (req.method === "POST" && pathname === "/api/attachments/from-path") {
      try {
        const body = await readJsonBody(req);
        const convId = (body.conversationId as string) || activeConversationId || null;
        const projectRoot = (body.projectRoot as string) || getConvProjectRoot(convId) || null;
        const sess = convId ? sessions.get(convId) : null;
        const cwd = sess?.cwd || activeCwd || null;
        const pathsList = Array.isArray(body.paths)
          ? (body.paths as string[])
          : body.path
            ? [String(body.path)]
            : [];
        if (pathsList.length === 0) {
          return sendJson(res, 400, { error: "첨부할 파일 경로가 없습니다." });
        }
        const items = pathsList.map((p) =>
          registerLocalAttachment({ sourcePath: p, conversationId: convId, projectRoot, cwd })
        );
        sendJson(res, 200, { ok: true, attachments: items });
      } catch (e) {
        sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/attachments/upload") {
      try {
        const convId = url.searchParams.get("conversationId") || activeConversationId || null;
        const fileName = url.searchParams.get("name") || "attachment.bin";
        const projectRoot = url.searchParams.get("projectRoot") || getConvProjectRoot(convId) || null;
        const sess = convId ? sessions.get(convId) : null;
        const cwd = sess?.cwd || activeCwd || null;
        const buffer = await readRawBuffer(req);
        const item = saveUploadedAttachment({
          buffer,
          fileName,
          conversationId: convId,
          projectRoot,
          cwd,
        });
        sendJson(res, 200, { ok: true, attachment: item });
      } catch (e) {
        sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    // --- Session & Prompt Controls ---
    if (req.method === "POST" && pathname === "/api/session/start") {
      try {
        const body = await readJsonBody(req);
        const cwd = body.cwd ? path.resolve(String(body.cwd)) : "";
        if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
          return sendJson(res, 400, { error: "유효한 프로젝트 디렉터리 경로를 입력하세요." });
        }
        if (isUnsafeRootOrHome(cwd) && !body.allowHome) {
          return sendJson(res, 400, { error: "루트/홈 디렉터리에서는 실행이 차단됩니다." });
        }
        activeCwd = cwd;
        sendJson(res, 200, { ok: true, cwd, models: DEFAULT_UI_MODELS });
      } catch (e) {
        sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/session/prompt") {
      try {
        const body = await readJsonBody(req);
        const targetId = (body.conversationId as string) || activeConversationId;
        const sess = targetId ? sessions.get(targetId) : null;
        if (!sess) {
          return sendJson(res, 400, { error: "먼저 좌측에서 폴더나 대화를 선택하세요." });
        }
        const message = String(body.message || "").trim();
        const attachments = Array.isArray(body.attachments)
          ? (body.attachments as AttachmentItem[])
          : [];
        if (!message && attachments.length === 0) {
          return sendJson(res, 400, { error: "메시지나 첨부 파일을 입력하세요." });
        }

        const mode = (body.mode as string) || (sess.isStreaming ? "queue" : "prompt");
        if (sess.isStreaming && mode === "queue") {
          const item: QueuedPromptItem = {
            id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            message,
            attachments,
            createdAt: Date.now(),
          };
          sess.queue.push(item);
          broadcast("queue", { conversationId: sess.conversationId, queue: sess.queue });
          return sendJson(res, 200, { ok: true, queued: true, item, queue: sess.queue });
        }

        // Dispatch asynchronously (just like yesterday's RPC client) so HTTP returns 200 immediately while SSE streams live!
        void dispatchInAppAgyPrompt(sess, message, attachments);
        sendJson(res, 200, { ok: true, queued: false });
      } catch (e) {
        sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    const sendQueuedMatch =
      req.method === "POST" && pathname.match(/^\/api\/session\/queue\/([^/]+)\/send$/);
    if (sendQueuedMatch) {
      try {
        const itemId = decodeURIComponent(sendQueuedMatch[1]);
        const body = await readJsonBody(req);
        const targetId = (body.conversationId as string) || activeConversationId;
        const sess = targetId ? sessions.get(targetId) : null;
        if (!sess) return sendJson(res, 400, { error: "실행 중인 세션이 없습니다." });
        const idx = sess.queue.findIndex((q) => q.id === itemId);
        if (idx === -1) return sendJson(res, 404, { error: "큐 항목을 찾을 수 없습니다." });
        const [item] = sess.queue.splice(idx, 1);
        broadcast("queue", { conversationId: sess.conversationId, queue: sess.queue });
        broadcast("queue_dispatched", {
          conversationId: sess.conversationId,
          item,
          mode: "prompt",
        });
        void dispatchInAppAgyPrompt(sess, item.message, item.attachments || []);
        sendJson(res, 200, { ok: true, item, queue: sess.queue });
      } catch (e) {
        sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    const editQueuedMatch =
      req.method === "PATCH" && pathname.match(/^\/api\/session\/queue\/([^/]+)$/);
    if (editQueuedMatch) {
      try {
        const itemId = decodeURIComponent(editQueuedMatch[1]);
        const body = await readJsonBody(req);
        const targetId = (body.conversationId as string) || activeConversationId;
        const sess = targetId ? sessions.get(targetId) : null;
        if (!sess) return sendJson(res, 404, { error: "세션을 찾을 수 없습니다." });
        const item = sess.queue.find((q) => q.id === itemId);
        if (!item) return sendJson(res, 404, { error: "큐 항목을 찾을 수 없습니다." });
        const nextMsg = String(body.message ?? "").trim();
        if (!nextMsg && (!item.attachments || item.attachments.length === 0)) {
          return sendJson(res, 400, { error: "메시지를 입력하세요." });
        }
        item.message = nextMsg;
        broadcast("queue", { conversationId: sess.conversationId, queue: sess.queue });
        sendJson(res, 200, { ok: true, item, queue: sess.queue });
      } catch (e) {
        sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    const delQueuedMatch =
      req.method === "DELETE" && pathname.match(/^\/api\/session\/queue\/([^/]+)$/);
    if (delQueuedMatch) {
      const itemId = decodeURIComponent(delQueuedMatch[1]);
      const targetId = url.searchParams.get("conversationId") || activeConversationId;
      const sess = targetId ? sessions.get(targetId) : null;
      if (!sess) return sendJson(res, 404, { error: "세션을 찾을 수 없습니다." });
      sess.queue = sess.queue.filter((q) => q.id !== itemId);
      broadcast("queue", { conversationId: sess.conversationId, queue: sess.queue });
      sendJson(res, 200, { ok: true, queue: sess.queue });
      return;
    }

    if (req.method === "POST" && pathname === "/api/session/model") {
      try {
        const body = await readJsonBody(req);
        const targetId = (body.conversationId as string) || activeConversationId;
        const sess = targetId ? sessions.get(targetId) : null;
        if (!sess) return sendJson(res, 400, { error: "세션이 없습니다." });
        const modelId = normalizeStoredModelId(String(body.modelId || ""));
        if (sess.uiModelId !== modelId) {
          sess.uiModelId = modelId;
          if (sess.isStreaming) {
            sess.pendingInvalidate = true;
          } else {
            agyManager.invalidateConversation(sess.conversationId);
          }
          touchConversation(sess.conversationId, { modelStrategy: modelId });
        }
        sendJson(res, 200, { ok: true });
      } catch (e) {
        sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/session/thinking") {
      try {
        const body = await readJsonBody(req);
        const targetId = (body.conversationId as string) || activeConversationId;
        const sess = targetId ? sessions.get(targetId) : null;
        if (!sess) return sendJson(res, 400, { error: "세션이 없습니다." });
        const rawLvl = String(body.level || "auto");
        const lvl: "auto" | "off" | "low" | "medium" | "high" =
          rawLvl === "off"
            ? "off"
            : rawLvl === "low"
              ? "low"
              : rawLvl === "high"
                ? "high"
                : rawLvl === "medium"
                  ? "medium"
                  : "auto";
        if (sess.thinkingLevel !== lvl) {
          sess.thinkingLevel = lvl;
          if (sess.isStreaming) {
            sess.pendingInvalidate = true;
          } else {
            agyManager.invalidateConversation(sess.conversationId);
          }
          touchConversation(sess.conversationId, { verifyPolicy: lvl });
        }
        sendJson(res, 200, { ok: true });
      } catch (e) {
        sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/session/abort") {
      const body = await readJsonBody(req).catch((): Record<string, unknown> => ({}));
      const targetId = (body.conversationId as string) || activeConversationId;
      if (targetId) {
        bridgeService.controlActiveBridge({ fromConversationId: targetId, abort: true });
      }
      const sess = targetId ? sessions.get(targetId) : null;
      if (sess) {
        const wasStreaming = sess.isStreaming;
        const hadLiveText = Boolean(sess.liveAssistantText.trim());
        const durationMs = sess.activity?.startedAt
          ? Math.max(0, Date.now() - sess.activity.startedAt)
          : 0;
        sess.abortToken += 1;
        agyManager.invalidateConversation(sess.conversationId);
        sess.isStreaming = false;
        sess.liveAssistantText = "";
        sess.liveThinkingText = "";
        sess.activity = null;
        sess.pendingInvalidate = false;
        broadcastActivity(sess);
        broadcastStatus();
        if (wasStreaming) {
          broadcast("rpc", {
            conversationId: sess.conversationId,
            event: {
              type: "message_update",
              assistantMessageEvent: {
                type: "text_delta",
                delta:
                  (hadLiveText ? "\n\n" : "") +
                  "> **작업 중단:** 사용자 요청으로 작업이 중단되었습니다.",
              },
            },
          });
        }
        broadcast("rpc", {
          conversationId: sess.conversationId,
          event: { type: "agent_settled", aborted: true, durationMs },
        });
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && pathname === "/api/session/stop") {
      const body = await readJsonBody(req).catch((): Record<string, unknown> => ({}));
      const targetId = (body.conversationId as string) || activeConversationId;
      if (targetId) {
        agyManager.invalidateConversation(targetId);
        sessions.delete(targetId);
        if (activeConversationId === targetId) {
          activeCwd = null;
          activeConversationId = null;
        }
      }
      broadcastStatus();
      sendJson(res, 200, { ok: true });
      return;
    }

    // --- Interactive PTY Endpoints (for Right Viewer & Split Pane Terminal Tabs) ---
    if (req.method === "GET" && pathname === "/api/pty/list") {
      sendJson(res, 200, { ok: true, sessions: ptyManager.list() });
      return;
    }

    if (req.method === "GET" && pathname === "/api/pty/scrollback") {
      const ptyId = url.searchParams.get("ptyId") || "";
      const info = ptyManager.getSession(ptyId);
      if (!info) {
        return sendJson(res, 404, { error: "PTY 세션을 찾을 수 없습니다." });
      }
      sendJson(res, 200, {
        ok: true,
        session: info,
        scrollback: ptyManager.getScrollback(ptyId),
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/pty/create") {
      try {
        const body = await readJsonBody(req);
        const requestedCwd = (body.cwd as string) || activeCwd || getPaths().home;
        const info = await ptyManager.createSession({
          cwd: requestedCwd,
          cols: Number(body.cols) || 96,
          rows: Number(body.rows) || 28,
          title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : undefined,
          initialCommand:
            typeof body.initialCommand === "string" && body.initialCommand.trim()
              ? body.initialCommand.trim()
              : undefined,
        });
        sendJson(res, 200, info);
      } catch (e) {
        sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/pty/write") {
      const body = await readJsonBody(req);
      const ok = ptyManager.write(String(body.ptyId || ""), String(body.data || ""));
      sendJson(res, 200, { ok });
      return;
    }

    if (req.method === "POST" && pathname === "/api/pty/resize") {
      const body = await readJsonBody(req);
      const ok = ptyManager.resize(
        String(body.ptyId || ""),
        Number(body.cols) || 80,
        Number(body.rows) || 24
      );
      sendJson(res, 200, { ok });
      return;
    }

    if (req.method === "POST" && pathname === "/api/pty/close") {
      const body = await readJsonBody(req);
      const ok = ptyManager.close(String(body.ptyId || ""));
      sendJson(res, 200, { ok });
      return;
    }

    // --- Doctor, Setup, Quota & Ollama ---
    if (req.method === "GET" && pathname === "/api/doctor") {
      try {
        const targetRoot = url.searchParams.get("root") || activeCwd;
        const settings = getEffectiveSettings(targetRoot);
        const force = url.searchParams.get("handshake") === "1";
        const quotaSnapshot = await quotaService.getQuotaSnapshot(force);
        const report = await runDoctorDiagnostics({
          quotaSnapshot,
          ollamaBaseUrl: settings.ollamaBaseUrl,
          neuralMergeModel: settings.neuralMergeModel,
        });
        sendJson(res, 200, { ...report, quota: quotaSnapshot });
      } catch (e) {
        sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/setup") {
      try {
        const body = await readJsonBody(req);
        const targetRoot = typeof body.root === "string" && body.root ? body.root : activeCwd;
        const central = body.centralSerena !== false;
        updateCompatSettings({ centralSerena: central }, targetRoot);
        const result = runEnvironmentSetup({ centralSerena: central });
        sendJson(res, 200, result);
      } catch (e) {
        sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/setup/install-cli") {
      try {
        const body = await readJsonBody(req);
        const tool = body.tool === "claude" ? "claude" : body.tool === "agy" ? "agy" : null;
        if (!tool) {
          sendJson(res, 400, { ok: false, error: "Invalid tool (expected 'agy' or 'claude')" });
          return;
        }
        if (installingClis.has(tool)) {
          sendJson(res, 409, { ok: false, error: `${tool} installation is already in progress.` });
          return;
        }
        installingClis.add(tool);
        try {
          enrichProcessPath();
          const isWin = process.platform === "win32";
          let cmd = "";
          let args: string[] = [];

          if (tool === "agy") {
            if (isWin) {
              cmd = "powershell";
              args = [
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                "irm https://antigravity.google/cli/install.ps1 | iex",
              ];
            } else {
              cmd = "bash";
              args = ["-c", "curl -fsSL https://antigravity.google/cli/install.sh | bash"];
            }
          } else {
            if (isWin) {
              cmd = "cmd";
              args = ["/c", "npm install -g @anthropic-ai/claude-code"];
            } else {
              const localPrefix = path.join(os.homedir(), ".local");
              fs.mkdirSync(path.join(localPrefix, "bin"), { recursive: true });
              cmd = "bash";
              args = [
                "-c",
                `npm install -g @anthropic-ai/claude-code 2>/dev/null || npm install -g --prefix "${localPrefix}" @anthropic-ai/claude-code`,
              ];
            }
          }

          const runResult = await new Promise<{ code: number; output: string }>((resolve) => {
            const child = spawn(cmd, args, {
              env: process.env,
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true,
            });
            let out = "";
            const append = (chunk: Buffer) => {
              if (out.length < 16_000) out += chunk.toString("utf8");
            };
            child.stdout?.on("data", append);
            child.stderr?.on("data", append);
            const timer = setTimeout(() => {
              try {
                child.kill("SIGTERM");
              } catch {
                // ignore
              }
              resolve({ code: 124, output: out + "\nInstallation timed out (180s)." });
            }, 180_000);
            child.on("close", (code) => {
              clearTimeout(timer);
              resolve({ code: code ?? 1, output: out.trim() });
            });
            child.on("error", (err) => {
              clearTimeout(timer);
              resolve({ code: 1, output: `${out}\n${err.message}`.trim() });
            });
          });

          enrichProcessPath();
          const binPath = findExecutable(tool);
          const installed = Boolean(binPath);

          if (tool === "agy") {
            await quotaService.getQuotaSnapshot(true).catch(() => null);
            broadcast("auth-done", { tool: "agy", installed });
          } else {
            broadcast("auditor", { type: "claude_auth_done", installed });
          }

          if (installed) {
            sendJson(res, 200, { ok: true, tool, installed: true, binPath, output: runResult.output });
          } else {
            sendJson(res, 500, {
              ok: false,
              tool,
              installed: false,
              error:
                runResult.output.split(/\r?\n/).filter(Boolean).slice(-3).join(" | ") ||
                `${tool} installation failed (exit ${runResult.code})`,
              output: runResult.output,
            });
          }
        } finally {
          installingClis.delete(tool);
        }
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/settings") {
      try {
        const body = await readJsonBody(req);
        const targetRoot = typeof body.root === "string" && body.root ? body.root : activeCwd;
        const patch = { ...body };
        delete patch.root;
        const nextStore = updateCompatSettings(patch as Record<string, unknown>, targetRoot);
        sendJson(res, 200, {
          ok: true,
          settings: getEffectiveSettings(targetRoot),
          store: nextStore,
        });
      } catch (e) {
        sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (req.method === "GET" && pathname === "/api/settings") {
      const targetRoot = url.searchParams.get("root") || activeCwd;
      sendJson(res, 200, {
        settings: getEffectiveSettings(targetRoot),
        recommendedVerifyCommand: detectRecommendedVerifyCommand(targetRoot),
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/ollama/pull") {
      try {
        const body = await readJsonBody(req);
        const model = String(body.model || "Osmosis/Osmosis-Apply-1.7B");
        const settings = getEffectiveSettings(activeCwd);
        const result = await pullOllamaModelWithProgress(
          model,
          settings.ollamaBaseUrl,
          (progress) => broadcast("ollama_pull", progress)
        );
        sendJson(res, 200, result);
      } catch (e) {
        sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (req.method === "GET" && pathname === "/api/paths") {
      sendJson(res, 200, getPaths());
      return;
    }

    if (req.method === "GET" && pathname === "/api/usage") {
      sendJson(res, 200, computeUsageSummary());
      return;
    }

    if (req.method === "GET" && pathname === "/api/quota") {
      const force = url.searchParams.get("refresh") === "1";
      const quota = await quotaService.getQuotaSnapshot(force);
      sendJson(res, 200, quota);
      return;
    }

    // Official `agy` Google AI Pro Authentication & Live Quota Status (ZERO token scraping, ZERO Web Gemini!)
    if (req.method === "GET" && pathname === "/api/auth/status") {
      const force = url.searchParams.get("refresh") === "1";
      const quota = await quotaService.getQuotaSnapshot(force);
      sendJson(res, 200, {
        loggedIn: quota.loggedIn,
        provider: "antigravity-pro",
        email: quota.accountEmail || (quota.loggedIn ? "Google Account" : null),
        planName: quota.planName,
        name: quota.planName,
        quota,
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/auth/login") {
      const body = await readJsonBody(req);
      const openBrowser = body.openBrowser !== false;
      const started = await quotaService.startOfficialLoginSession(
        () => {
          broadcast("auth-done", { ok: true });
        },
        { openBrowser }
      );
      if (!started.ok) {
        sendJson(res, 500, { error: started.error });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        provider: "antigravity",
        authUrl: started.authUrl,
        waitingForCode: Boolean(started.waitingForCode),
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/auth/login/code") {
      const body = await readJsonBody(req);
      const code = typeof body.code === "string" ? body.code : "";
      const submitted = await quotaService.submitOfficialLoginCode(code);
      if (submitted.ok) {
        broadcast("auth-done", { ok: true });
        sendJson(res, 200, submitted);
      } else {
        sendJson(res, 400, submitted);
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/auth/login/cancel") {
      quotaService.cancelOfficialLoginSession();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && pathname === "/api/auth/logout") {
      const out = quotaService.triggerOfficialLogout();
      broadcast("auth-done", { ok: true });
      sendJson(res, 200, out);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  const shutdown = async (): Promise<void> => {
    await syncEngine.flushOnShutdown(1800);
    quotaService.cancelOfficialLoginSession();
    hostGateway.shutdownAll();
    agyManager.shutdownAll();
    ptyManager.shutdownAll();
    serenaPool.shutdownAll();
    for (const c of sseClients) {
      try {
        c.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  syncEngine.setPeerRegistryListener((peers) => {
    let changed = false;
    for (const peer of peers) {
      try {
        const hostId = `sync-${peer.machineId}`;
        const prev = hostGateway.getHostRecord(hostId);
        hostGateway.addOrUpdateHost({
          id: hostId,
          label: peer.machineLabel || peer.machineId,
          address: peer.address,
          transport: peer.transport,
          token: peer.pairingToken || undefined,
          enabled: true,
        });
        if (!prev || prev.address !== peer.address) {
          changed = true;
        }
      } catch {
        // ignore invalid peer address
      }
    }
    if (changed) {
      broadcast("peers", { hosts: hostGateway.listHosts() });
    }
  });

  function detectBestNetworkEndpoint(port: number): {
    address: string;
    transport: "lan" | "tailscale";
  } | null {
    try {
      const nets = os.networkInterfaces();
      let lanIp = "";
      for (const ifaces of Object.values(nets)) {
        for (const iface of ifaces || []) {
          if (!iface || iface.internal || iface.family !== "IPv4") continue;
          const ip = iface.address;
          // Prefer Tailscale CGNAT (100.64.0.0/10)
          if (/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) {
            return { address: `http://${ip}:${port}`, transport: "tailscale" };
          }
          if (!lanIp && /^(?:192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip)) {
            lanIp = ip;
          }
        }
      }
      if (lanIp) return { address: `http://${lanIp}:${port}`, transport: "lan" };
    } catch {
      // ignore network probe failure
    }
    return null;
  }

  return new Promise((resolve) => {
    server.listen(opts.port ?? 0, bindHost, () => {
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : opts.port ?? 3742;
      boundPort = actualPort;
      const endpoint = detectBestNetworkEndpoint(actualPort);
      if (endpoint && bindHost !== "127.0.0.1" && requiredAuthToken) {
        syncEngine.setLocalDaemonEndpoint({
          address: endpoint.address,
          transport: endpoint.transport,
          pairingToken: requiredAuthToken || undefined,
          owner: os.userInfo().username || "user",
        });
      }
      const urlHost = bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost;
      resolve({
        server,
        port: actualPort,
        url: `http://${urlHost}:${actualPort}`,
        hostGateway,
        shutdown,
      });
    });
  });
}
