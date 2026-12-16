import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { runDoctor } from "./doctor.mjs";
import { runSetup } from "./setup.mjs";
import { isUnsafeRootOrHome, getPaths } from "./paths.mjs";
import { PiRpcClient } from "./rpc-client.mjs";
import {
  registerLocalAttachment,
  saveUploadedAttachment,
  buildPromptWithAttachments,
  resolveViewerRootAndRel,
} from "./attachments.mjs";
import {
  beginTurnCheckpoint,
  recordToolPreImage,
  finalizeTurnCheckpoint,
  getRollbackPreview,
  rollbackFromTurn,
  pruneCheckpointsFromTurn,
  deleteConversationCheckpoints,
} from "./checkpoints.mjs";
import {
  loadStore,
  addProject,
  removeProject,
  resolveScope,
  createConversation,
  touchConversation,
  renameConversation,
  moveConversation,
  reorderScopeConversations,
  deleteConversation,
  getSessionsDir,
  countSessionUserTurns,
  truncateSessionBeforeUserTurn,
  assertAllowedRoot,
  listProjectDir,
  resolveProjectFile,
  readProjectFile,
  writeProjectFile,
  indexWorkspaceFiles,
  resolveCandidatePaths,
  buildWorkspaceSystemPrompt,
  computeUsageSummary,
} from "./store.mjs";

const MIME_MAP = {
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
};

const FILE_MODIFY_TOOLS = new Set([
  "write",
  "edit",
  "mcp__serena__replace_symbol_body",
  "mcp__serena__replace_content",
  "mcp__serena__insert_after_symbol",
  "mcp__serena__insert_before_symbol",
  "mcp__serena__rename_symbol",
  "mcp__serena__replace_in_files",
]);

function extractToolTargetFile(toolName, args) {
  if (!args || typeof args !== "object") return null;
  if (toolName === "write" || toolName === "edit") return args.path || null;
  if (toolName && toolName.startsWith("mcp__serena__")) {
    return args.relative_path || null;
  }
  return null;
}

function summarizeToolActivity(toolName, args) {
  const shortName = String(toolName || "").replace(/^mcp__(?:serena|context_mode)__/, "");
  if (!args || typeof args !== "object") return `${shortName} 실행 중`;
  if (toolName === "read" && args.path) return `파일 읽는 중: ${args.path}`;
  if (toolName === "write" && args.path) return `파일 작성 중: ${args.path}`;
  if (toolName === "edit" && args.path) return `파일 수정 중: ${args.path}`;
  if (toolName === "bash" && args.command) {
    const cmd = String(args.command).replace(/\s+/g, " ").trim();
    return `명령 실행 중: ${cmd.length > 72 ? cmd.slice(0, 72) + "…" : cmd}`;
  }
  if (shortName === "ctx_execute" && args.code) {
    const first = String(args.code).trim().split("\n")[0] || "";
    return `샌드박스 실행 중: ${first.slice(0, 64)}`;
  }
  if (args.relative_path) {
    const sym = args.name_path || args.name_path_pattern || "";
    return `${shortName}: ${args.relative_path}${sym ? ` (${sym})` : ""}`;
  }
  if (args.name_path_pattern) return `심볼 탐색 중: ${args.name_path_pattern}`;
  return `${shortName} 실행 중`;
}

function readRawBuffer(req, maxBytes = 52 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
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

const PUBLIC_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "public"
);
const PUBLIC_HTML_PATH = path.join(PUBLIC_DIR, "index.html");
const PUBLIC_FONTS_DIR = path.join(PUBLIC_DIR, "fonts");
const FONT_MIME_BY_EXT = {
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

export function startUiServer({ port = 3742 } = {}) {
  // Multi-session map: conversationId -> { client, cwd, conversationId, isStreaming, queue, liveAssistantText, noSession }
  const sessions = new Map();
  const completedConvs = new Set();
  let activeCwd = null;
  let activeConversationId = null;
  let cachedAuthProfile = null;
  let cachedAuthAt = 0;
  const sseClients = new Set();

  async function getAuthStatus({ force = false } = {}) {
    const now = Date.now();
    if (!force && cachedAuthProfile && now - cachedAuthAt < 5 * 60 * 1000) {
      return cachedAuthProfile;
    }
    const chk = spawnSync("pi", ["auth", "check", "--provider", "google-ai-ultra", "--json"], {
      encoding: "utf8",
      shell: process.platform === "win32",
      windowsHide: true,
      timeout: 10000,
    });
    let ready = false;
    try {
      ready = JSON.parse((chk.stdout || "").trim()).status === "ready";
    } catch {}

    if (!ready) {
      cachedAuthProfile = { loggedIn: false, provider: "google-ai-ultra", email: null, name: null };
      cachedAuthAt = now;
      return cachedAuthProfile;
    }

    let email = null;
    let name = null;
    try {
      const tokRes = spawnSync(
        "pi",
        ["auth", "print-bearer-token", "--provider", "google-ai-ultra"],
        { encoding: "utf8", shell: process.platform === "win32", windowsHide: true, timeout: 10000 }
      );
      const token = (tokRes.stdout || "").trim();
      if (token) {
        const uRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(5000),
        });
        if (uRes.ok) {
          const info = await uRes.json();
          email = info.email || null;
          name = info.name || null;
        }
      }
    } catch {}

    cachedAuthProfile = { loggedIn: true, provider: "google-ai-ultra", email, name };
    cachedAuthAt = now;
    return cachedAuthProfile;
  }

  const broadcast = (type, data) => {
    const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {}
    }
  };

  function getRunningConvs() {
    const ids = [];
    for (const [id, s] of sessions.entries()) {
      if (s.isStreaming) ids.push(id);
    }
    return ids;
  }

  function getRunningActivities() {
    const out = {};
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

  function broadcastStatus(extra = {}) {
    const activeSess = activeConversationId ? sessions.get(activeConversationId) : null;
    broadcast("status", {
      activeCwd,
      activeConversationId,
      running: Boolean(activeSess?.client?.proc),
      isStreaming: Boolean(activeSess?.isStreaming),
      runningConvs: getRunningConvs(),
      completedConvs: Array.from(completedConvs),
      runningActivities: getRunningActivities(),
      activity: activeSess?.activity || null,
      ...extra,
    });
  }

  function broadcastActivity(sess) {
    broadcast("activity", {
      conversationId: sess.conversationId,
      isStreaming: sess.isStreaming,
      activity: sess.activity,
      runningActivities: getRunningActivities(),
    });
  }

  function getConvProjectRoot(convId) {
    if (!convId) return null;
    const store = loadStore();
    const conv = store.conversations.find((c) => c.id === convId);
    if (!conv?.projectId) return null;
    const proj = store.projects.find((p) => p.id === conv.projectId);
    return proj?.path || null;
  }

  function recordTouchedFile(sess, targetRawPath, actionHint = "modified") {
    if (!targetRawPath) return null;
    const projectRoot = getConvProjectRoot(sess.conversationId);
    const full = path.isAbsolute(targetRawPath)
      ? path.resolve(targetRawPath)
      : path.resolve(sess.cwd, targetRawPath);
    if (!fs.existsSync(full)) return null;
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      return null;
    }
    if (!stat.isFile()) return null;

    const viewerInfo = resolveViewerRootAndRel(full, [projectRoot, sess.cwd]);
    const entry = {
      root: viewerInfo.root,
      relPath: viewerInfo.relPath,
      fullPath: viewerInfo.fullPath,
      name: path.basename(viewerInfo.fullPath),
      action: actionHint,
      updatedAt: Date.now(),
    };
    sess.touchedFiles.set(entry.fullPath, entry);
    return entry;
  }

  function restoreTouchedFilesFromMessages(sess, messages = []) {
    for (const m of messages) {
      if (!m || !Array.isArray(m.content)) continue;
      for (const blk of m.content) {
        if (blk && (blk.type === "toolCall" || blk.type === "tool_use")) {
          const tName = blk.name || blk.toolName;
          const args = blk.arguments || blk.args || blk.input;
          if (FILE_MODIFY_TOOLS.has(tName)) {
            const p = extractToolTargetFile(tName, args);
            if (p) recordTouchedFile(sess, p, tName === "write" ? "created" : "modified");
          }
        }
      }
    }
  }

  async function dispatchPromptNow(
    sess,
    message,
    { steer = false, attachments = [] } = {}
  ) {
    const titleSeed =
      message ||
      (attachments.length > 0 ? `[파일 첨부] ${attachments.map((a) => a.name).join(", ")}` : "");
    if (sess.conversationId && !sess.noSession && titleSeed) {
      const updated = touchConversation(sess.conversationId, { title: titleSeed });
      broadcast("workspace", updated);
    }

    const { promptText, images } = buildPromptWithAttachments(message, attachments);
    const rpcPayload = images.length > 0 ? { message: promptText, images } : { message: promptText };

    if (steer && sess.isStreaming) {
      return await sess.client.send({ type: "steer", ...rpcPayload });
    }
    const now = Date.now();
    if (sess.conversationId && !sess.noSession) {
      completedConvs.delete(sess.conversationId);
      const turnIndex = countSessionUserTurns(sess.conversationId);
      sess.activeTurnCheckpoint = beginTurnCheckpoint({
        convId: sess.conversationId,
        turnIndex,
        userMessage: message,
        projectRoot: getConvProjectRoot(sess.conversationId),
        cwd: sess.cwd,
      });
    }
    sess.isStreaming = true;
    sess.liveAssistantText = "";
    sess.liveThinkingText = "";
    sess.activity = {
      phase: "waiting",
      detail: "모델 응답 대기 중...",
      startedAt: now,
      lastEventAt: now,
      thinkingPreview: "",
      toolOutputPreview: "",
      activeTools: [],
    };
    broadcastStatus();
    broadcastActivity(sess);
    try {
      return await sess.client.send({ type: "prompt", ...rpcPayload });
    } catch (e) {
      sess.isStreaming = false;
      sess.activity = null;
      broadcastStatus();
      broadcastActivity(sess);
      throw e;
    }
  }

  async function openRpcSession({ cwd, conversationId = null, noSession = false }) {
    const key = conversationId || "__adhoc__";
    activeCwd = cwd;
    activeConversationId = conversationId;
    if (conversationId) completedConvs.delete(conversationId);

    const storeSnap = loadStore();
    const convMeta = conversationId
      ? storeSnap.conversations.find((c) => c.id === conversationId)
      : null;

    let sess = sessions.get(key);
    if (sess && sess.client && sess.client.proc) {
      // If cwd changed while idle, restart session with updated workspace prompt
      if (!sess.isStreaming && sess.cwd !== cwd) {
        sess.client.stop();
        sessions.delete(key);
        sess = null;
      }
    }

    if (sess && sess.client && sess.client.proc) {
      const stateResp = await sess.client.send({ type: "get_state" }, 20000);
      let messages = [];
      let models = [];
      try {
        const mResp = await sess.client.send({ type: "get_messages" }, 10000);
        messages = mResp.data?.messages || [];
      } catch {}
      try {
        const modResp = await sess.client.send({ type: "get_available_models" }, 10000);
        models = modResp.data?.models || [];
      } catch {}

      if (sess.touchedFiles.size === 0 && messages.length > 0) {
        restoreTouchedFilesFromMessages(sess, messages);
      }

      broadcastStatus({ state: stateResp.data });
      return {
        state: { ...stateResp.data, isStreaming: sess.isStreaming },
        messages,
        models,
        queue: sess.queue,
        liveAssistantText: sess.liveAssistantText,
        liveThinkingText: sess.liveThinkingText,
        activity: sess.activity,
        touchedFiles: Array.from(sess.touchedFiles.values()),
      };
    }

    const appendSystemPrompt = buildWorkspaceSystemPrompt({
      projectId: convMeta?.projectId || null,
      scopePath: convMeta?.scopePath || cwd,
      cwd,
      isFile: Boolean(convMeta?.isFile),
    });

    const client = new PiRpcClient({
      cwd,
      sessionDir: noSession ? undefined : getSessionsDir(),
      sessionId: noSession ? undefined : conversationId || undefined,
      noSession,
      appendSystemPrompt,
    });

    sess = {
      client,
      cwd,
      conversationId,
      noSession,
      isStreaming: false,
      pendingRestart: false,
      queue: [],
      liveAssistantText: "",
      liveThinkingText: "",
      activity: null,
      activeToolMap: new Map(),
      touchedFiles: new Map(),
    };
    sessions.set(key, sess);

    const ensureActivity = () => {
      const now = Date.now();
      if (!sess.activity) {
        sess.activity = {
          phase: "working",
          detail: "작업 준비 중...",
          startedAt: now,
          lastEventAt: now,
          thinkingPreview: "",
          toolOutputPreview: "",
          activeTools: [],
        };
      } else {
        sess.activity.lastEventAt = now;
      }
      return sess.activity;
    };

    client.on("event", (ev) => {
      if (sessions.get(key) !== sess) return;
      let shouldBroadcastAct = false;

      if (ev.type === "agent_start") {
        if (sess.conversationId) completedConvs.delete(sess.conversationId);
        sess.isStreaming = true;
        const act = ensureActivity();
        act.phase = "waiting";
        act.detail = "에이전트 실행 시작 — 모델 응답 대기 중...";
        shouldBroadcastAct = true;
        broadcastStatus();
      } else if (ev.type === "turn_start") {
        const act = ensureActivity();
        act.phase = "waiting";
        act.detail = "새 응답 턴 생성 중...";
        shouldBroadcastAct = true;
      } else if (ev.type === "message_update" && ev.assistantMessageEvent) {
        const ae = ev.assistantMessageEvent;
        const act = ensureActivity();
        if (ae.type === "thinking_start") {
          sess.liveThinkingText = "";
          act.phase = "thinking";
          act.detail = "생각 중 (사고 과정 생성 시작)...";
          shouldBroadcastAct = true;
        } else if (ae.type === "thinking_delta") {
          sess.liveThinkingText += ae.delta || "";
          act.phase = "thinking";
          const tail = sess.liveThinkingText.trim().split("\n").slice(-1)[0] || "";
          act.thinkingPreview = sess.liveThinkingText.slice(-600);
          act.detail = tail
            ? `생각 중: ${tail.length > 80 ? "…" + tail.slice(-80) : tail}`
            : "생각 중...";
          const now = Date.now();
          if (!sess._lastThinkBroadcast || now - sess._lastThinkBroadcast > 180) {
            sess._lastThinkBroadcast = now;
            shouldBroadcastAct = true;
          }
        } else if (ae.type === "thinking_end") {
          act.phase = "generating";
          act.detail = "사고 완료 — 응답/도구 호출 구성 중...";
          shouldBroadcastAct = true;
        } else if (ae.type === "text_delta") {
          sess.liveAssistantText += ae.delta || "";
          act.phase = "responding";
          act.detail = `답변 작성 중 (${sess.liveAssistantText.length}자)...`;
          const now = Date.now();
          if (!sess._lastTextActBroadcast || now - sess._lastTextActBroadcast > 300) {
            sess._lastTextActBroadcast = now;
            shouldBroadcastAct = true;
          }
        } else if (ae.type === "toolcall_start") {
          const shortT = String(ae.toolName || "tool").replace(/^mcp__(?:serena|context_mode)__/, "");
          act.phase = "tool_preparing";
          act.detail = `도구 호출 인자 구성 중: ${shortT}...`;
          shouldBroadcastAct = true;
        } else if (ae.type === "toolcall_end" && ae.toolCall) {
          const summary = summarizeToolActivity(ae.toolCall.name, ae.toolCall.arguments);
          act.phase = "tool_preparing";
          act.detail = `도구 실행 준비 완료: ${summary}`;
          shouldBroadcastAct = true;
        }
      } else if (ev.type === "tool_execution_start") {
        const act = ensureActivity();
        const targetPath = extractToolTargetFile(ev.toolName, ev.args);
        let existedBefore = true;
        if (targetPath && FILE_MODIFY_TOOLS.has(ev.toolName)) {
          const full = path.isAbsolute(targetPath)
            ? path.resolve(targetPath)
            : path.resolve(sess.cwd, targetPath);
          existedBefore = fs.existsSync(full);
          if (sess.activeTurnCheckpoint) {
            recordToolPreImage(sess.activeTurnCheckpoint, full);
          }
        }
        const summary = summarizeToolActivity(ev.toolName, ev.args);
        const toolInfo = {
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          args: ev.args,
          targetPath,
          existedBefore,
          summary,
          startedAt: Date.now(),
        };
        sess.activeToolMap.set(ev.toolCallId, toolInfo);
        act.phase = "tool_running";
        act.detail = summary;
        act.toolOutputPreview = "";
        act.activeTools = Array.from(sess.activeToolMap.values()).map((t) => ({
          toolCallId: t.toolCallId,
          toolName: t.toolName,
          summary: t.summary,
          startedAt: t.startedAt,
        }));
        shouldBroadcastAct = true;
      } else if (ev.type === "tool_execution_update") {
        const act = ensureActivity();
        let preview = "";
        const blocks = ev.partialResult?.content;
        if (Array.isArray(blocks)) {
          const txt = blocks
            .filter((b) => b.type === "text" && b.text)
            .map((b) => b.text)
            .join("\n")
            .trim();
          if (txt) {
            const lastLine = txt.split("\n").filter(Boolean).slice(-1)[0] || "";
            preview = lastLine.slice(0, 120);
          }
        }
        if (preview) {
          act.toolOutputPreview = preview;
          shouldBroadcastAct = true;
        }
      } else if (ev.type === "tool_execution_end") {
        const act = ensureActivity();
        const prev = sess.activeToolMap.get(ev.toolCallId);
        sess.activeToolMap.delete(ev.toolCallId);
        act.activeTools = Array.from(sess.activeToolMap.values()).map((t) => ({
          toolCallId: t.toolCallId,
          toolName: t.toolName,
          summary: t.summary,
          startedAt: t.startedAt,
        }));
        act.toolOutputPreview = "";
        if (act.activeTools.length > 0) {
          act.phase = "tool_running";
          act.detail = act.activeTools[act.activeTools.length - 1].summary;
        } else {
          act.phase = "waiting";
          act.detail = "도구 실행 완료 — 다음 단계 판단 중...";
        }
        shouldBroadcastAct = true;

        if (!ev.isError && prev && FILE_MODIFY_TOOLS.has(prev.toolName) && prev.targetPath) {
          const action = !prev.existedBefore ? "created" : "modified";
          const touched = recordTouchedFile(sess, prev.targetPath, action);
          if (touched) {
            broadcast("file_touched", {
              conversationId: sess.conversationId,
              file: touched,
            });
          }
        }
      } else if (ev.type === "compaction_start") {
        const act = ensureActivity();
        act.phase = "compacting";
        act.detail = `대화 컨텍스트 압축 중 (${ev.reason || "auto"})...`;
        shouldBroadcastAct = true;
      } else if (ev.type === "compaction_end") {
        const act = ensureActivity();
        act.phase = "waiting";
        act.detail = "컨텍스트 압축 완료 — 계속 진행 중...";
        shouldBroadcastAct = true;
      } else if (ev.type === "auto_retry_start") {
        const act = ensureActivity();
        act.phase = "retrying";
        act.detail = `일시적 오류로 재시도 대기 중 (${ev.attempt}/${ev.maxAttempts}): ${ev.errorMessage || ""}`;
        shouldBroadcastAct = true;
      } else if (ev.type === "message_end" && ev.message?.role === "assistant") {
        sess.liveAssistantText = "";
        sess.liveThinkingText = "";
      } else if (ev.type === "agent_settled") {
        if (sess.activeTurnCheckpoint) {
          try {
            finalizeTurnCheckpoint(sess.activeTurnCheckpoint);
          } catch {}
          sess.activeTurnCheckpoint = null;
        }
        sess.isStreaming = false;
        sess.liveAssistantText = "";
        sess.liveThinkingText = "";
        sess.activeToolMap.clear();
        sess.activity = null;
        if (sess.conversationId) {
          if (!ev.aborted && sess.queue.length === 0) {
            completedConvs.add(sess.conversationId);
          } else if (ev.aborted) {
            completedConvs.delete(sess.conversationId);
          }
        }
        shouldBroadcastAct = true;
        broadcastStatus();

        if (sess.pendingRestart && sess.queue.length === 0) {
          sess.client.stop();
          sessions.delete(key);
        } else if (sess.queue.length > 0) {
          const next = sess.queue.shift();
          broadcast("queue", { conversationId: sess.conversationId, queue: sess.queue });
          broadcast("queue_dispatched", {
            conversationId: sess.conversationId,
            item: next,
            mode: "prompt",
          });
          dispatchPromptNow(sess, next.message, { attachments: next.attachments || [] }).catch(
            (err) => {
              broadcast("stderr", { text: `[queue dispatch error] ${err.message}\n` });
            }
          );
        }
      }

      if (shouldBroadcastAct) {
        broadcastActivity(sess);
      }
      broadcast("rpc", { conversationId: sess.conversationId, event: ev });
    });

    client.on("stderr", (txt) => {
      if (sessions.get(key) !== sess) return;
      broadcast("stderr", { conversationId: sess.conversationId, text: txt });
    });

    client.on("exit", (info) => {
      if (sessions.get(key) !== sess) return;
      sessions.delete(key);
      if (activeConversationId === conversationId) {
        activeCwd = null;
      }
      broadcastStatus({ exit: info });
    });

    client.start();
    const stateResp = await client.send({ type: "get_state" }, 20000);
    let messages = [];
    let models = [];
    try {
      const mResp = await client.send({ type: "get_messages" }, 10000);
      messages = mResp.data?.messages || [];
    } catch {}
    try {
      const modResp = await client.send({ type: "get_available_models" }, 10000);
      models = modResp.data?.models || [];
    } catch {}

    if (messages.length > 0) {
      restoreTouchedFilesFromMessages(sess, messages);
    }

    broadcastStatus({ state: stateResp.data });

    return {
      state: stateResp.data,
      messages,
      models,
      queue: sess.queue,
      liveAssistantText: sess.liveAssistantText,
      liveThinkingText: sess.liveThinkingText,
      activity: sess.activity,
      touchedFiles: Array.from(sess.touchedFiles.values()),
    };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(fs.readFileSync(PUBLIC_HTML_PATH, "utf8"));
      return;
    }

    if (req.method === "GET" && pathname.startsWith("/fonts/")) {
      const fileName = path.basename(decodeURIComponent(pathname.slice("/fonts/".length)));
      const ext = path.extname(fileName).toLowerCase();
      const mime = FONT_MIME_BY_EXT[ext];
      const fontPath = path.join(PUBLIC_FONTS_DIR, fileName);
      if (mime && fs.existsSync(fontPath) && fs.statSync(fontPath).isFile()) {
        res.writeHead(200, {
          "Content-Type": mime,
          "Cache-Control": "public, max-age=31536000, immutable",
        });
        fs.createReadStream(fontPath).pipe(res);
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Font not found");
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
          running: Boolean(activeSess?.client?.proc),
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

    // --- Workspace (Projects & Scoped Conversations) ---
    if (req.method === "GET" && pathname === "/api/workspace") {
      const store = loadStore();
      const activeSess = activeConversationId ? sessions.get(activeConversationId) : null;
      sendJson(res, 200, {
        ...store,
        activeConversationId,
        activeCwd,
        running: Boolean(activeSess?.client?.proc),
        runningConvs: getRunningConvs(),
        completedConvs: Array.from(completedConvs),
        runningActivities: getRunningActivities(),
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/projects") {
      try {
        const body = await readBody(req);
        const { project, store } = addProject(String(body.path || ""));
        sendJson(res, 200, { ok: true, project, ...store });
      } catch (e) {
        sendJson(res, 400, { error: e.message });
      }
      return;
    }

    const delProjMatch = req.method === "DELETE" && pathname.match(/^\/api\/projects\/([^/]+)$/);
    if (delProjMatch) {
      const delId = decodeURIComponent(delProjMatch[1]);
      const prevStore = loadStore();
      for (const c of prevStore.conversations) {
        if (c.projectId === delId) {
          completedConvs.delete(c.id);
          deleteConversationCheckpoints(c.id);
          const s = sessions.get(c.id);
          if (s) {
            s.client.stop();
            sessions.delete(c.id);
          }
          if (activeConversationId === c.id) {
            activeConversationId = null;
            activeCwd = null;
          }
        }
      }
      const store = removeProject(delId);
      broadcastStatus();
      sendJson(res, 200, { ok: true, ...store });
      return;
    }

    // Select a folder scope -> show folder conversation picker (no auto-create / auto-open)
    if (req.method === "POST" && pathname === "/api/scope/select") {
      try {
        const body = await readBody(req);
        const { scopePath, cwd, isFile } = resolveScope(body.projectId || null, body.scopePath || null);
        const store = loadStore();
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
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/conversations") {
      try {
        const body = await readBody(req);
        const { conversation, store } = createConversation({
          projectId: body.projectId || null,
          scopePath: body.scopePath || null,
          title: body.title,
        });
        const session = await openRpcSession({
          cwd: conversation.cwd,
          conversationId: conversation.id,
        });
        sendJson(res, 200, { ok: true, conversation, ...store, ...session });
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    const ackConvMatch =
      req.method === "POST" && pathname.match(/^\/api\/conversations\/([^/]+)\/ack$/);
    if (ackConvMatch) {
      const convId = decodeURIComponent(ackConvMatch[1]);
      if (completedConvs.delete(convId)) {
        broadcastStatus();
      }
      sendJson(res, 200, { ok: true, completedConvs: Array.from(completedConvs) });
      return;
    }

    const openConvMatch =
      req.method === "POST" && pathname.match(/^\/api\/conversations\/([^/]+)\/open$/);
    if (openConvMatch) {
      try {
        const convId = decodeURIComponent(openConvMatch[1]);
        const store = loadStore();
        const conv = store.conversations.find((c) => c.id === convId);
        if (!conv) return sendJson(res, 404, { error: "대화를 찾을 수 없습니다." });
        if (!fs.existsSync(conv.cwd)) {
          return sendJson(res, 400, { error: `작업 경로가 존재하지 않습니다: ${conv.cwd}` });
        }
        const session = await openRpcSession({ cwd: conv.cwd, conversationId: conv.id });
        sendJson(res, 200, { ok: true, conversation: conv, ...session });
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    const renameConvMatch =
      req.method === "POST" && pathname.match(/^\/api\/conversations\/([^/]+)\/rename$/);
    if (renameConvMatch) {
      try {
        const convId = decodeURIComponent(renameConvMatch[1]);
        const body = await readBody(req);
        const { conversation, store } = renameConversation(convId, body.title);
        const sess = sessions.get(convId);
        if (sess?.client?.proc) {
          sess.client.send({ type: "set_session_name", name: conversation.title }).catch(() => {});
        }
        broadcast("workspace", store);
        sendJson(res, 200, { ok: true, conversation, ...store });
      } catch (e) {
        sendJson(res, 400, { error: e.message });
      }
      return;
    }

    const moveConvMatch =
      req.method === "POST" && pathname.match(/^\/api\/conversations\/([^/]+)\/move$/);
    if (moveConvMatch) {
      try {
        const convId = decodeURIComponent(moveConvMatch[1]);
        const body = await readBody(req);
        const { conversation, store, cwdChanged } = moveConversation(convId, {
          projectId: body.projectId || null,
          scopePath: body.scopePath || null,
        });
        const sess = sessions.get(convId);
        let session = null;
        if (sess) {
          if (!sess.isStreaming) {
            sess.client.stop();
            sessions.delete(convId);
          } else if (cwdChanged) {
            sess.pendingRestart = true;
          }
        }
        if (activeConversationId === convId) {
          activeCwd = conversation.cwd;
          if (!sessions.has(convId)) {
            session = await openRpcSession({ cwd: conversation.cwd, conversationId: convId });
          }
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
        sendJson(res, 400, { error: e.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/conversations/reorder") {
      try {
        const body = await readBody(req);
        const store = reorderScopeConversations({
          projectId: body.projectId || null,
          scopePath: body.scopePath || null,
          orderedIds: Array.isArray(body.orderedIds) ? body.orderedIds : [],
        });
        broadcast("workspace", store);
        sendJson(res, 200, { ok: true, ...store });
      } catch (e) {
        sendJson(res, 400, { error: e.message });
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
        sendJson(res, 400, { error: e.message });
      }
      return;
    }

    const mutateTurnMatch =
      req.method === "POST" && pathname.match(/^\/api\/conversations\/([^/]+)\/turns\/mutate$/);
    if (mutateTurnMatch) {
      try {
        const convId = decodeURIComponent(mutateTurnMatch[1]);
        const body = await readBody(req);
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

        const store = loadStore();
        const conv = store.conversations.find((c) => c.id === convId);
        if (!conv) return sendJson(res, 404, { error: "대화를 찾을 수 없습니다." });

        // Stop any running RPC process for this conversation before rewriting JSONL
        const prevSess = sessions.get(convId);
        if (prevSess) {
          if (prevSess.activeTurnCheckpoint) {
            try {
              finalizeTurnCheckpoint(prevSess.activeTurnCheckpoint);
            } catch {}
            prevSess.activeTurnCheckpoint = null;
          }
          prevSess.client.stop();
          sessions.delete(convId);
        }
        completedConvs.delete(convId);

        let rollbackResult = { restoredFiles: [], deletedFiles: [], skippedFiles: [] };
        if (rollbackFiles) {
          rollbackResult = rollbackFromTurn(convId, turnIndex);
        } else {
          pruneCheckpointsFromTurn(convId, turnIndex);
        }

        const trunc = truncateSessionBeforeUserTurn(convId, turnIndex);

        // Re-open fresh RPC session reading the truncated JSONL
        const session = await openRpcSession({ cwd: conv.cwd, conversationId: conv.id });

        let editedDispatched = false;
        if (action === "edit") {
          const freshSess = sessions.get(convId);
          if (freshSess) {
            await dispatchPromptNow(freshSess, newMessage, {
              attachments: trunc.originalAttachments || [],
            });
            editedDispatched = true;
          }
        }

        const updatedStore = loadStore();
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
            ...(session.state || {}),
            isStreaming: editedDispatched,
          },
        });
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    const delConvMatch =
      req.method === "DELETE" && pathname.match(/^\/api\/conversations\/([^/]+)$/);
    if (delConvMatch) {
      const convId = decodeURIComponent(delConvMatch[1]);
      completedConvs.delete(convId);
      deleteConversationCheckpoints(convId);
      const sess = sessions.get(convId);
      if (sess) {
        sess.client.stop();
        sessions.delete(convId);
      }
      if (activeConversationId === convId) {
        activeConversationId = null;
        activeCwd = null;
      }
      const store = deleteConversation(convId);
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
        const items = listProjectDir(safeRoot, dir);
        sendJson(res, 200, { root: safeRoot, dir, items });
      } catch (e) {
        sendJson(res, 400, { error: e.message });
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
        const result = indexWorkspaceFiles(safeRoot);
        sendJson(res, 200, result);
      } catch (e) {
        sendJson(res, 400, { error: e.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/files/resolve-batch") {
      try {
        const body = await readBody(req);
        const resolved = resolveCandidatePaths(
          {
            projectRoot: body.projectRoot || null,
            cwd: body.cwd || activeCwd || null,
          },
          Array.isArray(body.candidates) ? body.candidates : []
        );
        sendJson(res, 200, { ok: true, resolved });
      } catch (e) {
        sendJson(res, 400, { error: e.message });
      }
      return;
    }

    if (req.method === "GET" && pathname === "/api/files/read") {
      try {
        const root = url.searchParams.get("root") || activeCwd;
        const filePath = url.searchParams.get("path") || "";
        if (!root || !filePath) {
          return sendJson(res, 400, { error: "root와 path 파라미터가 필요합니다." });
        }
        const safeRoot = assertAllowedRoot(root);
        const data = readProjectFile(safeRoot, filePath);
        sendJson(res, 200, data);
      } catch (e) {
        sendJson(res, 400, { error: e.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/files/write") {
      try {
        const body = await readBody(req);
        const root = body.root || activeCwd;
        const filePath = body.path || "";
        if (!root || !filePath) {
          return sendJson(res, 400, { error: "root와 path가 필요합니다." });
        }
        const safeRoot = assertAllowedRoot(root);
        const result = writeProjectFile(safeRoot, filePath, body.content);
        sendJson(res, 200, result);
      } catch (e) {
        sendJson(res, 400, { error: e.message });
      }
      return;
    }

    if (req.method === "GET" && pathname === "/api/files/raw") {
      try {
        const root = url.searchParams.get("root") || activeCwd;
        const filePath = url.searchParams.get("path") || "";
        if (!root || !filePath) {
          return sendJson(res, 400, { error: "root와 path 파라미터가 필요합니다." });
        }
        const safeRoot = assertAllowedRoot(root);
        const info = resolveProjectFile(safeRoot, filePath);
        const mime = MIME_MAP[info.ext] || "application/octet-stream";
        res.writeHead(200, {
          "Content-Type": mime,
          "Content-Length": info.size,
          "Content-Disposition": "inline",
          "Cache-Control": "no-store",
        });
        fs.createReadStream(info.fullPath).pipe(res);
      } catch (e) {
        sendJson(res, 400, { error: e.message });
      }
      return;
    }

    // --- File Attachments (Drag & Drop / Paste / Picker) ---
    if (req.method === "POST" && pathname === "/api/attachments/from-path") {
      try {
        const body = await readBody(req);
        const convId = body.conversationId || activeConversationId || null;
        const projectRoot = body.projectRoot || getConvProjectRoot(convId) || null;
        const sess = convId ? sessions.get(convId) : null;
        const cwd = sess?.cwd || activeCwd || null;
        const pathsList = Array.isArray(body.paths)
          ? body.paths
          : body.path
            ? [body.path]
            : [];
        if (pathsList.length === 0) {
          return sendJson(res, 400, { error: "첨부할 파일 경로가 없습니다." });
        }
        const items = pathsList.map((p) =>
          registerLocalAttachment({
            sourcePath: p,
            conversationId: convId,
            projectRoot,
            cwd,
          })
        );
        sendJson(res, 200, { ok: true, attachments: items });
      } catch (e) {
        sendJson(res, 400, { error: e.message });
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
        sendJson(res, 400, { error: e.message });
      }
      return;
    }

    // --- Session controls ---
    if (req.method === "POST" && pathname === "/api/session/start") {
      try {
        const body = await readBody(req);
        const cwd = body.cwd ? path.resolve(body.cwd) : "";
        if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
          return sendJson(res, 400, { error: "유효한 프로젝트 디렉토리 경로를 입력하세요." });
        }
        if (isUnsafeRootOrHome(cwd) && !body.allowHome) {
          return sendJson(res, 400, {
            error: `루트/홈 디렉토리(${cwd})에서는 실행이 차단됩니다. 프로젝트 하위 폴더를 지정하세요.`,
          });
        }
        const session = await openRpcSession({ cwd, noSession: true });
        sendJson(res, 200, { ok: true, cwd, ...session });
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/session/prompt") {
      try {
        const body = await readBody(req);
        const targetId = body.conversationId || activeConversationId || "__adhoc__";
        const sess = sessions.get(targetId);
        if (!sess || !sess.client?.proc) {
          return sendJson(res, 400, { error: "먼저 좌측에서 폴더나 대화를 선택하세요." });
        }
        const message = String(body.message || "").trim();
        const attachments = Array.isArray(body.attachments) ? body.attachments : [];
        if (!message && attachments.length === 0) {
          return sendJson(res, 400, { error: "메시지나 첨부 파일을 입력하세요." });
        }

        const mode = body.mode || (sess.isStreaming ? "queue" : "prompt");
        if (sess.isStreaming && mode === "queue") {
          const item = {
            id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            message,
            attachments,
            createdAt: Date.now(),
          };
          sess.queue.push(item);
          broadcast("queue", { conversationId: sess.conversationId, queue: sess.queue });
          return sendJson(res, 200, { ok: true, queued: true, item, queue: sess.queue });
        }

        const resp = await dispatchPromptNow(sess, message, {
          steer: mode === "steer",
          attachments,
        });
        sendJson(res, 200, { ok: true, queued: false, resp });
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    const sendQueuedMatch =
      req.method === "POST" && pathname.match(/^\/api\/session\/queue\/([^/]+)\/send$/);
    if (sendQueuedMatch) {
      try {
        const itemId = decodeURIComponent(sendQueuedMatch[1]);
        const body = await readBody(req);
        const targetId = body.conversationId || activeConversationId || "__adhoc__";
        const sess = sessions.get(targetId);
        if (!sess || !sess.client?.proc) {
          return sendJson(res, 400, { error: "실행 중인 세션이 없습니다." });
        }
        const idx = sess.queue.findIndex((q) => q.id === itemId);
        if (idx === -1) return sendJson(res, 404, { error: "큐 항목을 찾을 수 없습니다." });
        const [item] = sess.queue.splice(idx, 1);
        const wasStreaming = sess.isStreaming;
        broadcast("queue", { conversationId: sess.conversationId, queue: sess.queue });
        broadcast("queue_dispatched", {
          conversationId: sess.conversationId,
          item,
          mode: wasStreaming ? "steer" : "prompt",
        });
        const resp = await dispatchPromptNow(sess, item.message, {
          steer: wasStreaming,
          attachments: item.attachments || [],
        });
        sendJson(res, 200, { ok: true, item, queue: sess.queue, resp });
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    const editQueuedMatch =
      req.method === "PATCH" && pathname.match(/^\/api\/session\/queue\/([^/]+)$/);
    if (editQueuedMatch) {
      try {
        const itemId = decodeURIComponent(editQueuedMatch[1]);
        const body = await readBody(req);
        const targetId = body.conversationId || activeConversationId || "__adhoc__";
        const sess = sessions.get(targetId);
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
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    const delQueuedMatch =
      req.method === "DELETE" && pathname.match(/^\/api\/session\/queue\/([^/]+)$/);
    if (delQueuedMatch) {
      const itemId = decodeURIComponent(delQueuedMatch[1]);
      const targetId = url.searchParams.get("conversationId") || activeConversationId || "__adhoc__";
      const sess = sessions.get(targetId);
      if (!sess) return sendJson(res, 404, { error: "세션을 찾을 수 없습니다." });
      sess.queue = sess.queue.filter((q) => q.id !== itemId);
      broadcast("queue", { conversationId: sess.conversationId, queue: sess.queue });
      sendJson(res, 200, { ok: true, queue: sess.queue });
      return;
    }

    if (req.method === "POST" && pathname === "/api/session/model") {
      try {
        const body = await readBody(req);
        const targetId = body.conversationId || activeConversationId || "__adhoc__";
        const sess = sessions.get(targetId);
        if (!sess?.client?.proc) return sendJson(res, 400, { error: "실행 중인 세션이 없습니다." });
        const resp = await sess.client.send({
          type: "set_model",
          provider: body.provider,
          modelId: body.modelId,
        });
        sendJson(res, 200, { ok: true, resp });
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/session/thinking") {
      try {
        const body = await readBody(req);
        const targetId = body.conversationId || activeConversationId || "__adhoc__";
        const sess = sessions.get(targetId);
        if (!sess?.client?.proc) return sendJson(res, 400, { error: "실행 중인 세션이 없습니다." });
        const resp = await sess.client.send({ type: "set_thinking_level", level: body.level });
        sendJson(res, 200, { ok: true, resp });
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/session/abort") {
      try {
        const body = await readBody(req);
        const targetId = body.conversationId || activeConversationId || "__adhoc__";
        const sess = sessions.get(targetId);
        if (!sess?.client?.proc) return sendJson(res, 400, { error: "실행 중인 세션이 없습니다." });
        await sess.client.send({ type: "abort" });
        sendJson(res, 200, { ok: true });
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/session/stop") {
      const body = await readBody(req).catch(() => ({}));
      const targetId = body.conversationId || activeConversationId || "__adhoc__";
      const sess = sessions.get(targetId);
      if (sess) {
        sess.client.stop();
        sessions.delete(targetId);
      }
      if (activeConversationId === targetId) {
        activeCwd = null;
        activeConversationId = null;
      }
      broadcastStatus();
      sendJson(res, 200, { ok: true });
      return;
    }

    // --- Doctor, Setup, Auth ---
    if (req.method === "GET" && pathname === "/api/doctor") {
      try {
        const withHandshake = url.searchParams.get("handshake") === "1";
        const report = await runDoctor({ withHandshake });
        sendJson(res, 200, report);
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/setup") {
      try {
        const body = await readBody(req);
        const result = runSetup({ centralSerena: Boolean(body.centralSerena) });
        sendJson(res, 200, result);
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    if (req.method === "GET" && pathname === "/api/paths") {
      sendJson(res, 200, getPaths());
      return;
    }

    if (req.method === "GET" && pathname === "/api/usage") {
      try {
        sendJson(res, 200, computeUsageSummary());
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }


    if (req.method === "GET" && pathname === "/api/auth/status") {
      try {
        const force = url.searchParams.get("refresh") === "1";
        const status = await getAuthStatus({ force });
        sendJson(res, 200, status);
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/auth/login") {
      try {
        const body = await readBody(req);
        const provider = String(body.provider || "google-ai-ultra").replace(/[^a-zA-Z0-9._-]/g, "");
        const apiKeyFlag = body.apiKey ? " --api-key" : "";

        // `pi auth login` requires an interactive TTY (`terminal.interactive === true`).
        // Launch inside a real terminal window so OAuth browser flow / prompts work reliably.
        let proc;
        if (process.platform === "win32") {
          proc = spawn(
            "cmd.exe",
            ["/c", "start", "/wait", "cmd", "/c", `pi auth login ${provider}${apiKeyFlag} & pause`],
            { stdio: "ignore", windowsHide: false }
          );
        } else {
          const shellCmd = `[ -f "$HOME/.config/open-harness/env.sh" ] && . "$HOME/.config/open-harness/env.sh"; pi auth login ${provider}${apiKeyFlag}; rc=$?; echo ""; if [ "$rc" -eq 0 ]; then echo "로그인 완료! 이 창을 닫으면 pidev에 자동 반영됩니다."; else echo "로그인 실패 (exit $rc)"; fi; read -rp "Enter를 누르면 창이 닫힙니다..." _`;
          const hasGnomeTerm = spawnSync("which", ["gnome-terminal"], { encoding: "utf8" }).status === 0;
          if (hasGnomeTerm) {
            proc = spawn("gnome-terminal", ["--wait", "--", "bash", "-c", shellCmd], {
              stdio: "ignore",
            });
          } else {
            proc = spawn("x-terminal-emulator", ["-e", "bash", "-c", shellCmd], {
              stdio: "ignore",
            });
          }
        }

        proc.on("error", (err) => {
          broadcast("stderr", { text: `[auth login error] ${err.message}\n` });
          broadcast("auth-done", { provider, ok: false, error: err.message });
        });
        proc.on("exit", (code) => {
          cachedAuthProfile = null;
          cachedAuthAt = 0;
          broadcast("auth-done", { provider, ok: code === 0, code });
        });
        sendJson(res, 200, { ok: true, provider });
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/auth/logout") {
      try {
        const body = await readBody(req);
        const provider = String(body.provider || "google-ai-ultra");
        const r = spawnSync("pi", ["auth", "logout", provider], {
          encoding: "utf8",
          shell: process.platform === "win32",
          windowsHide: true,
          timeout: 10000,
        });
        cachedAuthProfile = null;
        cachedAuthAt = 0;
        broadcast("auth-done", { provider, ok: r.status === 0, logout: true });
        sendJson(res, 200, { ok: r.status === 0, output: (r.stdout || r.stderr || "").trim() });
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: addr.port, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}
