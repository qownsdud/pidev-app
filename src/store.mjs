import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getPaths, isUnsafeRootOrHome } from "./paths.mjs";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "build",
  "install",
  "log",
  "__pycache__",
  ".venv",
  "venv",
  ".serena",
]);

function getStorePath() {
  const { openHarnessCfg } = getPaths();
  fs.mkdirSync(openHarnessCfg, { recursive: true });
  return path.join(openHarnessCfg, "pidev-workspace.json");
}

export function getSessionsDir() {
  const { openHarnessCfg } = getPaths();
  const dir = path.join(openHarnessCfg, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getAttachmentsDir(conversationId = null) {
  const { attachmentsDir } = getPaths();
  const safeId = conversationId
    ? String(conversationId).replace(/[^a-zA-Z0-9_-]/g, "_")
    : "shared";
  const dir = path.join(attachmentsDir, safeId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getAllowedRoots() {
  const store = loadStore();
  const paths = getPaths();
  const roots = new Set();
  const addRoot = (p) => {
    if (!p) return;
    try {
      if (fs.existsSync(p)) roots.add(fs.realpathSync(p));
    } catch {}
  };
  fs.mkdirSync(paths.emptyWorkspace, { recursive: true });
  fs.mkdirSync(paths.attachmentsDir, { recursive: true });
  addRoot(paths.emptyWorkspace);
  addRoot(paths.attachmentsDir);
  for (const proj of store.projects) addRoot(proj.path);
  for (const conv of store.conversations) {
    addRoot(conv.cwd);
    if (conv.scopePath) {
      try {
        const st = fs.statSync(conv.scopePath);
        addRoot(st.isDirectory() ? conv.scopePath : path.dirname(conv.scopePath));
      } catch {}
    }
  }
  return Array.from(roots);
}

export function assertAllowedRoot(rootDir) {
  if (!rootDir || !fs.existsSync(rootDir)) {
    throw new Error(`존재하지 않는 루트 경로입니다: ${rootDir}`);
  }
  const realTarget = fs.realpathSync(rootDir);
  const allowed = getAllowedRoots();
  for (const ar of allowed) {
    if (realTarget === ar || realTarget.startsWith(ar + path.sep)) {
      return realTarget;
    }
  }
  throw new Error(`허용되지 않은 루트 경로입니다: ${rootDir}`);
}

export function loadStore() {
  const p = getStorePath();
  const defaultLimits = { fiveHourTokens: 2000000, weeklyTokens: 20000000 };
  if (!fs.existsSync(p)) {
    return { projects: [], conversations: [], limits: defaultLimits };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    return {
      projects: Array.isArray(parsed.projects) ? parsed.projects : [],
      conversations: Array.isArray(parsed.conversations) ? parsed.conversations : [],
      limits: {
        fiveHourTokens: Number(parsed.limits?.fiveHourTokens) || defaultLimits.fiveHourTokens,
        weeklyTokens: Number(parsed.limits?.weeklyTokens) || defaultLimits.weeklyTokens,
      },
    };
  } catch {
    return { projects: [], conversations: [], limits: defaultLimits };
  }
}

export function saveLimits({ fiveHourTokens, weeklyTokens }) {
  const store = loadStore();
  if (Number(fiveHourTokens) > 0) store.limits.fiveHourTokens = Math.floor(Number(fiveHourTokens));
  if (Number(weeklyTokens) > 0) store.limits.weeklyTokens = Math.floor(Number(weeklyTokens));
  saveStore(store);
  return store.limits;
}

function walkJsonlFiles(dir, out = []) {
  if (!dir || !fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJsonlFiles(full, out);
    else if (ent.isFile() && ent.name.endsWith(".jsonl")) out.push(full);
  }
  return out;
}

export function computeUsageSummary() {
  const paths = getPaths();
  const files = [
    ...walkJsonlFiles(getSessionsDir()),
    ...walkJsonlFiles(path.join(paths.piAgentDir, "sessions")),
  ];

  const seen = new Set();
  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let requests = 0;

  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const msg = rec.message || rec;
      const usage = msg?.usage || rec.usage;
      if (!usage) continue;
      const inp = Number(usage.input || 0);
      const out = Number(usage.output || 0);
      const cacheR = Number(usage.cacheRead || 0);
      const total = Number(usage.totalTokens) || inp + out + cacheR;
      if (!total) continue;

      const tsRaw = rec.timestamp || msg.timestamp || 0;
      const dedupKey = rec.id || `${file}:${tsRaw}:${total}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      totalTokens += total;
      inputTokens += inp;
      outputTokens += out;
      cacheReadTokens += cacheR;
      requests += 1;
    }
  }

  return {
    totalTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    requests,
    source: "local-sessions",
  };
}

export function saveStore(store) {
  const p = getStorePath();
  fs.writeFileSync(p, JSON.stringify(store, null, 2) + "\n", "utf8");
}

export function addProject(dirPath) {
  const resolved = fs.realpathSync(path.resolve(dirPath));
  if (!fs.statSync(resolved).isDirectory()) {
    throw new Error("선택한 경로가 디렉토리가 아닙니다.");
  }
  if (isUnsafeRootOrHome(resolved)) {
    throw new Error(`루트/홈 디렉토리(${resolved})는 프로젝트로 추가할 수 없습니다.`);
  }
  const store = loadStore();
  const existing = store.projects.find((p) => p.path === resolved);
  if (existing) return { project: existing, store };

  const project = {
    id: crypto.randomUUID(),
    name: path.basename(resolved),
    path: resolved,
    expanded: true,
    createdAt: Date.now(),
  };
  store.projects.unshift(project);
  saveStore(store);
  return { project, store };
}

export function removeProject(projectId) {
  const store = loadStore();
  store.projects = store.projects.filter((p) => p.id !== projectId);
  store.conversations = store.conversations.filter((c) => c.projectId !== projectId);
  saveStore(store);
  return store;
}

export function resolveScope(projectId, scopePath) {
  const store = loadStore();
  const paths = getPaths();
  if (!projectId) {
    fs.mkdirSync(paths.emptyWorkspace, { recursive: true });
    return { project: null, scopePath: null, cwd: paths.emptyWorkspace, isFile: false };
  }
  const proj = store.projects.find((p) => p.id === projectId);
  if (!proj) throw new Error("프로젝트를 찾을 수 없습니다.");
  if (!fs.existsSync(proj.path)) throw new Error(`프로젝트 경로가 존재하지 않습니다: ${proj.path}`);

  const realRoot = fs.realpathSync(proj.path);
  const target = scopePath ? fs.realpathSync(path.resolve(scopePath)) : realRoot;
  if (target !== realRoot && !target.startsWith(realRoot + path.sep)) {
    throw new Error("프로젝트 디렉토리 밖의 경로는 선택할 수 없습니다.");
  }
  const stat = fs.statSync(target);
  const isFile = stat.isFile();
  const cwd = isFile ? path.dirname(target) : target;
  return { project: proj, scopePath: target, cwd, isFile };
}

function getNextTabOrder(conversations, projectId, scopePath) {
  let maxOrder = -1;
  for (const c of conversations) {
    if ((c.projectId || null) === (projectId || null) && (c.scopePath || c.cwd) === scopePath) {
      const ord = typeof c.tabOrder === "number" ? c.tabOrder : maxOrder + 1;
      if (ord > maxOrder) maxOrder = ord;
    }
  }
  return maxOrder + 1;
}

export function createConversation({ projectId = null, scopePath = null, title } = {}) {
  const { scopePath: resolvedScope, cwd, isFile } = resolveScope(projectId, scopePath);
  const store = loadStore();
  const now = Date.now();
  const trimmedTitle = title?.trim() || "";
  const defaultTitle = trimmedTitle
    ? trimmedTitle
    : resolvedScope
      ? path.basename(resolvedScope)
      : "New Conversation";

  const conv = {
    id: crypto.randomUUID(),
    projectId: projectId || null,
    scopePath: resolvedScope,
    cwd,
    isFile,
    title: defaultTitle,
    customTitle: Boolean(trimmedTitle),
    tabOrder: projectId ? getNextTabOrder(store.conversations, projectId, resolvedScope) : undefined,
    createdAt: now,
    updatedAt: now,
  };
  store.conversations.unshift(conv);
  saveStore(store);
  return { conversation: conv, store };
}

export function touchConversation(convId, { title } = {}) {
  const store = loadStore();
  const conv = store.conversations.find((c) => c.id === convId);
  if (!conv) return store;
  conv.updatedAt = Date.now();
  if (
    title &&
    !conv.customTitle &&
    (conv.title === "New Conversation" || conv.title === path.basename(conv.scopePath || ""))
  ) {
    conv.title = title.slice(0, 48);
  }
  store.conversations.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  saveStore(store);
  return store;
}

export function deleteConversation(convId) {
  const store = loadStore();
  store.conversations = store.conversations.filter((c) => c.id !== convId);
  saveStore(store);
  return store;
}

function findSessionJsonlPath(convId) {
  const dir = getSessionsDir();
  if (!fs.existsSync(dir)) return null;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
    if (!ent.name.includes(convId)) continue;
    const full = path.join(dir, ent.name);
    try {
      const content = fs.readFileSync(full, "utf8");
      const nl = content.indexOf("\n");
      const firstLine = nl === -1 ? content : content.slice(0, nl);
      const hdr = JSON.parse(firstLine);
      if (hdr && hdr.type === "session" && hdr.id === convId) {
        return full;
      }
    } catch {}
  }
  return null;
}

function getActiveBranchEntries(rawLines) {
  const parsed = [];
  for (const line of rawLines) {
    if (!line.trim()) continue;
    try {
      parsed.push({ raw: line, obj: JSON.parse(line) });
    } catch {}
  }
  if (parsed.length === 0) return { header: null, chain: [] };
  const header = parsed[0];
  const entries = parsed.slice(1);
  if (entries.length === 0) return { header, chain: [] };

  const byId = new Map();
  for (const e of entries) {
    if (e.obj && e.obj.id) byId.set(e.obj.id, e);
  }
  // Walk back from last entry along parentId to get the exact active branch
  const leaf = entries[entries.length - 1];
  if (!leaf.obj?.id) {
    return { header, chain: entries };
  }
  const chain = [];
  const seen = new Set();
  let cur = leaf;
  while (cur && cur.obj && !seen.has(cur.obj.id)) {
    seen.add(cur.obj.id);
    chain.push(cur);
    cur = cur.obj.parentId ? byId.get(cur.obj.parentId) : null;
  }
  chain.reverse();
  return { header, chain };
}

export function countSessionUserTurns(convId) {
  const filePath = findSessionJsonlPath(convId);
  if (!filePath) return 0;
  try {
    const rawLines = fs.readFileSync(filePath, "utf8").split("\n");
    const { chain } = getActiveBranchEntries(rawLines);
    let count = 0;
    for (const e of chain) {
      if (e.obj?.type === "message" && e.obj.message?.role === "user") count++;
    }
    return count;
  } catch {
    return 0;
  }
}

export function truncateSessionBeforeUserTurn(convId, turnIndex) {
  const filePath = findSessionJsonlPath(convId);
  if (!filePath) {
    return { found: false, originalAttachments: [] };
  }
  const rawLines = fs.readFileSync(filePath, "utf8").split("\n");
  const { header, chain } = getActiveBranchEntries(rawLines);
  if (!header) return { found: false, originalAttachments: [] };

  let userIdx = 0;
  let cutPos = -1;
  let originalAttachments = [];

  for (let i = 0; i < chain.length; i++) {
    const obj = chain[i].obj;
    if (obj?.type === "message" && obj.message?.role === "user") {
      if (userIdx === turnIndex) {
        cutPos = i;
        // Extract original attachment metadata if present
        const content = obj.message.content;
        const text =
          typeof content === "string"
            ? content
            : Array.isArray(content)
              ? content.filter((b) => b.type === "text" && b.text).map((b) => b.text).join("\n")
              : "";
        const m = text.match(/^<!-- pidev-attachments: (\[.*?\]) -->\n/);
        if (m) {
          try {
            originalAttachments = JSON.parse(m[1]);
          } catch {}
        }
        break;
      }
      userIdx++;
    }
  }

  if (cutPos === -1) {
    throw new Error(`대화 턴 #${turnIndex + 1}을 찾을 수 없습니다.`);
  }

  const kept = [header.raw, ...chain.slice(0, cutPos).map((e) => e.raw)];
  const tmpPath = `${filePath}.tmp.${Date.now()}`;
  fs.writeFileSync(tmpPath, kept.join("\n") + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);

  return { found: true, keptCount: cutPos, originalAttachments };
}

function updateSessionFileCwd(convId, newCwd) {
  const dir = getSessionsDir();
  if (!fs.existsSync(dir)) return false;
  let updated = false;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
    if (!ent.name.includes(convId)) continue;
    const full = path.join(dir, ent.name);
    try {
      const content = fs.readFileSync(full, "utf8");
      const nl = content.indexOf("\n");
      const firstLine = nl === -1 ? content : content.slice(0, nl);
      const rest = nl === -1 ? "" : content.slice(nl);
      const hdr = JSON.parse(firstLine);
      if (hdr && hdr.type === "session" && hdr.id === convId) {
        hdr.cwd = newCwd;
        fs.writeFileSync(full, JSON.stringify(hdr) + rest, "utf8");
        updated = true;
      }
    } catch {}
  }
  return updated;
}

export function renameConversation(convId, title) {
  const nextTitle = String(title || "").trim().slice(0, 120);
  if (!nextTitle) throw new Error("대화 이름을 입력하세요.");
  const store = loadStore();
  const conv = store.conversations.find((c) => c.id === convId);
  if (!conv) throw new Error("대화를 찾을 수 없습니다.");
  conv.title = nextTitle;
  conv.customTitle = true;
  conv.updatedAt = Date.now();
  saveStore(store);
  return { conversation: conv, store };
}

export function moveConversation(convId, { projectId = null, scopePath = null } = {}) {
  const { scopePath: resolvedScope, cwd, isFile } = resolveScope(projectId, scopePath);
  const store = loadStore();
  const conv = store.conversations.find((c) => c.id === convId);
  if (!conv) throw new Error("대화를 찾을 수 없습니다.");
  const prevCwd = conv.cwd;
  conv.projectId = projectId || null;
  conv.scopePath = resolvedScope;
  conv.cwd = cwd;
  conv.isFile = isFile;
  conv.tabOrder = projectId
    ? getNextTabOrder(
        store.conversations.filter((c) => c.id !== convId),
        projectId,
        resolvedScope
      )
    : undefined;
  conv.updatedAt = Date.now();
  if (prevCwd !== cwd) {
    updateSessionFileCwd(convId, cwd);
  }
  saveStore(store);
  return { conversation: conv, store, cwdChanged: prevCwd !== cwd };
}

export function reorderScopeConversations({ projectId = null, scopePath = null, orderedIds = [] } = {}) {
  if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
    return loadStore();
  }
  const store = loadStore();
  const orderMap = new Map();
  orderedIds.forEach((id, idx) => orderMap.set(String(id), idx));

  let nextTail = orderedIds.length;
  for (const c of store.conversations) {
    if ((c.projectId || null) === (projectId || null) && (c.scopePath || c.cwd) === scopePath) {
      if (orderMap.has(c.id)) {
        c.tabOrder = orderMap.get(c.id);
      } else {
        c.tabOrder = nextTail++;
      }
    }
  }
  saveStore(store);
  return store;
}

function assertInsideRoot(rootDir, targetRel) {
  const realRoot = fs.realpathSync(rootDir);
  const full = path.resolve(realRoot, targetRel || ".");
  if (full !== realRoot && !full.startsWith(realRoot + path.sep)) {
    throw new Error("프로젝트 디렉토리 밖의 경로에는 접근할 수 없습니다.");
  }
  return { realRoot, full };
}

export function listProjectDir(rootDir, relDir = "") {
  const { realRoot, full } = assertInsideRoot(rootDir, relDir);
  const entries = fs.readdirSync(full, { withFileTypes: true });
  const items = [];
  for (const ent of entries) {
    if (ent.isDirectory() && IGNORED_DIRS.has(ent.name)) continue;
    const itemFull = path.join(full, ent.name);
    const rel = path.relative(realRoot, itemFull).replace(/\\/g, "/");
    items.push({
      name: ent.name,
      relPath: rel,
      fullPath: itemFull,
      isDir: ent.isDirectory(),
    });
  }
  items.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return items;
}

export function resolveProjectFile(rootDir, relPath) {
  const { realRoot, full } = assertInsideRoot(rootDir, relPath);
  const stat = fs.statSync(full);
  if (!stat.isFile()) throw new Error("파일이 아닙니다.");
  const rel = path.relative(realRoot, full).replace(/\\/g, "/");
  const ext = path.extname(full).toLowerCase();
  return { fullPath: full, relPath: rel, size: stat.size, ext };
}

export function readProjectFile(rootDir, relPath) {
  const info = resolveProjectFile(rootDir, relPath);
  const maxBytes = 512 * 1024;
  if (info.size > maxBytes) {
    const fd = fs.openSync(info.fullPath, "r");
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    fs.closeSync(fd);
    const slice = buf.subarray(0, bytesRead);
    const isBinary = slice.subarray(0, Math.min(slice.length, 4096)).includes(0);
    return {
      path: info.relPath,
      fullPath: info.fullPath,
      ext: info.ext,
      size: info.size,
      truncated: true,
      binary: isBinary,
      content: isBinary ? "" : slice.toString("utf8") + "\n\n... (512KB 초과로 생략됨)",
    };
  }
  const buf = fs.readFileSync(info.fullPath);
  const isBinary = buf.subarray(0, Math.min(buf.length, 4096)).includes(0);
  return {
    path: info.relPath,
    fullPath: info.fullPath,
    ext: info.ext,
    size: info.size,
    truncated: false,
    binary: isBinary,
    content: isBinary ? "" : buf.toString("utf8"),
  };
}

export function writeProjectFile(rootDir, relPath, content) {
  const { realRoot, full } = assertInsideRoot(rootDir, relPath);
  if (fs.existsSync(full) && !fs.statSync(full).isFile()) {
    throw new Error("디렉토리에는 덮어쓸 수 없습니다.");
  }
  const text = String(content ?? "");
  fs.writeFileSync(full, text, "utf8");
  const stat = fs.statSync(full);
  return {
    ok: true,
    path: path.relative(realRoot, full).replace(/\\/g, "/"),
    fullPath: full,
    size: stat.size,
    lines: text.split("\n").length,
  };
}

export function indexWorkspaceFiles(rootDir, { maxDepth = 6, maxFiles = 3000 } = {}) {
  const realRoot = fs.realpathSync(rootDir);
  const files = [];
  let truncated = false;

  function walk(dir, depth) {
    if (files.length >= maxFiles) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const ent of entries) {
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) continue;
        if (depth < maxDepth) walk(full, depth + 1);
      } else if (ent.isFile()) {
        const rel = path.relative(realRoot, full).replace(/\\/g, "/");
        files.push({
          relPath: rel,
          fullPath: full,
          name: ent.name,
        });
      }
    }
  }

  walk(realRoot, 0);
  return { root: realRoot, files, truncated };
}

export function resolveCandidatePaths(
  { projectRoot = null, cwd = null } = {},
  candidates = []
) {
  const allowedRoots = getAllowedRoots();
  const searchBases = [];
  const pushBase = (p) => {
    if (!p) return;
    try {
      if (fs.existsSync(p)) {
        const rp = fs.realpathSync(p);
        if (!searchBases.includes(rp)) searchBases.push(rp);
      }
    } catch {}
  };
  pushBase(projectRoot);
  pushBase(cwd);

  const isInsideAllowed = (fullPath) => {
    for (const ar of allowedRoots) {
      if (fullPath === ar || fullPath.startsWith(ar + path.sep)) return ar;
    }
    for (const sb of searchBases) {
      if (fullPath === sb || fullPath.startsWith(sb + path.sep)) return sb;
    }
    return null;
  };

  const resolved = {};
  for (const raw of candidates.slice(0, 120)) {
    const cand = String(raw || "").trim();
    if (!cand) continue;
    const clean = cand.replace(/^["'`]+|["'`.,;:!?)]+$/g, "").replace(/#L\d+(?:-L?\d+)?$/i, "").replace(/:\d+(?::\d+)?$/, "");
    if (!clean) continue;

    const tryFull = (target, baseRoot) => {
      try {
        if (!fs.existsSync(target)) return null;
        const realFull = fs.realpathSync(target);
        const st = fs.statSync(realFull);
        if (!st.isFile()) return null;
        const matchedRoot = baseRoot && (realFull === baseRoot || realFull.startsWith(baseRoot + path.sep))
          ? baseRoot
          : isInsideAllowed(realFull);
        if (!matchedRoot) return null;
        const rel = path.relative(matchedRoot, realFull).replace(/\\/g, "/");
        return { root: matchedRoot, relPath: rel, fullPath: realFull, name: path.basename(realFull) };
      } catch {
        return null;
      }
    };

    let hit = null;
    if (path.isAbsolute(clean)) {
      hit = tryFull(clean, searchBases[0] || null);
    } else {
      for (const base of searchBases) {
        hit = tryFull(path.resolve(base, clean), base);
        if (hit) break;
      }
    }
    if (hit) {
      resolved[cand] = hit;
    }
  }
  return resolved;
}

export function buildWorkspaceSystemPrompt({ projectId = null, scopePath = null, cwd = null, isFile = false } = {}) {
  const store = loadStore();
  const proj = projectId ? store.projects.find((p) => p.id === projectId) : null;

  if (!proj || !cwd) {
    return [
      "[Workspace Context]",
      `현재 대화는 특정 프로젝트 폴더에 속하지 않은 독립 대화(standalone)입니다.`,
      `기본 작업 디렉토리(cwd): ${cwd || "isolated empty-workspace"}`,
      `사용자가 파일을 첨부하거나 경로를 지정하면 해당 파일을 읽고 분석할 수 있습니다.`,
    ].join("\n");
  }

  let realProjRoot = proj.path;
  let realCwd = cwd;
  try {
    realProjRoot = fs.realpathSync(proj.path);
  } catch {}
  try {
    realCwd = fs.realpathSync(cwd);
  } catch {}

  // Build shallow tree snapshot (depth <= 2, max 60 items) of realCwd
  const treeLines = [];
  const maxItems = 60;
  function snap(dir, prefix, depth) {
    if (treeLines.length >= maxItems) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const ent of entries) {
      if (treeLines.length >= maxItems) {
        treeLines.push(`${prefix}... (more items)`);
        return;
      }
      if (ent.isDirectory() && IGNORED_DIRS.has(ent.name)) continue;
      if (ent.isDirectory()) {
        treeLines.push(`${prefix}${ent.name}/`);
        if (depth < 1) {
          snap(path.join(dir, ent.name), `${prefix}  `, depth + 1);
        }
      } else if (ent.isFile()) {
        treeLines.push(`${prefix}${ent.name}`);
      }
    }
  }
  snap(realCwd, "  ", 0);

  const lines = [
    "[Active Workspace Context]",
    `- 프로젝트 루트: ${realProjRoot} (${proj.name})`,
    `- 현재 활성 워크스페이스 폴더(cwd): ${realCwd}`,
  ];
  if (isFile && scopePath) {
    lines.push(`- 포커스 파일: ${scopePath}`);
  }
  lines.push(
    `- 권한 및 역할: 당신은 현재 폴더(${realCwd})와 그 모든 하위 폴더·파일을 직접 탐색하고 읽고 생성·수정·실행할 수 있는 로컬 코딩 에이전트입니다.`,
    `- 프로젝트 루트(${realProjRoot}) 내부의 상위/형제 폴더 파일도 필요 시 접근하여 작업할 수 있습니다.`,
    `- 파일을 생성하거나 수정·참조할 때는 사용자가 클릭하여 뷰어로 바로 열 수 있도록 정확한 상대 경로(예: \`src/index.js\`) 또는 파일명을 명확히 언급하세요.`
  );
  if (treeLines.length > 0) {
    lines.push(`- 현재 폴더(${realCwd}) 상위 구조 스냅샷:`, ...treeLines);
  }
  return lines.join("\n");
}
