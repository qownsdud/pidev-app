import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { runDoctor } from "./doctor.mjs";
import { runSetup } from "./setup.mjs";
import { isUnsafeRootOrHome, getPaths } from "./paths.mjs";
import { PiRpcClient } from "./rpc-client.mjs";
import {
  loadStore,
  addProject,
  removeProject,
  resolveScope,
  createConversation,
  touchConversation,
  deleteConversation,
  getSessionsDir,
  listProjectDir,
  resolveProjectFile,
  readProjectFile,
  writeProjectFile,
  computeUsageSummary,
  saveLimits,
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
  ".json": "application/json; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".py": "text/plain; charset=utf-8",
};

const PUBLIC_HTML_PATH = path.join(
  path.dirname(new URL(import.meta.url).pathname),
  "..",
  "public",
  "index.html"
);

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
  let rpc = null;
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

  async function openRpcSession({ cwd, conversationId = null, noSession = false }) {
    if (rpc) {
      rpc.stop();
      rpc = null;
    }
    activeCwd = cwd;
    activeConversationId = conversationId;

    const client = new PiRpcClient({
      cwd,
      sessionDir: noSession ? undefined : getSessionsDir(),
      sessionId: noSession ? undefined : conversationId || undefined,
      noSession,
    });
    rpc = client;

    client.on("event", (ev) => {
      if (rpc !== client) return;
      broadcast("rpc", { conversationId: activeConversationId, event: ev });
    });
    client.on("stderr", (txt) => {
      if (rpc !== client) return;
      broadcast("stderr", { text: txt });
    });
    client.on("exit", (info) => {
      if (rpc !== client) return;
      rpc = null;
      activeCwd = null;
      broadcast("status", {
        activeCwd: null,
        activeConversationId: null,
        running: false,
        exit: info,
      });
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

    broadcast("status", {
      activeCwd,
      activeConversationId,
      running: true,
      state: stateResp.data,
    });

    return { state: stateResp.data, messages, models };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(fs.readFileSync(PUBLIC_HTML_PATH, "utf8"));
      return;
    }

    if (req.method === "GET" && pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(
        `event: status\ndata: ${JSON.stringify({
          activeCwd,
          activeConversationId,
          running: Boolean(rpc),
        })}\n\n`
      );
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    // --- Workspace (Projects & Scoped Conversations) ---
    if (req.method === "GET" && pathname === "/api/workspace") {
      const store = loadStore();
      sendJson(res, 200, {
        ...store,
        activeConversationId,
        activeCwd,
        running: Boolean(rpc),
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
      const activeConv = prevStore.conversations.find((c) => c.id === activeConversationId);
      if (activeConv && activeConv.projectId === delId && rpc) {
        rpc.stop();
        rpc = null;
        activeConversationId = null;
        activeCwd = null;
      }
      const store = removeProject(delId);
      sendJson(res, 200, { ok: true, ...store });
      return;
    }

    // Select a folder or file scope -> open its latest conversation or create one
    if (req.method === "POST" && pathname === "/api/scope/select") {
      try {
        const body = await readBody(req);
        const { scopePath } = resolveScope(body.projectId || null, body.scopePath || null);
        let store = loadStore();
        let conv = store.conversations.find(
          (c) => (c.projectId || null) === (body.projectId || null) && (c.scopePath || c.cwd) === scopePath
        );
        if (!conv) {
          const created = createConversation({
            projectId: body.projectId || null,
            scopePath,
          });
          conv = created.conversation;
          store = created.store;
        }
        const session = await openRpcSession({ cwd: conv.cwd, conversationId: conv.id });
        sendJson(res, 200, { ok: true, conversation: conv, ...store, ...session });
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

    const delConvMatch =
      req.method === "DELETE" && pathname.match(/^\/api\/conversations\/([^/]+)$/);
    if (delConvMatch) {
      const convId = decodeURIComponent(delConvMatch[1]);
      if (activeConversationId === convId && rpc) {
        rpc.stop();
        rpc = null;
        activeConversationId = null;
        activeCwd = null;
      }
      const store = deleteConversation(convId);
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
        const items = listProjectDir(root, dir);
        sendJson(res, 200, { root, dir, items });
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
        const data = readProjectFile(root, filePath);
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
        const result = writeProjectFile(root, filePath, body.content);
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
        const info = resolveProjectFile(root, filePath);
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
      if (!rpc) return sendJson(res, 400, { error: "먼저 좌측에서 폴더나 대화를 선택하세요." });
      try {
        const body = await readBody(req);
        const message = String(body.message || "").trim();
        if (!message) return sendJson(res, 400, { error: "메시지를 입력하세요." });
        if (activeConversationId) {
          const updated = touchConversation(activeConversationId, { title: message });
          broadcast("workspace", updated);
        }
        const resp = await rpc.send({ type: "prompt", message });
        sendJson(res, 200, { ok: true, resp });
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/session/model") {
      if (!rpc) return sendJson(res, 400, { error: "실행 중인 세션이 없습니다." });
      try {
        const body = await readBody(req);
        const resp = await rpc.send({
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
      if (!rpc) return sendJson(res, 400, { error: "실행 중인 세션이 없습니다." });
      try {
        const body = await readBody(req);
        const resp = await rpc.send({ type: "set_thinking_level", level: body.level });
        sendJson(res, 200, { ok: true, resp });
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/session/abort") {
      if (!rpc) return sendJson(res, 400, { error: "실행 중인 세션이 없습니다." });
      try {
        await rpc.send({ type: "abort" });
        sendJson(res, 200, { ok: true });
      } catch (e) {
        sendJson(res, 500, { error: e.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/session/stop") {
      if (rpc) {
        rpc.stop();
        rpc = null;
        activeCwd = null;
        activeConversationId = null;
      }
      broadcast("status", { activeCwd: null, activeConversationId: null, running: false });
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

    if (req.method === "POST" && pathname === "/api/usage/limits") {
      try {
        const body = await readBody(req);
        const limits = saveLimits(body);
        sendJson(res, 200, { ok: true, limits, usage: computeUsageSummary() });
      } catch (e) {
        sendJson(res, 400, { error: e.message });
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
