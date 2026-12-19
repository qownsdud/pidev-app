import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ProjectEntry, WorkspaceSettings } from "../../src/types/pidevBridge.ts";
import { getPaths, isUnsafeRootOrHome } from "../shared/paths.ts";
import {
  DEFAULT_SETTINGS,
  IGNORED_DIRS,
  assertInsideWorkspace,
  indexWorkspaceFiles,
  listWorkspaceDir,
  readWorkspaceFile,
  writeWorkspaceFile,
} from "../shared/workspaceStore.ts";

export interface ConversationEntry {
  id: string;
  projectId: string | null;
  scopePath: string | null;
  cwd: string;
  isFile: boolean;
  title: string;
  customTitle: boolean;
  tabOrder?: number;
  modelStrategy?: string;
  verifyPolicy?: string;
  refWorkspaces?: string[];
  createdAt: number;
  updatedAt: number;
}

export interface SessionMessageBlock {
  type: "text" | "thinking" | "toolCall" | "tool_use";
  text?: string;
  thinking?: string;
  id?: string;
  toolCallId?: string;
  name?: string;
  toolName?: string;
  arguments?: Record<string, unknown>;
}

export interface SessionMessage {
  role: "user" | "assistant" | "toolResult";
  content: string | SessionMessageBlock[];
  toolCallId?: string;
  isError?: boolean;
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    totalTokens: number;
  };
  timestamp?: number;
}

export interface CompatWorkspaceData {
  projects: ProjectEntry[];
  conversations: ConversationEntry[];
  limits: {
    fiveHourTokens: number;
    weeklyTokens: number;
  };
  settings: WorkspaceSettings;
  verifyCommandByWorkspace: Record<string, string>;
}

function getCompatConfigRoot(): string {
  if (process.env.PIDEV_TEST_CONFIG_DIR) {
    fs.mkdirSync(process.env.PIDEV_TEST_CONFIG_DIR, { recursive: true });
    return process.env.PIDEV_TEST_CONFIG_DIR;
  }
  const { openHarnessCfg } = getPaths();
  fs.mkdirSync(openHarnessCfg, { recursive: true });
  return openHarnessCfg;
}

function getStorePath(): string {
  return path.join(getCompatConfigRoot(), "pidev-workspace.json");
}

export function getSessionsDir(): string {
  const dir = path.join(getCompatConfigRoot(), "sessions");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getAttachmentsDir(conversationId: string | null = null): string {
  const { home } = getPaths();
  const safeId = conversationId
    ? String(conversationId).replace(/[^a-zA-Z0-9_-]/g, "_")
    : "shared";
  const dir = path.join(home, ".pidev", "attachments", safeId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function loadCompatStore(): CompatWorkspaceData {
  const p = getStorePath();
  const defaultLimits = { fiveHourTokens: 2_000_000, weeklyTokens: 20_000_000 };
  if (!fs.existsSync(p)) {
    return {
      projects: [],
      conversations: [],
      limits: defaultLimits,
      settings: { ...DEFAULT_SETTINGS, theme: "light", fontStyle: "paper" },
      verifyCommandByWorkspace: {},
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<CompatWorkspaceData>;
    return {
      projects: Array.isArray(parsed.projects) ? parsed.projects : [],
      conversations: Array.isArray(parsed.conversations) ? parsed.conversations : [],
      limits: {
        fiveHourTokens: Number(parsed.limits?.fiveHourTokens) || defaultLimits.fiveHourTokens,
        weeklyTokens: Number(parsed.limits?.weeklyTokens) || defaultLimits.weeklyTokens,
      },
      settings: {
        ...DEFAULT_SETTINGS,
        theme: "light",
        fontStyle: "paper",
        ...(parsed.settings || {}),
      },
      verifyCommandByWorkspace: parsed.verifyCommandByWorkspace || {},
    };
  } catch {
    return {
      projects: [],
      conversations: [],
      limits: defaultLimits,
      settings: { ...DEFAULT_SETTINGS, theme: "light", fontStyle: "paper" },
      verifyCommandByWorkspace: {},
    };
  }
}

export function saveCompatStore(store: CompatWorkspaceData): void {
  const p = getStorePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, p);
}

export function updateCompatSettings(
  patch: Partial<WorkspaceSettings>,
  workspaceRoot?: string | null
): CompatWorkspaceData {
  const store = loadCompatStore();
  if (patch.verifyCommand !== undefined && workspaceRoot) {
    store.verifyCommandByWorkspace[workspaceRoot] = patch.verifyCommand;
  }
  store.settings = {
    ...store.settings,
    ...patch,
  };
  saveCompatStore(store);
  return store;
}

export function getEffectiveSettings(workspaceRoot?: string | null): WorkspaceSettings {
  const store = loadCompatStore();
  const cmd =
    workspaceRoot && store.verifyCommandByWorkspace[workspaceRoot] !== undefined
      ? store.verifyCommandByWorkspace[workspaceRoot]
      : store.settings.verifyCommand;
  return {
    ...store.settings,
    verifyCommand: cmd,
  };
}

export function getAllowedRoots(): string[] {
  const store = loadCompatStore();
  const paths = getPaths();
  const roots = new Set<string>();
  const addRoot = (p?: string | null) => {
    if (!p) return;
    try {
      if (fs.existsSync(p)) roots.add(fs.realpathSync(p));
    } catch {
      // ignore
    }
  };

  fs.mkdirSync(paths.emptyWorkspace, { recursive: true });
  const attBase = path.join(paths.home, ".pidev", "attachments");
  fs.mkdirSync(attBase, { recursive: true });
  addRoot(paths.emptyWorkspace);
  addRoot(attBase);

  for (const proj of store.projects) {
    addRoot(proj.path);
  }
  for (const conv of store.conversations) {
    addRoot(conv.cwd);
    if (Array.isArray(conv.refWorkspaces)) {
      for (const rw of conv.refWorkspaces) addRoot(rw);
    }
    if (conv.scopePath) {
      try {
        const st = fs.statSync(conv.scopePath);
        addRoot(st.isDirectory() ? conv.scopePath : path.dirname(conv.scopePath));
      } catch {
        // ignore
      }
    }
  }
  return Array.from(roots);
}

export function assertAllowedRoot(rootDir: string): string {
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

export function addCompatProject(dirPath: string): {
  project: ProjectEntry;
  store: CompatWorkspaceData;
} {
  const resolved = fs.realpathSync(path.resolve(dirPath));
  if (!fs.statSync(resolved).isDirectory()) {
    throw new Error("선택한 경로가 디렉터리가 아닙니다.");
  }
  if (isUnsafeRootOrHome(resolved)) {
    throw new Error(`루트/홈 디렉터리(${resolved})는 프로젝트로 추가할 수 없습니다.`);
  }
  const store = loadCompatStore();
  const existing = store.projects.find((p) => p.path === resolved);
  if (existing) return { project: existing, store };

  const project: ProjectEntry = {
    id: crypto.randomUUID(),
    name: path.basename(resolved),
    path: resolved,
    expanded: true,
    createdAt: Date.now(),
  };
  store.projects.unshift(project);
  saveCompatStore(store);
  return { project, store };
}

export function removeCompatProject(projectId: string): CompatWorkspaceData {
  const store = loadCompatStore();
  store.projects = store.projects.filter((p) => p.id !== projectId);
  store.conversations = store.conversations.filter((c) => c.projectId !== projectId);
  saveCompatStore(store);
  return store;
}

export function resolveScope(
  projectId: string | null,
  scopePath: string | null
): {
  project: ProjectEntry | null;
  scopePath: string | null;
  cwd: string;
  isFile: boolean;
} {
  const store = loadCompatStore();
  const paths = getPaths();
  if (!projectId) {
    fs.mkdirSync(paths.emptyWorkspace, { recursive: true });
    return { project: null, scopePath: null, cwd: paths.emptyWorkspace, isFile: false };
  }
  const proj = store.projects.find((p) => p.id === projectId);
  if (!proj) throw new Error("프로젝트를 찾을 수 없습니다.");
  if (!fs.existsSync(proj.path)) {
    throw new Error(`프로젝트 경로가 존재하지 않습니다: ${proj.path}`);
  }

  const realRoot = fs.realpathSync(proj.path);
  const target = scopePath ? fs.realpathSync(path.resolve(scopePath)) : realRoot;
  const insideProject = target === realRoot || target.startsWith(realRoot + path.sep);
  if (!insideProject) {
    throw new Error("프로젝트 밖의 경로는 선택할 수 없습니다.");
  }
  const stat = fs.statSync(target);
  const isFile = stat.isFile();
  const cwd = isFile ? path.dirname(target) : target;
  return { project: proj, scopePath: target, cwd, isFile };
}

function getNextTabOrder(
  conversations: ConversationEntry[],
  projectId: string | null,
  scopePath: string | null
): number {
  let maxOrder = -1;
  for (const c of conversations) {
    if ((c.projectId || null) === (projectId || null) && (c.scopePath || c.cwd) === scopePath) {
      const ord = typeof c.tabOrder === "number" ? c.tabOrder : maxOrder + 1;
      if (ord > maxOrder) maxOrder = ord;
    }
  }
  return maxOrder + 1;
}

export function createConversation(opts: {
  projectId?: string | null;
  scopePath?: string | null;
  title?: string;
} = {}): { conversation: ConversationEntry; store: CompatWorkspaceData } {
  const { scopePath: resolvedScope, cwd, isFile } = resolveScope(
    opts.projectId || null,
    opts.scopePath || null
  );
  const store = loadCompatStore();
  const now = Date.now();
  const trimmedTitle = opts.title?.trim() || "";
  const defaultTitle = trimmedTitle
    ? trimmedTitle
    : resolvedScope
      ? path.basename(resolvedScope)
      : "New Conversation";

  const conv: ConversationEntry = {
    id: crypto.randomUUID(),
    projectId: opts.projectId || null,
    scopePath: resolvedScope,
    cwd,
    isFile,
    title: defaultTitle,
    customTitle: Boolean(trimmedTitle),
    tabOrder: opts.projectId
      ? getNextTabOrder(store.conversations, opts.projectId, resolvedScope)
      : undefined,
    modelStrategy: "auto:auto",
    verifyPolicy: "auto",
    createdAt: now,
    updatedAt: now,
  };
  store.conversations.unshift(conv);
  saveCompatStore(store);
  writeFreshSessionJsonl(conv.id, conv.cwd);
  return { conversation: conv, store };
}

export function touchConversation(
  convId: string,
  {
    title,
    modelStrategy,
    verifyPolicy,
  }: { title?: string; modelStrategy?: string; verifyPolicy?: string } = {}
): CompatWorkspaceData {
  const store = loadCompatStore();
  const conv = store.conversations.find((c) => c.id === convId);
  if (!conv) return store;
  conv.updatedAt = Date.now();
  if (modelStrategy) conv.modelStrategy = modelStrategy;
  if (verifyPolicy) conv.verifyPolicy = verifyPolicy;
  if (
    title &&
    !conv.customTitle &&
    (conv.title === "New Conversation" || conv.title === path.basename(conv.scopePath || ""))
  ) {
    conv.title = title.slice(0, 48);
  }
  store.conversations.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  saveCompatStore(store);
  return store;
}

export function renameConversation(
  convId: string,
  title: string
): { conversation: ConversationEntry; store: CompatWorkspaceData } {
  const nextTitle = String(title || "").trim().slice(0, 120);
  if (!nextTitle) throw new Error("대화 이름을 입력하세요.");
  const store = loadCompatStore();
  const conv = store.conversations.find((c) => c.id === convId);
  if (!conv) throw new Error("대화를 찾을 수 없습니다.");
  conv.title = nextTitle;
  conv.customTitle = true;
  conv.updatedAt = Date.now();
  saveCompatStore(store);
  return { conversation: conv, store };
}

export function updateConversationRefWorkspaces(
  convId: string,
  opts: { addPath?: string; removePath?: string; setPaths?: string[] }
): { conversation: ConversationEntry; store: CompatWorkspaceData } {
  const store = loadCompatStore();
  const conv = store.conversations.find((c) => c.id === convId);
  if (!conv) throw new Error("대화를 찾을 수 없습니다.");

  const current = new Set<string>(Array.isArray(conv.refWorkspaces) ? conv.refWorkspaces : []);

  const normalizeDir = (raw: string): string => {
    const resolved = fs.realpathSync(path.resolve(String(raw || "").trim()));
    if (!fs.statSync(resolved).isDirectory()) {
      throw new Error(`디렉터리가 아닙니다: ${raw}`);
    }
    if (isUnsafeRootOrHome(resolved)) {
      throw new Error(`루트/홈 디렉터리(${resolved})는 참고 워크스페이스로 추가할 수 없습니다.`);
    }
    return resolved;
  };

  if (Array.isArray(opts.setPaths)) {
    current.clear();
    for (const p of opts.setPaths) {
      if (p && p.trim()) current.add(normalizeDir(p));
    }
  }
  if (opts.addPath && opts.addPath.trim()) {
    current.add(normalizeDir(opts.addPath));
  }
  if (opts.removePath && opts.removePath.trim()) {
    const target = opts.removePath.trim();
    current.delete(target);
    try {
      current.delete(fs.realpathSync(path.resolve(target)));
    } catch {
      // ignore missing path on remove
    }
  }

  conv.refWorkspaces = Array.from(current).slice(0, 8);
  conv.updatedAt = Date.now();
  saveCompatStore(store);
  return { conversation: conv, store };
}

export function moveConversation(
  convId: string,
  { projectId = null, scopePath = null }: { projectId?: string | null; scopePath?: string | null } = {}
): { conversation: ConversationEntry; store: CompatWorkspaceData; cwdChanged: boolean } {
  const { scopePath: resolvedScope, cwd, isFile } = resolveScope(projectId, scopePath);
  const store = loadCompatStore();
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
  saveCompatStore(store);
  return { conversation: conv, store, cwdChanged: prevCwd !== cwd };
}

export function reorderScopeConversations(opts: {
  projectId?: string | null;
  scopePath?: string | null;
  orderedIds?: string[];
} = {}): CompatWorkspaceData {
  const orderedIds = opts.orderedIds || [];
  if (orderedIds.length === 0) return loadCompatStore();
  const store = loadCompatStore();
  const orderMap = new Map<string, number>();
  orderedIds.forEach((id, idx) => orderMap.set(String(id), idx));

  let nextTail = orderedIds.length;
  for (const c of store.conversations) {
    if (
      (c.projectId || null) === (opts.projectId || null) &&
      (c.scopePath || c.cwd) === opts.scopePath
    ) {
      if (orderMap.has(c.id)) {
        c.tabOrder = orderMap.get(c.id)!;
      } else {
        c.tabOrder = nextTail++;
      }
    }
  }
  saveCompatStore(store);
  return store;
}

export function deleteConversation(convId: string): CompatWorkspaceData {
  const store = loadCompatStore();
  store.conversations = store.conversations.filter((c) => c.id !== convId);
  saveCompatStore(store);
  const sessionFile = findSessionJsonlPath(convId);
  sessionPathCache.delete(convId);
  if (sessionFile && fs.existsSync(sessionFile)) {
    try {
      fs.unlinkSync(sessionFile);
    } catch {
      // ignore
    }
  }
  return store;
}

// --- Session JSONL Transcript Management ---

const sessionPathCache = new Map<string, string>();

function writeFreshSessionJsonl(convId: string, cwd: string): string {
  const p = path.join(getSessionsDir(), `${convId}.jsonl`);
  const hdr = {
    type: "session",
    id: convId,
    cwd,
    timestamp: new Date().toISOString(),
  };
  fs.writeFileSync(p, JSON.stringify(hdr) + "\n", "utf8");
  sessionPathCache.set(convId, p);
  return p;
}

export function findSessionJsonlPath(convId: string): string | null {
  const cached = sessionPathCache.get(convId);
  if (cached && fs.existsSync(cached)) return cached;

  const dir = getSessionsDir();
  if (!fs.existsSync(dir)) return null;
  const direct = path.join(dir, `${convId}.jsonl`);
  if (fs.existsSync(direct)) {
    sessionPathCache.set(convId, direct);
    return direct;
  }

  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
    if (!ent.name.includes(convId)) continue;
    const full = path.join(dir, ent.name);
    try {
      const content = fs.readFileSync(full, "utf8");
      const nl = content.indexOf("\n");
      const firstLine = nl === -1 ? content : content.slice(0, nl);
      const hdr = JSON.parse(firstLine) as { type?: string; id?: string };
      if (hdr && hdr.type === "session" && hdr.id === convId) {
        sessionPathCache.set(convId, full);
        return full;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

export function ensureSessionJsonl(convId: string, cwd: string): string {
  const existing = findSessionJsonlPath(convId);
  if (existing) return existing;
  return writeFreshSessionJsonl(convId, cwd);
}

function getActiveBranchEntries(rawLines: string[]): {
  header: { raw: string; obj: Record<string, unknown> } | null;
  chain: Array<{ raw: string; obj: Record<string, unknown> }>;
} {
  const parsed: Array<{ raw: string; obj: Record<string, unknown> }> = [];
  for (const line of rawLines) {
    if (!line.trim()) continue;
    try {
      parsed.push({ raw: line, obj: JSON.parse(line) as Record<string, unknown> });
    } catch {
      // ignore
    }
  }
  if (parsed.length === 0) return { header: null, chain: [] };
  const header = parsed[0];
  const entries = parsed.slice(1);
  if (entries.length === 0) return { header, chain: [] };

  const byId = new Map<string, { raw: string; obj: Record<string, unknown> }>();
  for (const e of entries) {
    if (typeof e.obj.id === "string") byId.set(e.obj.id, e);
  }
  const leaf = entries[entries.length - 1];
  if (typeof leaf.obj.id !== "string") {
    return { header, chain: entries };
  }
  const chain: Array<{ raw: string; obj: Record<string, unknown> }> = [];
  const seen = new Set<string>();
  let cur: { raw: string; obj: Record<string, unknown> } | undefined = leaf;
  while (cur && typeof cur.obj.id === "string" && !seen.has(cur.obj.id)) {
    seen.add(cur.obj.id);
    chain.push(cur);
    cur = typeof cur.obj.parentId === "string" ? byId.get(cur.obj.parentId) : undefined;
  }
  chain.reverse();
  return { header, chain };
}

export function readSessionMessages(convId: string): SessionMessage[] {
  const filePath = findSessionJsonlPath(convId);
  if (!filePath) return [];
  try {
    const rawLines = fs.readFileSync(filePath, "utf8").split("\n");
    const { chain } = getActiveBranchEntries(rawLines);
    const messages: SessionMessage[] = [];
    for (const e of chain) {
      if (e.obj.type === "message" && e.obj.message && typeof e.obj.message === "object") {
        messages.push(e.obj.message as SessionMessage);
      }
    }
    return messages;
  } catch {
    return [];
  }
}

export function appendSessionMessage(convId: string, cwd: string, message: SessionMessage): void {
  const filePath = ensureSessionJsonl(convId, cwd);
  const rawLines = fs.readFileSync(filePath, "utf8").split("\n");
  const { chain } = getActiveBranchEntries(rawLines);
  const lastLeaf = chain.length > 0 ? chain[chain.length - 1] : null;
  const parentId = lastLeaf && typeof lastLeaf.obj.id === "string" ? lastLeaf.obj.id : null;

  const entry = {
    type: "message",
    id: crypto.randomUUID(),
    parentId,
    timestamp: new Date().toISOString(),
    message: {
      ...message,
      timestamp: message.timestamp || Date.now(),
    },
  };
  fs.appendFileSync(filePath, JSON.stringify(entry) + "\n", "utf8");
}

export function countSessionUserTurns(convId: string): number {
  const messages = readSessionMessages(convId);
  return messages.filter((m) => m.role === "user").length;
}

export function truncateSessionBeforeUserTurn(
  convId: string,
  turnIndex: number
): { found: boolean; keptCount?: number; originalAttachments: unknown[] } {
  const filePath = findSessionJsonlPath(convId);
  if (!filePath) return { found: false, originalAttachments: [] };
  const rawLines = fs.readFileSync(filePath, "utf8").split("\n");
  const { header, chain } = getActiveBranchEntries(rawLines);
  if (!header) return { found: false, originalAttachments: [] };

  let userIdx = 0;
  let cutPos = -1;
  let originalAttachments: unknown[] = [];

  for (let i = 0; i < chain.length; i++) {
    const obj = chain[i].obj;
    const msg = obj.message as SessionMessage | undefined;
    if (obj.type === "message" && msg?.role === "user") {
      if (userIdx === turnIndex) {
        cutPos = i;
        const content = msg.content;
        const text =
          typeof content === "string"
            ? content
            : Array.isArray(content)
              ? content
                  .filter((b) => b.type === "text" && b.text)
                  .map((b) => b.text!)
                  .join("\n")
              : "";
        const m = text.match(/^<!-- pidev-attachments: (\[.*?\]) -->\n/);
        if (m) {
          try {
            originalAttachments = JSON.parse(m[1]) as unknown[];
          } catch {
            // ignore
          }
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

function updateSessionFileCwd(convId: string, newCwd: string): boolean {
  const p = findSessionJsonlPath(convId);
  if (!p) return false;
  try {
    const content = fs.readFileSync(p, "utf8");
    const nl = content.indexOf("\n");
    const firstLine = nl === -1 ? content : content.slice(0, nl);
    const rest = nl === -1 ? "" : content.slice(nl);
    const hdr = JSON.parse(firstLine) as { type?: string; id?: string; cwd?: string };
    if (hdr && hdr.type === "session" && hdr.id === convId) {
      hdr.cwd = newCwd;
      fs.writeFileSync(p, JSON.stringify(hdr) + rest, "utf8");
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function computeUsageSummary(): {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  requests: number;
  source: string;
} {
  const dir = getSessionsDir();
  const seen = new Set<string>();
  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let requests = 0;

  if (fs.existsSync(dir)) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
      const full = path.join(dir, ent.name);
      let text = "";
      try {
        text = fs.readFileSync(full, "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as {
            id?: string;
            timestamp?: string | number;
            usage?: Record<string, number>;
            message?: { usage?: Record<string, number>; timestamp?: number };
          };
          const usage = rec.message?.usage || rec.usage;
          if (!usage) continue;
          const inp = Number(usage.input || 0);
          const out = Number(usage.output || 0);
          const cacheR = Number(usage.cacheRead || 0);
          const total = Number(usage.totalTokens) || inp + out + cacheR;
          if (!total) continue;
          const tsRaw = rec.timestamp || rec.message?.timestamp || 0;
          const dedupKey = rec.id || `${full}:${tsRaw}:${total}`;
          if (seen.has(dedupKey)) continue;
          seen.add(dedupKey);

          totalTokens += total;
          inputTokens += inp;
          outputTokens += out;
          cacheReadTokens += cacheR;
          requests += 1;
        } catch {
          // ignore
        }
      }
    }
  }

  return {
    totalTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    requests,
    source: "web-1m-bridge-sessions",
  };
}

// --- File Viewer / Candidate Resolution Helpers ---

export function listProjectDirCompat(rootDir: string, relDir = "") {
  return listWorkspaceDir(rootDir, relDir);
}

export function resolveProjectFileCompat(rootDir: string, relPath: string) {
  const { fullPath, normalizedRel } = assertInsideWorkspace(rootDir, relPath);
  const stat = fs.statSync(fullPath);
  if (!stat.isFile()) throw new Error("파일이 아닙니다.");
  return {
    fullPath,
    relPath: normalizedRel,
    size: stat.size,
    ext: path.extname(fullPath).toLowerCase(),
  };
}

export function readProjectFileCompat(rootDir: string, relPath: string) {
  return readWorkspaceFile(rootDir, relPath);
}

export function writeProjectFileCompat(rootDir: string, relPath: string, content: string) {
  return writeWorkspaceFile(rootDir, relPath, content);
}

export function indexProjectFilesCompat(rootDir: string) {
  return indexWorkspaceFiles(rootDir, { maxDepth: 6, maxFiles: 3000 });
}

export function resolveCandidatePaths(
  { projectRoot = null, cwd = null }: { projectRoot?: string | null; cwd?: string | null } = {},
  candidates: string[] = []
): Record<string, { root: string; relPath: string; fullPath: string; name: string }> {
  const allowedRoots = getAllowedRoots();
  const searchBases: string[] = [];
  const pushBase = (p?: string | null) => {
    if (!p) return;
    try {
      if (fs.existsSync(p)) {
        const rp = fs.realpathSync(p);
        if (!searchBases.includes(rp)) searchBases.push(rp);
      }
    } catch {
      // ignore
    }
  };
  pushBase(projectRoot);
  pushBase(cwd);

  const isInsideAllowed = (fullPath: string): string | null => {
    for (const ar of allowedRoots) {
      if (fullPath === ar || fullPath.startsWith(ar + path.sep)) return ar;
    }
    for (const sb of searchBases) {
      if (fullPath === sb || fullPath.startsWith(sb + path.sep)) return sb;
    }
    return null;
  };

  const resolved: Record<string, { root: string; relPath: string; fullPath: string; name: string }> = {};
  for (const raw of candidates.slice(0, 120)) {
    const cand = String(raw || "").trim();
    if (!cand) continue;
    const clean = cand
      .replace(/^["'`]+|["'`.,;:!?)]+$/g, "")
      .replace(/#L\d+(?:-L?\d+)?$/i, "")
      .replace(/:\d+(?::\d+)?$/, "");
    if (!clean) continue;

    const tryFull = (target: string, baseRoot: string | null) => {
      try {
        if (!fs.existsSync(target)) return null;
        const realFull = fs.realpathSync(target);
        const st = fs.statSync(realFull);
        if (!st.isFile()) return null;
        const matchedRoot =
          baseRoot && (realFull === baseRoot || realFull.startsWith(baseRoot + path.sep))
            ? baseRoot
            : isInsideAllowed(realFull);
        if (!matchedRoot) return null;
        const rel = path.relative(matchedRoot, realFull).replace(/\\/g, "/");
        return {
          root: matchedRoot,
          relPath: rel,
          fullPath: realFull,
          name: path.basename(realFull),
        };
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

export { IGNORED_DIRS };
