interface HostConversationRef {
  id: string;
  projectId: string | null;
  scopePath: string | null;
  cwd: string;
  title: string;
  refWorkspaces?: string[];
}

interface HostStateRef {
  projects: Array<{ id: string; name: string; path: string }>;
  conversations: HostConversationRef[];
  activeConversationId: string | null;
  activeProjectId: string | null;
  activeScopePath: string | null;
  activeCwd: string | null;
  isStreaming: boolean;
}

interface PidevHostApi {
  getState: () => HostStateRef;
  es: EventSource;
  appendMsg: (
    cls: string,
    content: string,
    isMarkdown?: boolean,
    attachments?: unknown[],
    opts?: { forceScroll?: boolean }
  ) => HTMLElement;
  renderMarkdown: (md: string) => string;
  openFileViewer: (opts: {
    root: string;
    relPath: string;
    fullPath?: string;
    name?: string;
    line?: number | null;
  }) => Promise<void>;
  scrollChatToBottom: (force?: boolean) => void;
  sendGeminiMessage: (text: string) => void;
  loadWorkspace?: () => Promise<void>;
  selectScope?: (projectId: string | null, scopePath: string | null) => Promise<void>;
  openConversation?: (convId: string) => Promise<void>;
  closeActiveConversation?: () => void;
  triggerGoogleLogin?: (forceNew?: boolean) => Promise<void>;
  isGoogleLoggedIn?: () => boolean;
  notifyCompletion?: (payload: {
    conversationId?: string;
    hostId?: string;
    title?: string;
    body?: string;
    speaker?: string;
  }) => void;
}

interface DesktopBridgeGlobal {
  pickFolder?: () => Promise<string | null>;
}

interface RemoteHostItem {
  id: string;
  label: string;
  address: string;
  transport: "lan" | "tailscale" | "ssh";
  remotePort?: number;
  enabled: boolean;
  hasToken: boolean;
  online?: boolean;
  latencyMs?: number;
  lastMachineId?: string;
  error?: string;
}

interface BridgeTargetItem {
  sessionId: string;
  hostId: string;
  hostLabel: string;
  conversationId: string;
  title: string;
  projectName: string | null;
  projectPath?: string | null;
  scopePath?: string | null;
  cwd: string;
  latencyMs: number;
}

interface BridgeMetaPayload {
  bridgeId: string;
  direction?: "outgoing" | "incoming";
  targetSessionId: string;
  targetTitle: string;
  roundsExecuted: number;
  finalStatus: string;
  finalSummary: string;
  durationMs: number;
  rounds: Array<{
    round: number;
    questionFromA: string;
    answerFromB: string;
    statusFromB: string;
    followUpFromB?: string;
  }>;
}

interface UsageBucketView {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  requests: number;
  audits: number;
}

interface SyncStatusPayload {
  ok: boolean;
  dirty: boolean;
  lastSyncedAt: number | null;
  lastError: string | null;
  config: {
    provider: "none" | "gist" | "folder";
    machineId: string;
    machineLabel: string;
    shareBlueprints: boolean;
    gistId: string;
    hasGistToken: boolean;
    ghCliTokenAvailable: boolean;
    folderPath: string;
  };
  aggregated: {
    today: UsageBucketView;
    sevenDays: UsageBucketView;
    totals: UsageBucketView;
  };
  machines: Array<{
    machineId: string;
    machineLabel: string;
    platform: string;
    isLocal: boolean;
    today: UsageBucketView;
    sevenDays: UsageBucketView;
    totals: UsageBucketView;
  }>;
  localBlueprint: {
    workspaceRoot: string;
    goalPreview: string | null;
    latestAudit: {
      verdict: string;
      planCompliance: string;
      counts: { CRITICAL: number; WARN: number; NIT: number };
    } | null;
  } | null;
  peerBlueprintForActiveRepo: {
    repoSlug: string;
    machineLabel: string;
    branch: string | null;
    headCommit: string | null;
    updatedAt: number;
  } | null;
  remoteHosts: RemoteHostItem[];
}

interface PickerWorkspaceCache {
  projects: Array<{ id: string; name: string; path: string }>;
  conversations: HostConversationRef[];
  loading: boolean;
  error: string | null;
}

interface SplitPaneInstance {
  id: string;
  resizerEl: HTMLElement;
  paneEl: HTMLElement;
  mode: "picker" | "chat";
  hostId: string;
  hostLabel: string;
  convId: string | null;
  pickerHostId: string;
  pickerSearch: string;
  collapsedFolders: Set<string>;
}

const _urlParams = new URLSearchParams(window.location.search);
const IS_EMBED_MODE = _urlParams.get("embed") === "1";
const EMBED_HOST_ID = _urlParams.get("host") || "local";
const EMBED_HOST_LABEL = _urlParams.get("hostLabel") || "Local";
const EMBED_PANE_ID = _urlParams.get("paneId") || "";

const BRIDGE_COMMENT_RE = /^<!--pidev:bridge=([A-Za-z0-9+/=]+)-->\s*\n?/;

const LOCAL_ONLY_API_PREFIXES = [
  "/api/hosts",
  "/api/sync/",
  "/api/remote/",
  "/api/daemon/",
];

const W = {
  host: null as PidevHostApi | null,
  origFetch: window.fetch.bind(window),
  activeHostId: "local" as string,
  activeHostLabel: "Local" as string,
  remoteHosts: [] as RemoteHostItem[],

  // Multi-pane right-split manager (+ button bisects the clicked pane)
  splitPanes: [] as SplitPaneInstance[],
  splitPaneSeq: 0,
  mainRemote: null as {
    hostId: string;
    hostLabel: string;
    convId?: string | null;
    projectId?: string | null;
    scopePath?: string | null;
    viewerFullPath?: string | null;
  } | null,
  remoteEmbedReady: new Set<string>(),
  remoteExpandedDirs: new Set<string>(),
  remoteDirCache: new Map<
    string,
    Array<{ name: string; relPath: string; fullPath: string; isDir: boolean }>
  >(),
  remoteEditingConvKey: null as string | null,
  pickerWorkspaces: new Map<string, PickerWorkspaceCache>(),
  pickerSyncTimer: null as number | null,

  // Session Bridge & @-Mention Tree Picker state
  bridgeTargets: [] as BridgeTargetItem[],
  pingPongOn: false,
  bridgeMaxRounds: 4,
  bridgeBusy: false,
  mentionOpen: false,
  mentionQuery: "" as string,
  mentionStartIdx: -1,
  mentionFocusIdx: 0,
  mentionMap: new Map<string, BridgeTargetItem>(),
  mentionLastFetchAt: 0,
  mentionCollapsedFolders: new Set<string>(),
  sbRemoteCollapsed: new Set<string>(),
  sbRemoteSyncTimer: null as number | null,
  draggingRemotePcId: null as string | null,

  // Quota & Sync Popover state
  syncStatus: null as SyncStatusPayload | null,
  quotaPopOpen: false,
};

function elById(id: string): HTMLElement | null {
  return document.getElementById(id);
}

function escHtml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtTok(n: number): string {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(num);
}

function showNotice(msg: string, isErr = false): void {
  let box = elById("wsToastNotice");
  if (!box) {
    box = document.createElement("div");
    box.id = "wsToastNotice";
    box.className = "ws-toast";
    document.body.appendChild(box);
  }
  box.textContent = msg;
  box.classList.toggle("err", isErr);
  box.classList.add("show");
  window.setTimeout(() => box?.classList.remove("show"), 3000);
}

async function localJson<T = Record<string, unknown>>(
  url: string,
  opts: { method?: string; body?: unknown } = {}
): Promise<T> {
  const init: RequestInit = {
    method: opts.method || (opts.body !== undefined ? "POST" : "GET"),
    headers: opts.body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  };
  const res = await W.origFetch(url, init);
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function routedJson<T = Record<string, unknown>>(
  url: string,
  opts: { method?: string; body?: unknown } = {}
): Promise<T> {
  const init: RequestInit = {
    method: opts.method || (opts.body !== undefined ? "POST" : "GET"),
    headers: opts.body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  };
  const res = await window.fetch(url, init);
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ---------------------------------------------------------------------------
// 1. Multi-Host Transparent Routing (`LAN · Tailscale · SSH`)
// ---------------------------------------------------------------------------

function shouldBypassRemoteRewrite(pathname: string): boolean {
  return LOCAL_ONLY_API_PREFIXES.some((p) => pathname.startsWith(p));
}

function installMultiHostFetchInterceptor(): void {
  const orig = W.origFetch;
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (W.activeHostId !== "local") {
      if (typeof input === "string" && input.startsWith("/api/") && !shouldBypassRemoteRewrite(input)) {
        return orig(`/api/remote/${encodeURIComponent(W.activeHostId)}${input}`, init);
      }
    }
    return orig(input, init);
  }) as typeof window.fetch;
}

// ---------------------------------------------------------------------------
// 2. Reference Workspaces (`📎 참고 워크스페이스`)
// ---------------------------------------------------------------------------

function getActiveConversationObj(): HostConversationRef | null {
  const st = W.host?.getState();
  if (!st?.activeConversationId) return null;
  return st.conversations.find((c) => c.id === st.activeConversationId) || null;
}

const SVG_REF_FOLDER_PLUS = `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M1.8 4.2A1.4 1.4 0 0 1 3.2 2.8h3.1l1.4 1.5h5.1a1.4 1.4 0 0 1 1.4 1.4v6.1a1.4 1.4 0 0 1-1.4 1.4H3.2a1.4 1.4 0 0 1-1.4-1.4V4.2Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/><path d="M8 6.8v4M6 8.8h4" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>`;

const SVG_SPLIT_PANE = `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="1.8" y="2.6" width="12.4" height="10.8" rx="1.6" stroke="currentColor" stroke-width="1.35"/><path d="M8 2.6v10.8" stroke="currentColor" stroke-width="1.35"/></svg>`;

function updateRefWorkspacesButton(): void {
  const btn = elById("btnRefWorkspaces");
  if (!btn) return;
  const conv = getActiveConversationObj();
  const count = Array.isArray(conv?.refWorkspaces) ? conv!.refWorkspaces.length : 0;
  btn.innerHTML =
    count > 0
      ? `${SVG_REF_FOLDER_PLUS}<span class="ws-icon-cnt">${count}</span>`
      : SVG_REF_FOLDER_PLUS;
  btn.title =
    count > 0
      ? `관련 워크스페이스 참고 (${count}개 연결됨)`
      : "관련 워크스페이스·폴더 참고 추가";
  btn.classList.toggle("active", count > 0);
}

async function openRefWorkspacesModal(): Promise<void> {
  const st = W.host?.getState();
  const conv = getActiveConversationObj();
  if (!st || !conv) {
    showNotice("참고 워크스페이스를 연결할 대화를 먼저 선택하세요.", true);
    return;
  }

  let modal = elById("wsRefWsModal");
  if (!modal) {
    modal = document.createElement("div");
    modal.id = "wsRefWsModal";
    modal.className = "modal-backdrop";
    document.body.appendChild(modal);
  }

  const attached = Array.isArray(conv.refWorkspaces) ? conv.refWorkspaces : [];
  const attachedSet = new Set(attached);
  const currentProj = st.projects.find((p) => p.id === conv.projectId) || null;

  const attachedHtml =
    attached.length === 0
      ? `<div style="padding:10px; font-size:12px; color:var(--muted); border:1px dashed var(--border); border-radius:8px;">아직 연결된 참고 워크스페이스가 없습니다. 아래에서 관련 프로젝트나 폴더를 추가하세요.</div>`
      : attached
          .map(
            (p) => `
            <div class="ws-list-card">
              <div style="min-width:0;">
                <strong>${escHtml(p.split(/[\\/]/).pop() || p)}</strong>
                <div style="font-size:11px; color:var(--muted); font-family:var(--mono); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escHtml(p)}</div>
              </div>
              <button type="button" class="ws-mini-btn danger" data-ref-remove="${escHtml(p)}">제거</button>
            </div>`
          )
          .join("");

  const otherProjects = st.projects.filter(
    (p) => p.path !== currentProj?.path && !attachedSet.has(p.path)
  );
  const quickProjHtml =
    otherProjects.length === 0
      ? ""
      : `
      <div style="margin-top:12px;">
        <div style="font-size:11px; font-weight:700; color:var(--muted); margin-bottom:6px;">등록된 다른 프로젝트에서 바로 추가</div>
        <div style="display:flex; flex-direction:column; gap:5px; max-height:150px; overflow-y:auto;">
          ${otherProjects
            .map(
              (p) => `
              <div class="ws-list-card">
                <div style="min-width:0;">
                  <strong>${escHtml(p.name)}</strong>
                  <div style="font-size:11px; color:var(--muted); font-family:var(--mono); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escHtml(p.path)}</div>
                </div>
                <button type="button" class="ws-mini-btn primary" data-ref-add="${escHtml(p.path)}">+ 참고 추가</button>
              </div>`
            )
            .join("")}
        </div>
      </div>`;

  modal.innerHTML = `
    <div class="modal" style="max-width:560px;">
      <div class="modal-hdr">
        <h3>관련 워크스페이스 참고 추가</h3>
        <button type="button" class="icon-btn" id="btnCloseRefModal">×</button>
      </div>
      <div style="font-size:12px; color:var(--muted); margin-bottom:10px;">
        현재 대화에서 AI가 <strong>읽기 참고용</strong>으로 함께 볼 관련 폴더·저장소를 추가합니다. Eco 모드에서는 경량 AST 시그니처로, Agent 모드에서는 <code>--add-dir</code>로 자동 참조합니다.
      </div>
      <div style="display:flex; flex-direction:column; gap:6px; max-height:180px; overflow-y:auto;">
        ${attachedHtml}
      </div>
      ${quickProjHtml}
      <div style="display:flex; justify-content:space-between; align-items:center; margin-top:14px; padding-top:10px; border-top:1px solid var(--border); gap:8px;">
        <button type="button" class="cli-btn primary" id="btnPickRefFolder">+ 폴더 직접 선택</button>
        <button type="button" class="cli-btn" id="btnDoneRefModal">닫기</button>
      </div>
    </div>
  `;
  modal.classList.add("open");

  const close = () => modal?.classList.remove("open");
  modal.querySelector("#btnCloseRefModal")?.addEventListener("click", close);
  modal.querySelector("#btnDoneRefModal")?.addEventListener("click", close);
  modal.onclick = (ev) => {
    if (ev.target === modal) close();
  };

  const mutateRef = async (body: { addPath?: string; removePath?: string }) => {
    try {
      const res = await routedJson<{ conversations?: HostConversationRef[] }>(
        `/api/conversations/${encodeURIComponent(conv.id)}/refs`,
        { method: "POST", body }
      );
      if (Array.isArray(res.conversations) && W.host) {
        W.host.getState().conversations = res.conversations;
      }
      updateRefWorkspacesButton();
      await openRefWorkspacesModal();
    } catch (err) {
      showNotice((err as Error).message, true);
    }
  };

  modal.querySelectorAll<HTMLButtonElement>("[data-ref-add]").forEach((b) => {
    b.addEventListener("click", () => {
      const p = b.dataset.refAdd || "";
      if (p) void mutateRef({ addPath: p });
    });
  });

  modal.querySelectorAll<HTMLButtonElement>("[data-ref-remove]").forEach((b) => {
    b.addEventListener("click", () => {
      const p = b.dataset.refRemove || "";
      if (p) void mutateRef({ removePath: p });
    });
  });

  modal.querySelector("#btnPickRefFolder")?.addEventListener("click", async () => {
    const desktop = (window as unknown as { pidevDesktop?: DesktopBridgeGlobal }).pidevDesktop;
    let picked: string | null = null;
    if (W.activeHostId === "local" && desktop?.pickFolder) {
      picked = await desktop.pickFolder();
    } else {
      picked = window.prompt("참고할 워크스페이스 폴더의 절대 경로를 입력하세요:");
    }
    if (picked && picked.trim()) {
      await mutateRef({ addPath: picked.trim() });
    }
  });
}

// ---------------------------------------------------------------------------
// 3. Top-Right Button & Side-by-Side Split Chat Tab (`⊞ 분할 대화`)
// ---------------------------------------------------------------------------

const SVG_PLUS = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/></svg>`;
const SVG_CLOSE_X = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;
const SVG_FOLDER = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M1.8 4.2A1.4 1.4 0 0 1 3.2 2.8h3.1l1.4 1.5h5.1a1.4 1.4 0 0 1 1.4 1.4v6.1a1.4 1.4 0 0 1-1.4 1.4H3.2a1.4 1.4 0 0 1-1.4-1.4V4.2Z" fill="rgba(245,158,11,0.18)" stroke="#d97706" stroke-width="1.35" stroke-linejoin="round"/></svg>`;
const SVG_STANDALONE = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2.2" y="2.2" width="11.6" height="11.6" rx="3" fill="rgba(100,116,139,0.12)" stroke="#64748b" stroke-width="1.3"/><path d="M5.5 6.2h5M5.5 9.6h3.2" stroke="#64748b" stroke-width="1.3" stroke-linecap="round"/></svg>`;
const SVG_CHAT = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.4 3.6A1.6 1.6 0 0 1 4 2h8a1.6 1.6 0 0 1 1.6 1.6v5.8A1.6 1.6 0 0 1 12 11H6.6L3.6 13.6V11H4a1.6 1.6 0 0 1-1.6-1.6V3.6Z" fill="rgba(99,102,241,0.12)" stroke="#6366f1" stroke-width="1.3" stroke-linejoin="round"/><path d="M5.3 5.5h5.4M5.3 7.9h3.4" stroke="#6366f1" stroke-width="1.2" stroke-linecap="round"/></svg>`;
const SVG_CHEV_DOWN = `<svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const SVG_CHEV_RIGHT = `<svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M4.5 3L7.5 6L4.5 9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const SVG_REFRESH = `<svg class="ws-spin-ico" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13.2 8a5.2 5.2 0 1 1-1.45-3.6L13.5 6.1M13.5 2.7v3.4h-3.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function triggerRefreshSpin(btn: HTMLElement | null): void {
  if (!btn) return;
  const target = (btn.querySelector(".ws-spin-ico") as HTMLElement | null) || btn;
  target.classList.remove("ws-spin-once");
  void target.getBoundingClientRect();
  target.classList.add("ws-spin-once");
}

interface RemoteEmbedAction {
  cmd: "open-conv" | "select-scope" | "new-conv-modal" | "open-file" | "show-home";
  convId?: string;
  projectId?: string | null;
  scopePath?: string | null;
  projectRoot?: string;
  relPath?: string;
  fullPath?: string;
}

function dispatchRemoteMainAction(
  hostId: string,
  hostLabel: string,
  action: RemoteEmbedAction
): void {
  const mainEl = document.querySelector<HTMLElement>(".main");
  if (!mainEl) return;
  if (getComputedStyle(mainEl).position === "static") {
    mainEl.style.position = "relative";
  }

  const prevState = W.mainRemote?.hostId === hostId ? W.mainRemote : null;
  W.mainRemote = {
    hostId,
    hostLabel,
    convId:
      action.cmd === "open-conv"
        ? action.convId || null
        : action.cmd === "select-scope" || action.cmd === "show-home"
          ? null
          : prevState?.convId || null,
    projectId:
      action.cmd === "select-scope" || action.cmd === "new-conv-modal"
        ? action.projectId || null
        : action.cmd === "show-home" || action.cmd === "open-conv"
          ? null
          : prevState?.projectId || null,
    scopePath:
      action.cmd === "select-scope" || action.cmd === "new-conv-modal"
        ? action.scopePath || null
        : action.cmd === "show-home" || action.cmd === "open-conv"
          ? null
          : prevState?.scopePath || null,
    viewerFullPath:
      action.cmd === "open-file" ? action.fullPath || null : prevState?.viewerFullPath || null,
  };

  let wrap = elById("wsMainRemoteWrap");
  if (!wrap) {
    wrap = document.createElement("div");
    wrap.id = "wsMainRemoteWrap";
    wrap.className = "ws-main-remote-wrap";
    mainEl.appendChild(wrap);
  }
  wrap.classList.remove("hidden");

  // Reuse warm live iframe per hostId to avoid 2-second cold iframe reloads!
  let targetFrame: HTMLIFrameElement | null = null;
  wrap.querySelectorAll<HTMLIFrameElement>("iframe[data-remote-host]").forEach((f) => {
    if (f.dataset.remoteHost === hostId) {
      targetFrame = f;
      f.style.display = "block";
    } else {
      f.style.display = "none";
    }
  });

  if (targetFrame && W.remoteEmbedReady.has(hostId) && (targetFrame as HTMLIFrameElement).contentWindow) {
    (targetFrame as HTMLIFrameElement).contentWindow!.postMessage(
      { type: "pidev:embed-cmd", ...action },
      window.location.origin
    );
    renderSidebarRemotePcs();
    return;
  }

  if (targetFrame) {
    (targetFrame as HTMLIFrameElement).remove();
    W.remoteEmbedReady.delete(hostId);
  }

  const params = new URLSearchParams({
    embed: "1",
    paneId: "__main_remote__",
    host: hostId,
    hostLabel,
  });
  if (action.cmd === "open-conv" && action.convId) {
    params.set("conv", action.convId);
  } else if (action.cmd === "select-scope" && action.projectId && action.scopePath) {
    params.set("projectId", action.projectId);
    params.set("scopePath", action.scopePath);
  } else if (action.cmd === "new-conv-modal") {
    params.set("action", "new-conv");
    if (action.projectId) params.set("projectId", action.projectId);
    if (action.scopePath) params.set("scopePath", action.scopePath);
  } else if (
    action.cmd === "open-file" &&
    action.projectRoot &&
    action.relPath &&
    action.fullPath
  ) {
    params.set("action", "open-file");
    params.set("fileRoot", action.projectRoot);
    params.set("fileRel", action.relPath);
    params.set("fileFull", action.fullPath);
  }

  const iframe = document.createElement("iframe");
  iframe.className = "ws-split-iframe";
  iframe.dataset.remoteHost = hostId;
  iframe.title = `Remote Chat · ${hostLabel}`;
  iframe.src = `/?${params.toString()}`;
  iframe.addEventListener("load", () => {
    W.remoteEmbedReady.add(hostId);
  });
  wrap.appendChild(iframe);
  renderSidebarRemotePcs();
}

function openRemoteConvInMainPane(hostId: string, hostLabel: string, convId: string): void {
  dispatchRemoteMainAction(hostId, hostLabel, { cmd: "open-conv", convId });
}

function openRemoteHomeInMainPane(
  hostId: string,
  hostLabel: string,
  scope?: { projectId: string; scopePath: string }
): void {
  if (scope) {
    dispatchRemoteMainAction(hostId, hostLabel, {
      cmd: "select-scope",
      projectId: scope.projectId,
      scopePath: scope.scopePath,
    });
  } else {
    dispatchRemoteMainAction(hostId, hostLabel, { cmd: "show-home" });
  }
}

function closeMainRemotePane(resetEmbedHome = false): void {
  if (!W.mainRemote) return;
  const prevHostId = W.mainRemote.hostId;
  W.mainRemote = null;
  const wrap = elById("wsMainRemoteWrap");
  if (wrap) {
    if (resetEmbedHome) {
      const f = wrap.querySelector<HTMLIFrameElement>(
        `iframe[data-remote-host="${CSS.escape(prevHostId)}"]`
      );
      f?.contentWindow?.postMessage(
        { type: "pidev:embed-cmd", cmd: "show-home" },
        window.location.origin
      );
    }
    wrap.classList.add("hidden");
  }
  renderSidebarRemotePcs();
}

function injectHeaderAndSplitChatPane(): void {
  // Clicking any local item in the top sidebar immediately closes the main-pane remote view
  if (!IS_EMBED_MODE) {
    for (const id of ["projectsTree", "standaloneList", "btnNewStandalone", "btnAddProject"]) {
      elById(id)?.addEventListener("click", () => closeMainRemotePane(false), true);
    }
  }

  // 2. Clean Header: [Folder+] [+] ([⇄] [×] in split pane) [Analyze (rightmost)]
  const centerHdr = document.querySelector(".center-hdr");
  if (centerHdr && !elById("btnRefWorkspaces")) {
    if (IS_EMBED_MODE && W.activeHostId !== "local") {
      const hdrLeft = centerHdr.querySelector(".hdr-left");
      if (hdrLeft && !elById("wsEmbedHostTag")) {
        const tag = document.createElement("span");
        tag.id = "wsEmbedHostTag";
        tag.className = "ws-embed-host-tag";
        tag.textContent = W.activeHostLabel;
        hdrLeft.insertBefore(tag, hdrLeft.firstChild);
      }
    }

    const iconGroup = document.createElement("div");
    iconGroup.className = "ws-hdr-icon-group";

    const refBtn = document.createElement("button");
    refBtn.type = "button";
    refBtn.id = "btnRefWorkspaces";
    refBtn.className = "ws-hdr-btn ws-hdr-icon-btn";
    refBtn.innerHTML = SVG_REF_FOLDER_PLUS;
    refBtn.title = "Reference workspaces";
    refBtn.setAttribute("aria-label", "Reference workspaces");
    refBtn.addEventListener("click", () => void openRefWorkspacesModal());
    iconGroup.appendChild(refBtn);

    const addPaneBtn = document.createElement("button");
    addPaneBtn.type = "button";
    addPaneBtn.id = "btnAddSplitPane";
    addPaneBtn.className = "ws-hdr-btn ws-hdr-icon-btn ws-split-btn";
    addPaneBtn.innerHTML = SVG_PLUS;
    addPaneBtn.title = "Split right with new chat";
    addPaneBtn.setAttribute("aria-label", "Split right with new chat");
    addPaneBtn.addEventListener("click", () => {
      if (IS_EMBED_MODE) {
        window.parent.postMessage({ type: "pidev:split-add", afterPaneId: EMBED_PANE_ID }, "*");
      } else {
        void addSplitPaneRightOf(null);
      }
    });
    iconGroup.appendChild(addPaneBtn);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.id = IS_EMBED_MODE ? "btnEmbedCloseSplit" : "btnCloseActiveChat";
    closeBtn.className = "ws-hdr-btn ws-hdr-icon-btn";
    closeBtn.innerHTML = SVG_CLOSE_X;
    closeBtn.title = IS_EMBED_MODE ? "Close pane" : "Close conversation";
    closeBtn.setAttribute("aria-label", IS_EMBED_MODE ? "Close pane" : "Close conversation");
    closeBtn.addEventListener("click", () => {
      if (IS_EMBED_MODE) {
        window.parent.postMessage({ type: "pidev:split-close", paneId: EMBED_PANE_ID }, "*");
      } else {
        void closeMainChatOrPromoteNextPane();
      }
    });
    iconGroup.appendChild(closeBtn);

    const audBtns = elById("audHdrBtns");
    if (audBtns) {
      audBtns.style.marginLeft = "0";
      centerHdr.insertBefore(iconGroup, audBtns);
    } else {
      centerHdr.appendChild(iconGroup);
    }
  }

  if (IS_EMBED_MODE) return;

  // 2.5 Sidebar Remote PCs Tree Section below `#standaloneList` (separated by divider)
  const standaloneList = elById("standaloneList");
  if (standaloneList && !elById("wsRemotePcsSec")) {
    const sec = document.createElement("div");
    sec.id = "wsRemotePcsSec";
    sec.className = "ws-sb-remote-sec";
    sec.innerHTML = `
      <div class="sb-section-hdr ws-sb-remote-hdr">
        <span>REMOTE PCS</span>
        <button type="button" class="mini-btn" id="btnRefreshRemotePcs" title="Sync remote PCs">${SVG_REFRESH}</button>
      </div>
      <div id="wsRemotePcsTree" class="ws-sb-remote-tree"></div>
    `;
    standaloneList.after(sec);
    elById("btnRefreshRemotePcs")?.addEventListener("click", (ev) => {
      triggerRefreshSpin(ev.currentTarget as HTMLElement);
      void refreshSidebarRemotePcs(false);
    });
  }

  // Receive Add / Switch / Close commands from any embedded split iframe
  window.addEventListener("message", (ev) => {
    if (ev.origin !== window.location.origin) return;
    const msg = ev.data as {
      type?: string;
      paneId?: string;
      afterPaneId?: string;
      hostId?: string;
      activeConversationId?: string | null;
      activeProjectId?: string | null;
      activeScopePath?: string | null;
      viewerFullPath?: string | null;
      conversationId?: string;
      title?: string;
      body?: string;
    } | null;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "pidev:split-add") {
      const after = msg.afterPaneId === "__main_remote__" ? null : msg.afterPaneId || null;
      void addSplitPaneRightOf(after);
    } else if (msg.type === "pidev:split-close" && msg.paneId) {
      if (msg.paneId === "__main_remote__") {
        void closeMainChatOrPromoteNextPane();
      } else {
        closeSplitPaneById(msg.paneId);
      }
    } else if (msg.type === "pidev:remote-workspace-changed") {
      void refreshSidebarRemotePcs(true);
    } else if (msg.type === "pidev:embed-ready" && msg.paneId === "__main_remote__") {
      if (W.mainRemote?.hostId) {
        W.remoteEmbedReady.add(W.mainRemote.hostId);
      }
    } else if (msg.type === "pidev:remote-active-state" && msg.hostId) {
      if (W.mainRemote && W.mainRemote.hostId === msg.hostId) {
        const changed =
          (W.mainRemote.convId || null) !== (msg.activeConversationId || null) ||
          (W.mainRemote.projectId || null) !== (msg.activeProjectId || null) ||
          (W.mainRemote.scopePath || null) !== (msg.activeScopePath || null) ||
          (W.mainRemote.viewerFullPath || null) !== (msg.viewerFullPath || null);
        if (changed) {
          W.mainRemote.convId = msg.activeConversationId || null;
          W.mainRemote.projectId = msg.activeProjectId || null;
          W.mainRemote.scopePath = msg.activeScopePath || null;
          W.mainRemote.viewerFullPath = msg.viewerFullPath || null;
          renderSidebarRemotePcs();
        }
      }
    } else if (msg.type === "pidev:notify-completion") {
      W.host?.notifyCompletion?.({
        conversationId: msg.conversationId,
        hostId: msg.hostId,
        title: msg.title,
        body: msg.body,
      });
    }
  });
}

const REMOTE_AUTO_SYNC_INTERVAL_MS = 60_000;

function stopSplitPickerLiveSync(): void {
  if (W.pickerSyncTimer !== null) {
    window.clearInterval(W.pickerSyncTimer);
    W.pickerSyncTimer = null;
  }
}

function ensureSplitPickerLiveSync(): void {
  if (!W.splitPanes.some((p) => p.mode === "picker")) {
    stopSplitPickerLiveSync();
    return;
  }
  if (W.pickerSyncTimer !== null) return;
  W.pickerSyncTimer = window.setInterval(() => {
    if (!W.splitPanes.some((p) => p.mode === "picker")) {
      stopSplitPickerLiveSync();
      return;
    }
    void refreshAllOpenPickers(true);
  }, REMOTE_AUTO_SYNC_INTERVAL_MS);
}

function setAllIframesPointerEvents(disabled: boolean): void {
  document.body.classList.toggle("resizing", disabled);
  document.querySelectorAll<HTMLElement>("iframe, embed, object").forEach((f) => {
    f.style.pointerEvents = disabled ? "none" : "";
  });
}

function bindSplitResizer(resizerEl: HTMLElement, rightPaneEl: HTMLElement): void {
  let dragging = false;
  let startX = 0;
  let leftEl: HTMLElement | null = null;
  let startLeftW = 0;
  let startRightW = 0;

  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    leftEl = null;
    resizerEl.classList.remove("active");
    document.body.style.cursor = "";
    setAllIframesPointerEvents(false);
  };

  resizerEl.addEventListener("mousedown", (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    leftEl = resizerEl.previousElementSibling as HTMLElement | null;
    if (!leftEl) return;
    dragging = true;
    startX = ev.clientX;
    startLeftW = leftEl.getBoundingClientRect().width;
    startRightW = rightPaneEl.getBoundingClientRect().width;
    resizerEl.classList.add("active");
    document.body.style.cursor = "col-resize";
    setAllIframesPointerEvents(true);
  });

  window.addEventListener(
    "mousemove",
    (ev) => {
      if (!dragging || !leftEl) return;
      if ((ev.buttons & 1) === 0) {
        endDrag();
        return;
      }
      const dx = ev.clientX - startX;
      const total = startLeftW + startRightW;
      const minW = 280;
      const nextLeft = Math.min(Math.max(minW, startLeftW + dx), Math.max(minW, total - minW));
      const nextRight = Math.max(minW, total - nextLeft);
      leftEl.style.flex = `0 0 ${Math.round(nextLeft)}px`;
      rightPaneEl.style.flex = `0 0 ${Math.round(nextRight)}px`;
    },
    true
  );

  window.addEventListener("mouseup", endDrag, true);
  window.addEventListener("pointerup", endDrag, true);
  window.addEventListener("pointercancel", endDrag, true);
  window.addEventListener("blur", endDrag);
}

async function addSplitPaneRightOf(afterPaneId: string | null): Promise<void> {
  const centerPane = elById("centerPane");
  if (!centerPane) return;

  const anchorPane = afterPaneId
    ? W.splitPanes.find((p) => p.id === afterPaneId) || null
    : null;
  const anchorEl = anchorPane ? anchorPane.paneEl : centerPane;

  const paneId = `sp-${++W.splitPaneSeq}`;
  const resizerEl = document.createElement("div");
  resizerEl.className = "resizer ws-split-resizer";
  resizerEl.title = "Resize pane";

  const paneEl = document.createElement("section");
  paneEl.className = "ws-split-chat";
  paneEl.dataset.paneId = paneId;
  paneEl.innerHTML = `
    <div class="ws-sp-view" data-sp-view="1"></div>
    <div class="ws-sp-frame-wrap hidden" data-sp-frame="1"></div>
  `;

  // Bisect the clicked pane equally (1:1): if anchor had custom fixed width, split it in half; otherwise equal flex
  const anchorInlineFlex = anchorEl.style.flex;
  if (anchorInlineFlex && anchorInlineFlex.startsWith("0 0")) {
    const curW = anchorEl.getBoundingClientRect().width;
    const half = Math.max(280, Math.floor((curW - 5) / 2));
    anchorEl.style.flex = `0 0 ${half}px`;
    paneEl.style.flex = `0 0 ${half}px`;
  } else {
    anchorEl.style.flex = "1 1 0";
    paneEl.style.flex = "1 1 0";
  }

  // Insert immediately to the right of the pane whose + button was clicked
  anchorEl.after(resizerEl, paneEl);
  bindSplitResizer(resizerEl, paneEl);

  const instance: SplitPaneInstance = {
    id: paneId,
    resizerEl,
    paneEl,
    mode: "picker",
    hostId: "local",
    hostLabel: "Local",
    convId: null,
    pickerHostId: "local",
    pickerSearch: "",
    collapsedFolders: new Set<string>(),
  };

  if (anchorPane) {
    const idx = W.splitPanes.indexOf(anchorPane);
    W.splitPanes.splice(idx + 1, 0, instance);
  } else {
    W.splitPanes.unshift(instance);
  }

  await openSplitPickerForPane(instance);
}

function closeSplitPaneById(paneId: string): void {
  const idx = W.splitPanes.findIndex((p) => p.id === paneId);
  if (idx < 0) return;
  const [removed] = W.splitPanes.splice(idx, 1);
  removed.resizerEl.remove();
  removed.paneEl.remove();

  // If no split panes remain, restore `#centerPane` flex cleanly
  const centerPane = elById("centerPane");
  if (W.splitPanes.length === 0 && centerPane) {
    centerPane.style.flex = "";
  } else if (centerPane && !centerPane.style.flex) {
    centerPane.style.flex = "1 1 0";
  }
  ensureSplitPickerLiveSync();
}

async function closeMainChatOrPromoteNextPane(): Promise<void> {
  if (W.splitPanes.length > 0) {
    const first = W.splitPanes[0];
    const targetHostId = first.hostId;
    const targetHostLabel = first.hostLabel;
    const targetConvId = first.mode === "chat" ? first.convId : null;

    closeSplitPaneById(first.id);

    if (targetConvId) {
      if (targetHostId !== "local") {
        openRemoteConvInMainPane(targetHostId, targetHostLabel, targetConvId);
      } else {
        closeMainRemotePane();
        if (W.host?.openConversation) {
          await W.host.openConversation(targetConvId);
        }
      }
    } else {
      closeMainRemotePane();
      W.host?.closeActiveConversation?.();
    }
    updateRefWorkspacesButton();
    return;
  }

  if (W.mainRemote) {
    closeMainRemotePane(true);
    return;
  }

  W.host?.closeActiveConversation?.();
  updateRefWorkspacesButton();
}

async function openSplitPickerForPane(pane: SplitPaneInstance): Promise<void> {
  pane.mode = "picker";
  const pickerView = pane.paneEl.querySelector<HTMLElement>("[data-sp-view]");
  const frameWrap = pane.paneEl.querySelector<HTMLElement>("[data-sp-frame]");
  if (!pickerView || !frameWrap) return;

  frameWrap.classList.add("hidden");
  pickerView.classList.remove("hidden");
  renderSplitPickerShellForPane(pane);
  await refreshSplitPickerDataForPane(pane, false);
  ensureSplitPickerLiveSync();
}

async function fetchHostWorkspaceForPicker(
  hostId: string,
  silent = false
): Promise<void> {
  const existing = W.pickerWorkspaces.get(hostId);
  if (!silent) {
    W.pickerWorkspaces.set(hostId, {
      projects: existing?.projects || [],
      conversations: existing?.conversations || [],
      loading: true,
      error: null,
    });
    for (const p of W.splitPanes) {
      if (p.mode === "picker" && p.pickerHostId === hostId) renderSplitPickerBodyForPane(p);
    }
  }

  try {
    const url =
      hostId === "local"
        ? "/api/workspace"
        : `/api/remote/${encodeURIComponent(hostId)}/api/workspace`;
    const data = await localJson<{
      projects?: Array<{ id: string; name: string; path: string }>;
      conversations?: HostConversationRef[];
    }>(url);
    W.pickerWorkspaces.set(hostId, {
      projects: data.projects || [],
      conversations: data.conversations || [],
      loading: false,
      error: null,
    });
  } catch (err) {
    if (!silent || !existing) {
      W.pickerWorkspaces.set(hostId, {
        projects: [],
        conversations: [],
        loading: false,
        error: (err as Error).message,
      });
    }
  }
  for (const p of W.splitPanes) {
    if (p.mode === "picker" && p.pickerHostId === hostId) renderSplitPickerBodyForPane(p);
  }
}

async function refreshAllOpenPickers(silent = true): Promise<void> {
  try {
    const r = await localJson<{ hosts: RemoteHostItem[] }>("/api/hosts?probe=1&timeoutMs=1500");
    W.remoteHosts = r.hosts || [];
  } catch {
    // keep cached remote hosts
  }
  const hostsToFetch = new Set<string>();
  for (const p of W.splitPanes) {
    if (p.mode !== "picker") continue;
    if (p.pickerHostId !== "local" && !W.remoteHosts.some((h) => h.id === p.pickerHostId && h.online)) {
      p.pickerHostId = "local";
    }
    renderSplitPickerHostTabsForPane(p);
    hostsToFetch.add(p.pickerHostId);
  }
  await Promise.all(Array.from(hostsToFetch).map((hid) => fetchHostWorkspaceForPicker(hid, silent)));
}

async function refreshSplitPickerDataForPane(
  pane: SplitPaneInstance,
  silent = false
): Promise<void> {
  if (!silent) {
    try {
      await localJson("/api/sync/now", { method: "POST", body: {} });
    } catch {
      // non-fatal
    }
  }
  try {
    const r = await localJson<{ hosts: RemoteHostItem[] }>("/api/hosts?probe=1&timeoutMs=1500");
    W.remoteHosts = r.hosts || [];
  } catch {
    // keep cached remote hosts
  }
  if (
    pane.pickerHostId !== "local" &&
    !W.remoteHosts.some((h) => h.id === pane.pickerHostId && h.online)
  ) {
    pane.pickerHostId = "local";
  }
  renderSplitPickerHostTabsForPane(pane);
  await fetchHostWorkspaceForPicker(pane.pickerHostId, silent);
}

function renderSplitPickerShellForPane(pane: SplitPaneInstance): void {
  const pickerView = pane.paneEl.querySelector<HTMLElement>("[data-sp-view]");
  if (!pickerView) return;

  pickerView.innerHTML = `
    <header class="ws-sp-hdr">
      <span class="ws-sp-title">New Chat Pane</span>
      <div style="display:flex; align-items:center; gap:5px; margin-left:auto;">
        <button type="button" class="ws-mini-btn" data-sp-add-right="1" title="Split right with new chat">+</button>
        <button type="button" class="ws-mini-btn" data-sp-refresh="1" title="Sync hosts & workspaces">${SVG_REFRESH}</button>
        <button type="button" class="icon-btn" data-sp-close="1" title="Close pane">×</button>
      </div>
    </header>
    <div class="ws-sp-hosts" data-sp-hosts="1"></div>
    <div class="ws-sp-search-wrap">
      <input type="text" class="ws-sp-search" data-sp-search="1" placeholder="Filter folders or conversations..." value="${escHtml(pane.pickerSearch)}" />
    </div>
    <div class="ws-sp-body" data-sp-body="1"></div>
  `;

  pickerView.querySelector("[data-sp-close]")?.addEventListener("click", () => {
    closeSplitPaneById(pane.id);
  });
  pickerView.querySelector("[data-sp-add-right]")?.addEventListener("click", () => {
    void addSplitPaneRightOf(pane.id);
  });
  pickerView.querySelector("[data-sp-refresh]")?.addEventListener("click", (ev) => {
    triggerRefreshSpin(ev.currentTarget as HTMLElement);
    void refreshSplitPickerDataForPane(pane, false);
  });
  const searchInp = pickerView.querySelector<HTMLInputElement>("[data-sp-search]");
  searchInp?.addEventListener("input", () => {
    pane.pickerSearch = searchInp.value;
    renderSplitPickerBodyForPane(pane);
  });

  renderSplitPickerHostTabsForPane(pane);
  renderSplitPickerBodyForPane(pane);
}

function renderSplitPickerHostTabsForPane(pane: SplitPaneInstance): void {
  const tabsEl = pane.paneEl.querySelector<HTMLElement>("[data-sp-hosts]");
  if (!tabsEl) return;

  const items: string[] = [
    `<button type="button" class="ws-sp-host-tab ${pane.pickerHostId === "local" ? "active" : ""}" data-sp-host="local">
      <span class="ws-dot ok"></span><span>Local</span>
    </button>`,
  ];

  for (const h of W.remoteHosts) {
    const active = pane.pickerHostId === h.id ? "active" : "";
    const disabled = !h.online ? "disabled" : "";
    const meta = h.online ? `${h.latencyMs ?? 0}ms` : "offline";
    items.push(
      `<button type="button" class="ws-sp-host-tab ${active}" data-sp-host="${escHtml(h.id)}" ${disabled} title="${escHtml(h.address)}">
        <span class="ws-dot ${h.online ? "remote" : "off"}"></span>
        <span>${escHtml(h.label)}</span>
        <span class="ws-sp-host-meta">${escHtml(meta)}</span>
      </button>`
    );
  }

  tabsEl.innerHTML = items.join("");

  tabsEl.querySelectorAll<HTMLButtonElement>("[data-sp-host]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const hid = btn.dataset.spHost || "local";
      pane.pickerHostId = hid;
      renderSplitPickerHostTabsForPane(pane);
      void fetchHostWorkspaceForPicker(hid, false);
    });
  });
}

function renderSplitPickerBodyForPane(pane: SplitPaneInstance): void {
  const bodyEl = pane.paneEl.querySelector<HTMLElement>("[data-sp-body]");
  if (!bodyEl) return;

  const hostId = pane.pickerHostId;
  const hostLabel =
    hostId === "local"
      ? "Local"
      : W.remoteHosts.find((h) => h.id === hostId)?.label || hostId;
  const ws = W.pickerWorkspaces.get(hostId);

  if (!ws || ws.loading) {
    bodyEl.innerHTML = `<div class="ws-sp-empty">Loading ${escHtml(hostLabel)} workspaces...</div>`;
    return;
  }
  if (ws.error) {
    bodyEl.innerHTML = `<div class="ws-sp-empty err">Failed to load: ${escHtml(ws.error)}</div>`;
    return;
  }

  const q = pane.pickerSearch.trim().toLowerCase();
  const match = (text: string): boolean => !q || text.toLowerCase().includes(q);

  const projectBlocks: string[] = [];
  for (const proj of ws.projects) {
    const projConvs = ws.conversations.filter((c) => c.projectId === proj.id);
    const matchedConvs = projConvs.filter(
      (c) => match(c.title || "") || match(c.scopePath || "") || match(proj.name)
    );
    if (q && !match(proj.name) && matchedConvs.length === 0) continue;

    const convRows = matchedConvs
      .map((c) => {
        const subScope =
          c.scopePath && c.scopePath !== proj.path && c.scopePath.startsWith(proj.path)
            ? c.scopePath.slice(proj.path.length + 1)
            : "";
        return `
          <button type="button" class="ws-sp-item" data-open-conv="${escHtml(c.id)}">
            <span class="ws-sp-ico">${SVG_CHAT}</span>
            <span class="ws-sp-item-title">${escHtml(c.title || "Untitled")}</span>
            ${subScope ? `<span class="ws-sp-item-sub">${escHtml(subScope)}</span>` : ""}
          </button>`;
      })
      .join("");

    const projKey = `${hostId}::proj::${proj.id}`;
    const isCollapsed = !q && pane.collapsedFolders.has(projKey);
    projectBlocks.push(`
      <div class="ws-sp-proj-group">
        <div class="ws-sp-proj-hdr">
          <button type="button" class="ws-tree-toggle" data-sp-toggle="${escHtml(projKey)}" aria-label="Toggle folder">${isCollapsed ? "▸" : "▾"}</button>
          <span class="ws-sp-ico">${SVG_FOLDER}</span>
          <span class="ws-sp-proj-name" title="${escHtml(proj.path)}">${escHtml(proj.name)}</span>
          <button type="button" class="ws-sp-new-btn" data-new-proj="${escHtml(proj.id)}" data-new-scope="${escHtml(proj.path)}" title="Start new chat in ${escHtml(proj.name)}">+ New</button>
        </div>
        ${
          isCollapsed
            ? ""
            : `<div class="ws-sp-proj-convs">
                ${convRows || `<div class="ws-sp-none">No conversations yet</div>`}
              </div>`
        }
      </div>
    `);
  }

  const standaloneConvs = ws.conversations.filter(
    (c) => !c.projectId && match(c.title || "")
  );
  const standaloneRows = standaloneConvs
    .map(
      (c) => `
      <button type="button" class="ws-sp-item" data-open-conv="${escHtml(c.id)}">
        <span class="ws-sp-ico">${SVG_CHAT}</span>
        <span class="ws-sp-item-title">${escHtml(c.title || "Untitled")}</span>
      </button>`
    )
    .join("");
  const standaloneKey = `${hostId}::standalone`;
  const standaloneCollapsed = !q && pane.collapsedFolders.has(standaloneKey);

  bodyEl.innerHTML = `
    <div class="ws-sp-sec">
      <div class="ws-sp-sec-hdr">
        <span>PROJECTS · ${escHtml(hostLabel)}</span>
      </div>
      ${projectBlocks.join("") || `<div class="ws-sp-none">No projects registered on ${escHtml(hostLabel)}</div>`}
    </div>
    <div class="ws-sp-sec">
      <div class="ws-sp-sec-hdr">
        <button type="button" class="ws-sp-sec-toggle" data-sp-toggle="${escHtml(standaloneKey)}">
          <span class="ws-tree-toggle-ico">${standaloneCollapsed ? "▸" : "▾"}</span>
          <span>STANDALONE</span>
        </button>
        <button type="button" class="ws-sp-new-btn" data-new-standalone="1">+ New</button>
      </div>
      ${
        standaloneCollapsed
          ? ""
          : `<div class="ws-sp-proj-convs">
              ${standaloneRows || `<div class="ws-sp-none">No standalone conversations</div>`}
            </div>`
      }
    </div>
  `;

  bodyEl.querySelectorAll<HTMLButtonElement>("[data-sp-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.spToggle || "";
      if (!key) return;
      if (pane.collapsedFolders.has(key)) pane.collapsedFolders.delete(key);
      else pane.collapsedFolders.add(key);
      renderSplitPickerBodyForPane(pane);
    });
  });

  bodyEl.querySelectorAll<HTMLButtonElement>("[data-open-conv]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cid = btn.dataset.openConv || "";
      if (cid) openSplitEmbeddedChatForPane(pane, hostId, hostLabel, cid);
    });
  });

  bodyEl.querySelectorAll<HTMLButtonElement>("[data-new-proj]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.dataset.newProj || null;
      const scope = btn.dataset.newScope || null;
      void createAndOpenSplitConvForPane(pane, hostId, hostLabel, pid, scope);
    });
  });

  bodyEl.querySelector("[data-new-standalone]")?.addEventListener("click", () => {
    void createAndOpenSplitConvForPane(pane, hostId, hostLabel, null, null);
  });
}

async function createAndOpenSplitConvForPane(
  pane: SplitPaneInstance,
  hostId: string,
  hostLabel: string,
  projectId: string | null,
  scopePath: string | null
): Promise<void> {
  try {
    const url =
      hostId === "local"
        ? "/api/conversations"
        : `/api/remote/${encodeURIComponent(hostId)}/api/conversations`;
    const res = await localJson<{
      ok: boolean;
      conversation: HostConversationRef;
    }>(url, {
      method: "POST",
      body: { projectId, scopePath, title: "" },
    });
    if (hostId === "local" && W.host?.loadWorkspace) {
      await W.host.loadWorkspace();
    }
    openSplitEmbeddedChatForPane(pane, hostId, hostLabel, res.conversation.id);
  } catch (err) {
    showNotice((err as Error).message, true);
  }
}

function openSplitEmbeddedChatForPane(
  pane: SplitPaneInstance,
  hostId: string,
  hostLabel: string,
  convId: string
): void {
  pane.mode = "chat";
  pane.hostId = hostId;
  pane.hostLabel = hostLabel;
  pane.convId = convId;
  ensureSplitPickerLiveSync();

  const pickerView = pane.paneEl.querySelector<HTMLElement>("[data-sp-view]");
  const frameWrap = pane.paneEl.querySelector<HTMLElement>("[data-sp-frame]");
  if (!pickerView || !frameWrap) return;

  pickerView.classList.add("hidden");
  frameWrap.classList.remove("hidden");

  const qs = new URLSearchParams({
    embed: "1",
    paneId: pane.id,
    host: hostId,
    hostLabel,
    conv: convId,
  });
  const targetUrl = `/?${qs.toString()}`;

  frameWrap.innerHTML = "";
  const iframe = document.createElement("iframe");
  iframe.className = "ws-split-iframe";
  iframe.src = targetUrl;
  iframe.setAttribute("title", `Split Chat (${hostLabel})`);
  frameWrap.appendChild(iframe);
}

// ---------------------------------------------------------------------------
// 3.5 Sidebar Remote PCs Live Explorer & Conversations (1:1 parity with Local)
// ---------------------------------------------------------------------------

const LOCAL_SVG_DIR = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M1.5 3.5h4.5l1.5 1.5h7v7.5h-13z"/></svg>`;
const LOCAL_SVG_FILE = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M3.5 1.5h6l3 3v10h-9z"/><path d="M9.5 1.5v3h3"/></svg>`;
const LOCAL_SVG_IMG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="2" y="2.5" width="12" height="11"/><circle cx="6" cy="6" r="1"/><path d="M2.5 11.5l3-3 2.5 2.5 2-2 3.5 3"/></svg>`;
const LOCAL_SVG_PDF = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M3 1.5h7l3 3v10H3z"/><path d="M5.5 9h5M5.5 11.5h3.5"/></svg>`;
const LOCAL_SVG_CHAT = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M2 3h12v8.5H6.5L3 14v-2.5H2z"/></svg>`;
const LOCAL_IMG_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"]);

function remoteFileIconSvg(name: string, isDir: boolean): string {
  if (isDir) return LOCAL_SVG_DIR;
  const ext = (name.includes(".") ? "." + name.split(".").pop() : "").toLowerCase();
  if (LOCAL_IMG_EXTS.has(ext)) return LOCAL_SVG_IMG;
  if (ext === ".pdf") return LOCAL_SVG_PDF;
  return LOCAL_SVG_FILE;
}

function countRemoteConvsForScope(
  convs: HostConversationRef[],
  projectId: string,
  scopePath: string
): number {
  let n = 0;
  for (const c of convs) {
    if (c.projectId === projectId && (c.scopePath || c.cwd) === scopePath) n++;
  }
  return n;
}

async function fetchRemoteDirItems(
  hostId: string,
  projectRoot: string,
  relDir: string,
  fullPath: string
): Promise<void> {
  const key = `${hostId}::${fullPath}`;
  try {
    const data = await localJson<{
      items?: Array<{ name: string; relPath: string; fullPath: string; isDir: boolean }>;
    }>(
      `/api/remote/${encodeURIComponent(hostId)}/api/files/tree?root=${encodeURIComponent(projectRoot)}&dir=${encodeURIComponent(relDir)}`
    );
    W.remoteDirCache.set(key, data.items || []);
  } catch {
    W.remoteDirCache.set(key, []);
  }
}

async function toggleRemoteExpandDir(
  hostId: string,
  projectRoot: string,
  relDir: string,
  fullPath: string
): Promise<void> {
  const key = `${hostId}::${fullPath}`;
  if (W.remoteExpandedDirs.has(key)) {
    W.remoteExpandedDirs.delete(key);
    renderSidebarRemotePcs();
    return;
  }
  W.remoteExpandedDirs.add(key);
  if (!W.remoteDirCache.has(key)) {
    await fetchRemoteDirItems(hostId, projectRoot, relDir, fullPath);
  }
  renderSidebarRemotePcs();
}

async function removeRemoteProject(hostId: string, projectId: string): Promise<void> {
  try {
    const res = await localJson<{
      projects?: Array<{ id: string; name: string; path: string }>;
      conversations?: HostConversationRef[];
    }>(
      `/api/remote/${encodeURIComponent(hostId)}/api/projects/${encodeURIComponent(projectId)}`,
      { method: "DELETE" }
    );
    const prev = W.pickerWorkspaces.get(hostId);
    W.pickerWorkspaces.set(hostId, {
      projects: res.projects || prev?.projects || [],
      conversations: res.conversations || prev?.conversations || [],
      loading: false,
      error: null,
    });
    if (W.mainRemote && W.mainRemote.hostId === hostId && W.mainRemote.projectId === projectId) {
      openRemoteHomeInMainPane(hostId, W.mainRemote.hostLabel);
    } else {
      renderSidebarRemotePcs();
    }
  } catch (err) {
    showNotice((err as Error).message, true);
  }
}

async function moveRemoteConversation(
  hostId: string,
  convId: string,
  projectId: string | null,
  scopePath: string | null
): Promise<void> {
  try {
    const res = await localJson<{
      projects?: Array<{ id: string; name: string; path: string }>;
      conversations?: HostConversationRef[];
    }>(
      `/api/remote/${encodeURIComponent(hostId)}/api/conversations/${encodeURIComponent(convId)}/move`,
      { method: "POST", body: { projectId, scopePath } }
    );
    const prev = W.pickerWorkspaces.get(hostId);
    W.pickerWorkspaces.set(hostId, {
      projects: res.projects || prev?.projects || [],
      conversations: res.conversations || prev?.conversations || [],
      loading: false,
      error: null,
    });
    renderSidebarRemotePcs();
  } catch (err) {
    showNotice((err as Error).message, true);
  }
}

function renderRemoteDirChildrenHtml(
  hostId: string,
  hostLabel: string,
  proj: { id: string; name: string; path: string },
  convs: HostConversationRef[],
  parentFullPath: string,
  depth: number
): string {
  const items = W.remoteDirCache.get(`${hostId}::${parentFullPath}`) || [];
  let html = "";
  for (const item of items) {
    const dirKey = `${hostId}::${item.fullPath}`;
    const isOpen = item.isDir && W.remoteExpandedDirs.has(dirKey);
    const isViewerOpen =
      !item.isDir &&
      W.mainRemote?.hostId === hostId &&
      W.mainRemote?.viewerFullPath === item.fullPath;
    const isScopeSelected =
      item.isDir &&
      W.mainRemote?.hostId === hostId &&
      !W.mainRemote?.convId &&
      W.mainRemote?.projectId === proj.id &&
      W.mainRemote?.scopePath === item.fullPath;
    const isSelected = isScopeSelected || isViewerOpen;
    const count = item.isDir ? countRemoteConvsForScope(convs, proj.id, item.fullPath) : 0;
    const pad = 6 + depth * 14;

    html += `
      <div class="tree-row ${isSelected ? "active" : ""}" style="padding-left:${pad}px;"
        ${
          item.isDir
            ? `data-sbr-dir-row="1" data-sbr-drop-scope="1" data-sbr-host="${escHtml(hostId)}" data-sbr-label="${escHtml(hostLabel)}" data-sbr-proj="${escHtml(proj.id)}" data-sbr-root="${escHtml(proj.path)}" data-sbr-rel="${escHtml(item.relPath)}" data-sbr-full="${escHtml(item.fullPath)}"`
            : `data-sbr-file-row="1" data-sbr-host="${escHtml(hostId)}" data-sbr-label="${escHtml(hostLabel)}" data-sbr-proj="${escHtml(proj.id)}" data-sbr-root="${escHtml(proj.path)}" data-sbr-rel="${escHtml(item.relPath)}" data-sbr-full="${escHtml(item.fullPath)}"`
        }>
        <span class="tree-chev" ${item.isDir ? `data-sbr-dir-chev="1"` : ""}>${item.isDir ? (isOpen ? "v" : ">") : ""}</span>
        <span class="tree-ico">${remoteFileIconSvg(item.name, item.isDir)}</span>
        <span class="tree-label" title="${escHtml(item.fullPath)}">${escHtml(item.name)}</span>
        ${count > 0 ? `<span class="chat-count">${count}</span>` : ""}
      </div>`;

    if (item.isDir && isOpen) {
      html += renderRemoteDirChildrenHtml(
        hostId,
        hostLabel,
        proj,
        convs,
        item.fullPath,
        depth + 1
      );
    }
  }
  return html;
}

function renderSidebarRemotePcs(): void {
  const treeEl = elById("wsRemotePcsTree");
  if (!treeEl) return;

  if (W.remoteHosts.length === 0) {
    treeEl.innerHTML = `<div class="ws-sbr-empty">No other PCs connected</div>`;
    return;
  }

  let html = "";
  for (const h of W.remoteHosts) {
    const pcKey = `pc::${h.id}`;
    const isCollapsed = !h.online || W.sbRemoteCollapsed.has(pcKey);
    const meta = h.online ? `${h.latencyMs ?? 0}ms` : "offline";
    const ws = W.pickerWorkspaces.get(h.id);

    html += `
      <div class="ws-sbr-pc" data-sbr-pc-wrap="${escHtml(h.id)}">
        <div class="ws-sbr-pc-hdr ${!h.online ? "offline" : ""}" draggable="true" data-sbr-pc-id="${escHtml(h.id)}" data-sbr-pc-label="${escHtml(h.label)}">
          <button type="button" class="ws-tree-toggle" data-sbr-toggle="${escHtml(pcKey)}" ${!h.online ? "disabled" : ""}>${isCollapsed ? SVG_CHEV_RIGHT : SVG_CHEV_DOWN}</button>
          <span class="ws-dot ${h.online ? "remote" : "off"}"></span>
          <span class="ws-sbr-pc-name" data-sbr-toggle="${escHtml(pcKey)}" title="${escHtml(h.address)}">${escHtml(h.label)}</span>
          <span class="ws-sbr-pc-meta">${escHtml(meta)}</span>
        </div>`;

    if (h.online && !isCollapsed) {
      if (!ws || ws.loading) {
        html += `<div class="ws-sbr-empty">Syncing...</div>`;
      } else if (ws.error) {
        html += `<div class="ws-sbr-empty err">${escHtml(ws.error)}</div>`;
      } else {
        const projects = ws.projects || [];
        const convs = ws.conversations || [];
        const standaloneConvs = convs.filter((c) => !c.projectId);

        let projectsHtml = "";
        for (const proj of projects) {
          const dirKey = `${h.id}::${proj.path}`;
          const isOpen = W.remoteExpandedDirs.has(dirKey);
          const isSelected =
            W.mainRemote?.hostId === h.id &&
            !W.mainRemote?.convId &&
            W.mainRemote?.projectId === proj.id &&
            W.mainRemote?.scopePath === proj.path;
          const count = countRemoteConvsForScope(convs, proj.id, proj.path);

          projectsHtml += `
            <div class="tree-row ${isSelected ? "active" : ""}" style="padding-left:4px;"
              data-sbr-proj-row="1" data-sbr-drop-scope="1"
              data-sbr-host="${escHtml(h.id)}" data-sbr-label="${escHtml(h.label)}"
              data-sbr-proj="${escHtml(proj.id)}" data-sbr-root="${escHtml(proj.path)}"
              data-sbr-full="${escHtml(proj.path)}">
              <span class="tree-chev" data-sbr-proj-act="toggle">${isOpen ? "v" : ">"}</span>
              <span class="tree-ico">${LOCAL_SVG_DIR}</span>
              <span class="tree-label proj-root" title="${escHtml(proj.path)}">${escHtml(proj.name)}</span>
              ${count > 0 ? `<span class="chat-count">${count}</span>` : ""}
              <span class="row-actions">
                <button type="button" class="mini-btn" data-sbr-proj-act="refresh" title="Refresh">${SVG_REFRESH}</button>
                <button type="button" class="mini-btn" data-sbr-proj-act="del" title="제거">×</button>
              </span>
            </div>`;
          if (isOpen) {
            projectsHtml += renderRemoteDirChildrenHtml(
              h.id,
              h.label,
              proj,
              convs,
              proj.path,
              1
            );
          }
        }

        let standaloneHtml = "";
        if (standaloneConvs.length === 0) {
          standaloneHtml = `<div class="standalone-empty">no standalone chats</div>`;
        } else {
          for (const c of standaloneConvs) {
            const editKey = `${h.id}::${c.id}`;
            const isActive = W.mainRemote?.hostId === h.id && W.mainRemote?.convId === c.id;
            const isEditing = W.remoteEditingConvKey === editKey;
            standaloneHtml += `
              <div class="tree-row ${isActive ? "active" : ""}" style="padding-left:8px;"
                draggable="${isEditing ? "false" : "true"}"
                data-sbr-conv-row="1"
                data-sbr-host="${escHtml(h.id)}"
                data-sbr-label="${escHtml(h.label)}"
                data-sbr-conv="${escHtml(c.id)}"
                data-sbr-title="${escHtml(c.title || "Untitled")}">
                <span class="tree-ico">${LOCAL_SVG_CHAT}</span>
                ${
                  isEditing
                    ? `<input type="text" class="rename-input ws-sbr-ren-in" value="${escHtml(c.title || "")}" />`
                    : `<span class="tree-label" title="${escHtml(c.title || "Untitled")}">${escHtml(c.title || "Untitled")}</span>
                       <span class="row-actions">
                         <button type="button" class="mini-btn" data-sbr-conv-act="ren" title="이름 변경">✎</button>
                         <button type="button" class="mini-btn" data-sbr-conv-act="mv" title="폴더로 이동">→</button>
                         <button type="button" class="mini-btn" data-sbr-conv-act="del" title="삭제">×</button>
                       </span>`
                }
              </div>`;
          }
        }

        html += `
          <div class="ws-sbr-body">
            <div class="sb-section-hdr ws-sbr-sec-hdr">
              <span class="ws-sbr-sec-lbl" data-sbr-open-home="1" data-sbr-host="${escHtml(h.id)}" data-sbr-label="${escHtml(h.label)}">Explorer</span>
              <button type="button" class="mini-btn" data-sbr-add-proj="1" data-sbr-host="${escHtml(h.id)}" data-sbr-label="${escHtml(h.label)}" title="프로젝트 폴더 추가">+</button>
            </div>
            <div class="ws-sbr-proj-list">${projectsHtml}</div>
            <div class="sb-section-hdr ws-sbr-sec-hdr" style="margin-top:10px;" data-sbr-drop-standalone="1" data-sbr-host="${escHtml(h.id)}">
              <span class="ws-sbr-sec-lbl" data-sbr-open-home="1" data-sbr-host="${escHtml(h.id)}" data-sbr-label="${escHtml(h.label)}">Conversations</span>
              <button type="button" class="mini-btn" data-sbr-new-standalone="1" data-sbr-host="${escHtml(h.id)}" data-sbr-label="${escHtml(h.label)}" title="새 독립 대화">+</button>
            </div>
            <div class="ws-sbr-standalone-list" data-sbr-drop-standalone="1" data-sbr-host="${escHtml(h.id)}">${standaloneHtml}</div>
          </div>`;
      }
    }
    html += `</div>`;
  }

  treeEl.innerHTML = html;

  // PC Header right-click Rename PC & drag-to-reorder PCs
  treeEl.querySelectorAll<HTMLElement>("[data-sbr-pc-id]").forEach((hdr) => {
    const hid = hdr.dataset.sbrPcId || "";
    hdr.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const curLabel = hdr.dataset.sbrPcLabel || hid;
      if (!hid) return;
      openRemotePcContextMenu(hid, curLabel, hdr, ev.clientX, ev.clientY);
    });
    hdr.addEventListener("dragstart", (ev) => {
      if (!hid || hdr.querySelector("input.ws-sbr-ren-in")) {
        ev.preventDefault();
        return;
      }
      W.draggingRemotePcId = hid;
      hdr.closest(".ws-sbr-pc")?.classList.add("dragging");
      if (ev.dataTransfer) {
        ev.dataTransfer.effectAllowed = "move";
        ev.dataTransfer.setData("text/pidev-remote-pc", hid);
      }
    });
    hdr.addEventListener("dragend", () => {
      W.draggingRemotePcId = null;
      treeEl.querySelectorAll(".ws-sbr-pc").forEach((el) => {
        el.classList.remove("dragging", "drop-before", "drop-after");
      });
    });
  });

  treeEl.querySelectorAll<HTMLElement>("[data-sbr-pc-wrap]").forEach((wrap) => {
    const targetId = wrap.dataset.sbrPcWrap || "";
    wrap.addEventListener("dragover", (ev) => {
      if (!W.draggingRemotePcId || W.draggingRemotePcId === targetId) return;
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
      const rect = wrap.getBoundingClientRect();
      const before = ev.clientY < rect.top + rect.height / 2;
      treeEl.querySelectorAll(".ws-sbr-pc").forEach((el) => {
        el.classList.remove("drop-before", "drop-after");
      });
      wrap.classList.add(before ? "drop-before" : "drop-after");
    });
    wrap.addEventListener("dragleave", (ev) => {
      if (!wrap.contains(ev.relatedTarget as Node | null)) {
        wrap.classList.remove("drop-before", "drop-after");
      }
    });
    wrap.addEventListener("drop", (ev) => {
      const draggedId = W.draggingRemotePcId;
      if (!draggedId || draggedId === targetId) return;
      ev.preventDefault();
      ev.stopPropagation();
      const before = wrap.classList.contains("drop-before");
      W.draggingRemotePcId = null;
      const list = [...W.remoteHosts];
      const fromIdx = list.findIndex((h) => h.id === draggedId);
      const toIdx = list.findIndex((h) => h.id === targetId);
      if (fromIdx < 0 || toIdx < 0) return;
      const [moved] = list.splice(fromIdx, 1);
      const nextIdx = list.findIndex((h) => h.id === targetId);
      list.splice(before ? nextIdx : nextIdx + 1, 0, moved);
      W.remoteHosts = list;
      renderSidebarRemotePcs();
      for (const p of W.splitPanes) {
        if (p.mode === "picker") renderSplitPickerHostTabsForPane(p);
      }
      void localJson("/api/hosts/reorder", {
        method: "POST",
        body: { orderedIds: list.map((h) => h.id) },
      }).catch(() => undefined);
    });
  });

  // Collapse/expand PC block
  treeEl.querySelectorAll<HTMLElement>("[data-sbr-toggle]").forEach((el) => {
    el.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const key = el.dataset.sbrToggle || "";
      if (!key) return;
      if (W.sbRemoteCollapsed.has(key)) W.sbRemoteCollapsed.delete(key);
      else W.sbRemoteCollapsed.add(key);
      renderSidebarRemotePcs();
    });
  });

  // Open remote default home screen
  treeEl.querySelectorAll<HTMLElement>("[data-sbr-open-home]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const hid = btn.dataset.sbrHost || "";
      const hlbl = btn.dataset.sbrLabel || hid;
      if (!hid) return;
      openRemoteHomeInMainPane(hid, hlbl);
    });
  });

  // Explorer `+` -> remote folder browser
  treeEl.querySelectorAll<HTMLButtonElement>("[data-sbr-add-proj]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const hid = btn.dataset.sbrHost || "";
      const hlbl = btn.dataset.sbrLabel || hid;
      if (!hid) return;
      openRemoteAddProjectModal(hid, hlbl);
    });
  });

  // Conversations `+` -> open exact local-style NEW CONVERSATION modal inside remote pane
  treeEl.querySelectorAll<HTMLButtonElement>("[data-sbr-new-standalone]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const hid = btn.dataset.sbrHost || "";
      const hlbl = btn.dataset.sbrLabel || hid;
      if (!hid) return;
      dispatchRemoteMainAction(hid, hlbl, {
        cmd: "new-conv-modal",
        projectId: null,
        scopePath: null,
      });
    });
  });

  // Project root rows in remote Explorer (chevron toggle, refresh, delete, or click to selectScope)
  treeEl.querySelectorAll<HTMLElement>("[data-sbr-proj-row]").forEach((row) => {
    const hid = row.dataset.sbrHost || "";
    const hlbl = row.dataset.sbrLabel || hid;
    const projId = row.dataset.sbrProj || "";
    const projRoot = row.dataset.sbrRoot || "";

    row.addEventListener("click", async (ev) => {
      const actEl = (ev.target as HTMLElement).closest<HTMLElement>("[data-sbr-proj-act]");
      const act = actEl?.dataset.sbrProjAct;
      if (act === "toggle") {
        ev.stopPropagation();
        await toggleRemoteExpandDir(hid, projRoot, "", projRoot);
        return;
      }
      if (act === "refresh") {
        ev.stopPropagation();
        triggerRefreshSpin(actEl);
        await fetchRemoteDirItems(hid, projRoot, "", projRoot);
        setTimeout(() => renderSidebarRemotePcs(), 420);
        return;
      }
      if (act === "del") {
        ev.stopPropagation();
        await removeRemoteProject(hid, projId);
        return;
      }
      dispatchRemoteMainAction(hid, hlbl, {
        cmd: "select-scope",
        projectId: projId,
        scopePath: projRoot,
      });
    });
  });

  // Subdirectory rows in remote Explorer (chevron toggle or click to selectScope)
  treeEl.querySelectorAll<HTMLElement>("[data-sbr-dir-row]").forEach((row) => {
    const hid = row.dataset.sbrHost || "";
    const hlbl = row.dataset.sbrLabel || hid;
    const projId = row.dataset.sbrProj || "";
    const projRoot = row.dataset.sbrRoot || "";
    const relPath = row.dataset.sbrRel || "";
    const fullPath = row.dataset.sbrFull || "";

    row.addEventListener("click", async (ev) => {
      if ((ev.target as HTMLElement).closest("[data-sbr-dir-chev]")) {
        ev.stopPropagation();
        await toggleRemoteExpandDir(hid, projRoot, relPath, fullPath);
        return;
      }
      dispatchRemoteMainAction(hid, hlbl, {
        cmd: "select-scope",
        projectId: projId,
        scopePath: fullPath,
      });
    });
  });

  // File rows in remote Explorer (click opens right-side file viewer, keeping current chat intact!)
  treeEl.querySelectorAll<HTMLElement>("[data-sbr-file-row]").forEach((row) => {
    const hid = row.dataset.sbrHost || "";
    const hlbl = row.dataset.sbrLabel || hid;
    const projRoot = row.dataset.sbrRoot || "";
    const relPath = row.dataset.sbrRel || "";
    const fullPath = row.dataset.sbrFull || "";

    row.addEventListener("click", () => {
      dispatchRemoteMainAction(hid, hlbl, {
        cmd: "open-file",
        projectRoot: projRoot,
        relPath,
        fullPath,
      });
    });
  });

  // Drop targets for moving remote conversations onto folders or back to standalone
  const bindRemoteConvDrop = (
    el: HTMLElement,
    expectedHostId: string,
    onDropConvId: (convId: string) => void
  ) => {
    el.addEventListener("dragover", (ev) => {
      if (ev.dataTransfer?.types?.includes("text/pidev-remote-conv")) {
        ev.preventDefault();
        ev.dataTransfer.dropEffect = "move";
        el.classList.add("drag-over");
      }
    });
    el.addEventListener("dragleave", () => el.classList.remove("drag-over"));
    el.addEventListener("drop", (ev) => {
      el.classList.remove("drag-over");
      const raw = ev.dataTransfer?.getData("text/pidev-remote-conv") || "";
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw) as { hostId?: string; convId?: string };
        if (parsed.hostId === expectedHostId && parsed.convId) {
          ev.preventDefault();
          ev.stopPropagation();
          onDropConvId(parsed.convId);
        }
      } catch {
        // ignore
      }
    });
  };

  treeEl.querySelectorAll<HTMLElement>("[data-sbr-drop-scope]").forEach((el) => {
    const hid = el.dataset.sbrHost || "";
    const projId = el.dataset.sbrProj || "";
    const fullPath = el.dataset.sbrFull || "";
    if (!hid || !projId || !fullPath) return;
    bindRemoteConvDrop(el, hid, (convId) => {
      void moveRemoteConversation(hid, convId, projId, fullPath);
    });
  });

  treeEl.querySelectorAll<HTMLElement>("[data-sbr-drop-standalone]").forEach((el) => {
    const hid = el.dataset.sbrHost || "";
    if (!hid) return;
    bindRemoteConvDrop(el, hid, (convId) => {
      void moveRemoteConversation(hid, convId, null, null);
    });
  });

  // Standalone conversation rows (click, double-click rename, hover actions, right-click menu, drag)
  treeEl.querySelectorAll<HTMLElement>("[data-sbr-conv-row]").forEach((row) => {
    const hid = row.dataset.sbrHost || "";
    const hlbl = row.dataset.sbrLabel || hid;
    const cid = row.dataset.sbrConv || "";
    const curTitle = row.dataset.sbrTitle || "Untitled";
    const editKey = `${hid}::${cid}`;

    const activeInp = row.querySelector<HTMLInputElement>("input.ws-sbr-ren-in");
    if (activeInp) {
      setTimeout(() => {
        activeInp.focus();
        activeInp.select();
      }, 0);
      let done = false;
      const commit = async (save: boolean) => {
        if (done) return;
        done = true;
        W.remoteEditingConvKey = null;
        const next = activeInp.value.trim();
        if (save && next && next !== curTitle) {
          try {
            const res = await localJson<{
              projects?: Array<{ id: string; name: string; path: string }>;
              conversations?: HostConversationRef[];
            }>(
              `/api/remote/${encodeURIComponent(hid)}/api/conversations/${encodeURIComponent(cid)}/rename`,
              { method: "POST", body: { title: next } }
            );
            const prev = W.pickerWorkspaces.get(hid);
            W.pickerWorkspaces.set(hid, {
              projects: res.projects || prev?.projects || [],
              conversations: res.conversations || prev?.conversations || [],
              loading: false,
              error: null,
            });
          } catch (err) {
            showNotice((err as Error).message, true);
          }
        }
        renderSidebarRemotePcs();
      };
      activeInp.addEventListener("click", (ev) => ev.stopPropagation());
      activeInp.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          void commit(true);
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          void commit(false);
        }
      });
      activeInp.addEventListener("blur", () => void commit(true));
      return;
    }

    row.addEventListener("dragstart", (ev) => {
      ev.stopPropagation();
      if (ev.dataTransfer) {
        ev.dataTransfer.effectAllowed = "move";
        ev.dataTransfer.setData(
          "text/pidev-remote-conv",
          JSON.stringify({ hostId: hid, convId: cid })
        );
      }
    });

    row.addEventListener("dblclick", (ev) => {
      ev.stopPropagation();
      W.remoteEditingConvKey = editKey;
      renderSidebarRemotePcs();
    });

    row.addEventListener("click", (ev) => {
      const act = (ev.target as HTMLElement).closest<HTMLElement>("[data-sbr-conv-act]")
        ?.dataset.sbrConvAct;
      if (act === "ren") {
        ev.stopPropagation();
        W.remoteEditingConvKey = editKey;
        renderSidebarRemotePcs();
        return;
      }
      if (act === "mv") {
        ev.stopPropagation();
        openRemoteMoveModal(hid, hlbl, cid, curTitle);
        return;
      }
      if (act === "del") {
        ev.stopPropagation();
        void deleteRemoteConversation(hid, cid);
        return;
      }
      openRemoteConvInMainPane(hid, hlbl, cid);
    });

    row.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openRemoteConvContextMenu(hid, hlbl, cid, curTitle, ev.clientX, ev.clientY);
    });
  });
}

function closeRemoteContextMenu(): void {
  const menu = elById("tabContextMenu");
  if (!menu) return;
  menu.classList.remove("open");
  menu.innerHTML = "";
}

function openRemoteConvContextMenu(
  hostId: string,
  hostLabel: string,
  convId: string,
  currentTitle: string,
  clientX: number,
  clientY: number
): void {
  const menu = elById("tabContextMenu");
  if (!menu) return;
  menu.innerHTML = `
    <button type="button" class="ctx-item" data-act="ren">이름 바꾸기</button>
    <button type="button" class="ctx-item" data-act="mv">폴더로 이동</button>
    <div class="ctx-sep"></div>
    <button type="button" class="ctx-item danger" data-act="del">삭제</button>
  `;
  menu.querySelector<HTMLButtonElement>("[data-act='ren']")?.addEventListener("click", () => {
    closeRemoteContextMenu();
    W.remoteEditingConvKey = `${hostId}::${convId}`;
    renderSidebarRemotePcs();
  });
  menu.querySelector<HTMLButtonElement>("[data-act='mv']")?.addEventListener("click", () => {
    closeRemoteContextMenu();
    openRemoteMoveModal(hostId, hostLabel, convId, currentTitle);
  });
  menu.querySelector<HTMLButtonElement>("[data-act='del']")?.addEventListener("click", () => {
    closeRemoteContextMenu();
    void deleteRemoteConversation(hostId, convId);
  });
  const left = Math.min(window.innerWidth - 170, Math.max(8, clientX));
  const top = Math.min(window.innerHeight - 135, Math.max(8, clientY));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.classList.add("open");
}

function openRemoteMoveModal(
  hostId: string,
  hostLabel: string,
  convId: string,
  convTitle: string
): void {
  const ws = W.pickerWorkspaces.get(hostId);
  const projects = ws?.projects || [];
  let modal = elById("wsRemoteMoveModal");
  if (!modal) {
    modal = document.createElement("div");
    modal.id = "wsRemoteMoveModal";
    modal.className = "modal-backdrop";
    document.body.appendChild(modal);
  }

  const optsHtml = [
    `<button type="button" class="ws-list-card ws-rmv-opt" data-rmv-proj="" data-rmv-path="">
      <span style="display:inline-flex; align-items:center; gap:7px;">${SVG_STANDALONE} <strong>Standalone</strong></span>
      <span style="font-size:11px; color:var(--muted);">No workspace</span>
    </button>`,
    ...projects.map(
      (p) => `
      <button type="button" class="ws-list-card ws-rmv-opt" data-rmv-proj="${escHtml(p.id)}" data-rmv-path="${escHtml(p.path)}">
        <span style="display:inline-flex; align-items:center; gap:7px;">${SVG_FOLDER} <strong>${escHtml(p.name)}</strong></span>
        <span style="font-size:11px; color:var(--muted); font-family:var(--mono); overflow:hidden; text-overflow:ellipsis; max-width:220px;">${escHtml(p.path)}</span>
      </button>`
    ),
  ].join("");

  modal.innerHTML = `
    <div class="modal" style="max-width:460px;">
      <div class="modal-hdr">
        <h3>Move Conversation · ${escHtml(hostLabel)}</h3>
        <button type="button" class="icon-btn" id="btnCloseRemoteMove">×</button>
      </div>
      <div style="font-size:12px; color:var(--muted); margin-bottom:10px;">
        Choose destination folder for <strong>${escHtml(convTitle)}</strong>:
      </div>
      <div style="display:flex; flex-direction:column; gap:6px; max-height:280px; overflow-y:auto;">
        ${optsHtml}
      </div>
    </div>
  `;
  modal.classList.add("open");

  const close = () => modal?.classList.remove("open");
  modal.querySelector("#btnCloseRemoteMove")?.addEventListener("click", close);
  modal.onclick = (ev) => {
    if (ev.target === modal) close();
  };
  modal.querySelectorAll<HTMLButtonElement>("[data-rmv-proj]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const projectId = btn.dataset.rmvProj || null;
      const scopePath = btn.dataset.rmvPath || null;
      close();
      try {
        const res = await localJson<{
          projects?: Array<{ id: string; name: string; path: string }>;
          conversations?: HostConversationRef[];
        }>(
          `/api/remote/${encodeURIComponent(hostId)}/api/conversations/${encodeURIComponent(convId)}/move`,
          { method: "POST", body: { projectId, scopePath } }
        );
        const prev = W.pickerWorkspaces.get(hostId);
        W.pickerWorkspaces.set(hostId, {
          projects: res.projects || prev?.projects || [],
          conversations: res.conversations || prev?.conversations || [],
          loading: false,
          error: null,
        });
        renderSidebarRemotePcs();
      } catch (err) {
        showNotice((err as Error).message, true);
      }
    });
  });
}

function openRemotePcContextMenu(
  hostId: string,
  currentLabel: string,
  hdrEl: HTMLElement,
  clientX: number,
  clientY: number
): void {
  const menu = elById("tabContextMenu");
  if (!menu) return;
  menu.innerHTML = `<button type="button" class="ctx-item" data-act="ren-pc">Rename PC</button>`;
  menu.querySelector<HTMLButtonElement>("[data-act='ren-pc']")?.addEventListener("click", () => {
    closeRemoteContextMenu();
    startInlineRemotePcRename(hostId, currentLabel, hdrEl);
  });
  const left = Math.min(window.innerWidth - 170, Math.max(8, clientX));
  const top = Math.min(window.innerHeight - 80, Math.max(8, clientY));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.classList.add("open");
}

function startInlineRemotePcRename(
  hostId: string,
  currentLabel: string,
  hdrEl: HTMLElement
): void {
  const nameEl = hdrEl.querySelector<HTMLElement>(".ws-sbr-pc-name");
  if (!nameEl) return;
  const inp = document.createElement("input");
  inp.type = "text";
  inp.className = "ws-sbr-ren-in";
  inp.value = currentLabel;
  nameEl.replaceWith(inp);
  inp.focus();
  inp.select();

  let done = false;
  const commit = async (save: boolean) => {
    if (done) return;
    done = true;
    const next = inp.value.trim();
    if (save && next && next !== currentLabel) {
      try {
        await localJson(`/api/hosts/${encodeURIComponent(hostId)}/rename`, {
          method: "POST",
          body: { label: next },
        });
        for (const h of W.remoteHosts) {
          if (h.id === hostId) h.label = next;
        }
        if (W.mainRemote && W.mainRemote.hostId === hostId) {
          W.mainRemote.hostLabel = next;
        }
        for (const p of W.splitPanes) {
          if (p.hostId === hostId) p.hostLabel = next;
          if (p.mode === "picker") renderSplitPickerHostTabsForPane(p);
        }
      } catch (err) {
        showNotice((err as Error).message, true);
      }
    }
    renderSidebarRemotePcs();
  };

  inp.addEventListener("click", (ev) => ev.stopPropagation());
  inp.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      void commit(true);
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      void commit(false);
    }
  });
  inp.addEventListener("blur", () => void commit(true));
}

function openRemoteAddProjectModal(hostId: string, hostLabel: string): void {
  let modal = elById("wsRemoteAddProjModal");
  if (!modal) {
    modal = document.createElement("div");
    modal.id = "wsRemoteAddProjModal";
    modal.className = "modal-backdrop";
    document.body.appendChild(modal);
  }

  let currentPath = "";
  let parentPath: string | null = null;
  let homePath = "";
  let selectedPath = "";
  let showHidden = false;

  modal.innerHTML = `
    <div class="modal" style="width:540px; max-width:94vw;">
      <div class="modal-hdr">
        <h3>Browse Folders · ${escHtml(hostLabel)}</h3>
        <button type="button" class="icon-btn" id="btnCloseRemoteProj">×</button>
      </div>
      <div style="display:flex; align-items:center; gap:6px; margin-bottom:8px;">
        <button type="button" class="ws-mini-btn" id="btnRpHome" title="Home folder">Home</button>
        <button type="button" class="ws-mini-btn" id="btnRpUp" title="Parent folder">↑ Up</button>
        <input type="text" id="wsRemoteProjPathIn" class="sel" style="flex:1; padding:6px 9px; font-family:var(--mono); font-size:12px;" placeholder="/home/user/project" />
        <button type="button" class="ws-mini-btn" id="btnRpGo">Go</button>
      </div>
      <div class="ws-rfb-list" id="wsRfbList">
        <div class="ws-rfb-empty">Loading folders...</div>
      </div>
      <div style="display:flex; align-items:center; justify-content:space-between; margin-top:10px; gap:8px;">
        <label style="display:inline-flex; align-items:center; gap:5px; font-size:11.5px; color:var(--muted); cursor:pointer;">
          <input type="checkbox" id="chkRpHidden" /> Show hidden
        </label>
        <div style="display:flex; gap:8px;">
          <button type="button" class="cli-btn" id="btnCancelRemoteProj" style="min-width:86px;">Cancel</button>
          <button type="button" class="cli-btn primary" id="btnConfirmRemoteProj" style="min-width:86px;">Add</button>
        </div>
      </div>
    </div>
  `;
  modal.classList.add("open");

  const inp = modal.querySelector<HTMLInputElement>("#wsRemoteProjPathIn");
  const listEl = modal.querySelector<HTMLElement>("#wsRfbList");
  const upBtn = modal.querySelector<HTMLButtonElement>("#btnRpUp");
  const hiddenChk = modal.querySelector<HTMLInputElement>("#chkRpHidden");

  const close = () => modal?.classList.remove("open");
  modal.querySelector("#btnCloseRemoteProj")?.addEventListener("click", close);
  modal.querySelector("#btnCancelRemoteProj")?.addEventListener("click", close);
  modal.onclick = (ev) => {
    if (ev.target === modal) close();
  };

  const loadDir = async (dirPath: string) => {
    if (!listEl) return;
    listEl.innerHTML = `<div class="ws-rfb-empty">Loading...</div>`;
    try {
      const qs = new URLSearchParams();
      if (dirPath) qs.set("path", dirPath);
      if (showHidden) qs.set("showHidden", "1");
      const base =
        hostId === "local" || IS_EMBED_MODE
          ? "/api/fs/browse"
          : `/api/remote/${encodeURIComponent(hostId)}/api/fs/browse`;
      const data = await localJson<{
        currentPath: string;
        parentPath: string | null;
        homePath: string;
        entries: Array<{ name: string; path: string; isDir: boolean }>;
      }>(`${base}?${qs.toString()}`);

      currentPath = data.currentPath;
      parentPath = data.parentPath;
      homePath = data.homePath || homePath;
      selectedPath = "";
      if (inp) inp.value = currentPath;
      if (upBtn) upBtn.disabled = !parentPath;

      if (!data.entries || data.entries.length === 0) {
        listEl.innerHTML = `<div class="ws-rfb-empty">No subfolders here — click Add to add this folder</div>`;
        return;
      }

      listEl.innerHTML = data.entries
        .map(
          (e) => `
          <div class="ws-rfb-row" data-rfb-path="${escHtml(e.path)}">
            <span class="ws-sp-ico">${SVG_FOLDER}</span>
            <span class="ws-rfb-name">${escHtml(e.name)}</span>
            <button type="button" class="ws-tree-toggle ws-rfb-enter" data-rfb-enter="${escHtml(e.path)}" title="Open folder">${SVG_CHEV_RIGHT}</button>
          </div>`
        )
        .join("");

      listEl.querySelectorAll<HTMLElement>(".ws-rfb-row").forEach((row) => {
        const p = row.dataset.rfbPath || "";
        row.addEventListener("click", () => {
          listEl.querySelectorAll(".ws-rfb-row.selected").forEach((r) => r.classList.remove("selected"));
          row.classList.add("selected");
          selectedPath = p;
          if (inp) inp.value = p;
        });
        row.addEventListener("dblclick", () => {
          if (p) void loadDir(p);
        });
      });
      listEl.querySelectorAll<HTMLButtonElement>("[data-rfb-enter]").forEach((btn) => {
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const p = btn.dataset.rfbEnter || "";
          if (p) void loadDir(p);
        });
      });
    } catch (err) {
      listEl.innerHTML = `<div class="ws-rfb-empty err">${escHtml((err as Error).message)}<br/><span style="color:var(--muted);">You can still enter a folder path above and click Add.</span></div>`;
    }
  };

  modal.querySelector("#btnRpHome")?.addEventListener("click", () => void loadDir(homePath || ""));
  upBtn?.addEventListener("click", () => {
    if (parentPath) void loadDir(parentPath);
  });
  modal.querySelector("#btnRpGo")?.addEventListener("click", () => {
    void loadDir((inp?.value || "").trim());
  });
  hiddenChk?.addEventListener("change", () => {
    showHidden = Boolean(hiddenChk.checked);
    void loadDir(currentPath);
  });

  const submit = async () => {
    const dirPath = (selectedPath || inp?.value || currentPath || "").trim();
    if (!dirPath) return;
    close();
    try {
      const url =
        hostId === "local" || IS_EMBED_MODE
          ? "/api/projects"
          : `/api/remote/${encodeURIComponent(hostId)}/api/projects`;
      const res = await localJson<{
        project?: { id: string; name: string; path: string };
        projects?: Array<{ id: string; name: string; path: string }>;
        conversations?: HostConversationRef[];
      }>(url, {
        method: "POST",
        body: { path: dirPath },
      });
      if (!IS_EMBED_MODE && hostId !== "local") {
        const prev = W.pickerWorkspaces.get(hostId);
        W.pickerWorkspaces.set(hostId, {
          projects: res.projects || prev?.projects || [],
          conversations: res.conversations || prev?.conversations || [],
          loading: false,
          error: null,
        });
        W.sbRemoteCollapsed.delete(`pc::${hostId}`);
        if (res.project?.id && res.project?.path) {
          W.remoteExpandedDirs.add(`${hostId}::${res.project.path}`);
          await fetchRemoteDirItems(hostId, res.project.path, "", res.project.path);
          openRemoteHomeInMainPane(hostId, hostLabel, {
            projectId: res.project.id,
            scopePath: res.project.path,
          });
        } else {
          renderSidebarRemotePcs();
        }
      } else if (W.host?.loadWorkspace) {
        await W.host.loadWorkspace();
      }
    } catch (err) {
      showNotice((err as Error).message, true);
    }
  };

  modal.querySelector("#btnConfirmRemoteProj")?.addEventListener("click", () => void submit());
  inp?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      void loadDir(inp.value.trim());
    } else if (ev.key === "Escape") {
      close();
    }
  });

  void loadDir("");
}

async function deleteRemoteConversation(hostId: string, convId: string): Promise<void> {
  try {
    const res = await localJson<{
      projects?: Array<{ id: string; name: string; path: string }>;
      conversations?: HostConversationRef[];
    }>(
      `/api/remote/${encodeURIComponent(hostId)}/api/conversations/${encodeURIComponent(convId)}`,
      { method: "DELETE" }
    );
    const prev = W.pickerWorkspaces.get(hostId);
    W.pickerWorkspaces.set(hostId, {
      projects: res.projects || prev?.projects || [],
      conversations: res.conversations || prev?.conversations || [],
      loading: false,
      error: null,
    });
    if (W.mainRemote && W.mainRemote.hostId === hostId && W.mainRemote.convId === convId) {
      openRemoteHomeInMainPane(hostId, W.mainRemote.hostLabel);
    }
    for (const p of [...W.splitPanes]) {
      if (p.mode === "chat" && p.hostId === hostId && p.convId === convId) {
        closeSplitPaneById(p.id);
      }
    }
    renderSidebarRemotePcs();
  } catch (err) {
    showNotice((err as Error).message, true);
  }
}

async function refreshSidebarRemotePcs(silent = true): Promise<void> {
  if (IS_EMBED_MODE) return;
  try {
    await localJson("/api/sync/now", { method: "POST", body: {} });
  } catch {
    // non-fatal (offline or sync not configured)
  }
  try {
    const r = await localJson<{ hosts: RemoteHostItem[] }>("/api/hosts?probe=1&timeoutMs=1500");
    W.remoteHosts = r.hosts || [];
  } catch {
    // keep cached list
  }

  const onlineHosts = W.remoteHosts.filter((h) => h.online);
  await Promise.all(
    onlineHosts.map(async (h) => {
      try {
        const data = await localJson<{
          projects?: Array<{ id: string; name: string; path: string }>;
          conversations?: HostConversationRef[];
        }>(`/api/remote/${encodeURIComponent(h.id)}/api/workspace`);
        W.pickerWorkspaces.set(h.id, {
          projects: data.projects || [],
          conversations: data.conversations || [],
          loading: false,
          error: null,
        });
      } catch (err) {
        if (!silent || !W.pickerWorkspaces.has(h.id)) {
          W.pickerWorkspaces.set(h.id, {
            projects: [],
            conversations: [],
            loading: false,
            error: (err as Error).message,
          });
        }
      }
    })
  );

  renderSidebarRemotePcs();
}

// ---------------------------------------------------------------------------
// 4. Collapsible 1-Line Bridge Consultation Card & Composer Bar
// ---------------------------------------------------------------------------

export function extractBridgeCardMeta(rawContent: string): {
  meta: BridgeMetaPayload;
  cleanBody: string;
} | null {
  const m = String(rawContent || "").match(BRIDGE_COMMENT_RE);
  if (!m) return null;
  try {
    const jsonStr = new TextDecoder().decode(
      Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0))
    );
    const meta = JSON.parse(jsonStr) as BridgeMetaPayload;
    if (!meta || !meta.bridgeId) return null;
    return { meta, cleanBody: rawContent.slice(m[0].length) };
  } catch {
    return null;
  }
}

export function decorateBridgeMessageElement(
  msgEl: HTMLElement,
  rawContent: string
): boolean {
  const extracted = extractBridgeCardMeta(rawContent);
  if (!extracted) return false;
  const { meta } = extracted;

  msgEl.classList.add("ws-bridge-msg");
  msgEl.dataset.rawMd = meta.finalSummary || "";
  const bodyEl = msgEl.querySelector(".msg-body") as HTMLElement | null;
  if (!bodyEl) return true;

  const durSec = (meta.durationMs / 1000).toFixed(1);
  const roundsHtml = (meta.rounds || [])
    .map(
      (r) => `
      <div class="ws-br-round">
        <div class="ws-br-q"><strong>${r.round > 1 ? `R${r.round} ` : ""}Q → ${escHtml(meta.targetTitle)}:</strong> ${escHtml(r.questionFromA)}</div>
        <div class="ws-br-a"><strong>${r.round > 1 ? `R${r.round} ` : ""}A (${escHtml(r.statusFromB)}):</strong> ${escHtml(r.answerFromB)}</div>
        ${r.followUpFromB ? `<div class="ws-br-f">↳ Follow-up: ${escHtml(r.followUpFromB)}</div>` : ""}
      </div>`
    )
    .join("");

  const isIncoming = meta.direction === "incoming";
  const hdrTitle = isIncoming
    ? `Replied to ${meta.targetTitle}${meta.roundsExecuted > 1 ? ` · R${meta.roundsExecuted}` : ""}`
    : `Queried ${meta.targetTitle}${meta.roundsExecuted > 1 ? ` · ${meta.roundsExecuted} rounds` : ""}`;
  const tagText = isIncoming ? "INCOMING" : "QUERY";

  bodyEl.innerHTML = `
    <div class="ws-bridge-card ${isIncoming ? "incoming" : ""}">
      <button type="button" class="ws-bridge-hdr">
        <span class="ws-br-chev">▸</span>
        <span class="ws-br-tag">${tagText}</span>
        <span class="ws-br-title">${escHtml(hdrTitle)}</span>
        <span class="ws-br-status">${escHtml(meta.finalStatus)} · ${durSec}s</span>
      </button>
      <div class="ws-bridge-summary">${escHtml(meta.finalSummary)}</div>
      <div class="ws-bridge-details" style="display:none;">
        ${roundsHtml || "<div>No round details</div>"}
      </div>
    </div>
  `;

  const hdrBtn = bodyEl.querySelector(".ws-bridge-hdr") as HTMLButtonElement | null;
  const detailsEl = bodyEl.querySelector(".ws-bridge-details") as HTMLElement | null;
  const chevEl = bodyEl.querySelector(".ws-br-chev") as HTMLElement | null;
  hdrBtn?.addEventListener("click", () => {
    if (!detailsEl || !chevEl) return;
    const nextOpen = detailsEl.style.display === "none";
    detailsEl.style.display = nextOpen ? "block" : "none";
    chevEl.textContent = nextOpen ? "▾" : "▸";
  });
  return true;
}

interface MentionFolderNode {
  name: string;
  children: Map<string, MentionFolderNode>;
  items: BridgeTargetItem[];
}

function getRelativeFolderSegments(t: BridgeTargetItem): string[] {
  if (!t.projectName) return ["Standalone"];
  const segs = [t.projectName];
  const base = (t.projectPath || "").replace(/[\\/]+$/, "");
  const scope = (t.scopePath || t.cwd || "").replace(/[\\/]+$/, "");
  if (base && scope && scope !== base && (scope.startsWith(base + "/") || scope.startsWith(base + "\\"))) {
    const rel = scope.slice(base.length + 1).replace(/\\/g, "/");
    for (const part of rel.split("/").filter(Boolean)) {
      segs.push(part);
    }
  }
  return segs;
}

function formatMentionToken(t: BridgeTargetItem): string {
  const segs = getRelativeFolderSegments(t);
  const pathPart = segs.join("/");
  const prefix = t.hostId !== "local" ? `${t.hostLabel}:` : "";
  const safeTitle = (t.title || "Conversation").replace(/[\[\]]/g, "").trim();
  return `@[${prefix}${pathPart}/${safeTitle}]`;
}

function resolveBridgeMentionsFromMsg(msg: string): {
  targets: BridgeTargetItem[];
  tokens: string[];
  question: string;
} | null {
  const re = /@\[([^\]]+)\]/g;
  const targets: BridgeTargetItem[] = [];
  const tokens: string[] = [];
  const seenSessions = new Set<string>();
  let stripped = msg;
  let m: RegExpExecArray | null;
  while ((m = re.exec(msg)) !== null) {
    const token = m[0];
    const target = W.mentionMap.get(token);
    if (target) {
      tokens.push(token);
      stripped = stripped.split(token).join(" ");
      if (!seenSessions.has(target.sessionId)) {
        seenSessions.add(target.sessionId);
        targets.push(target);
      }
    }
  }
  if (targets.length === 0) return null;
  const question = stripped.replace(/\s+/g, " ").trim();
  return { targets, tokens, question };
}

export function shouldHandleBridgeComposer(msg: string): boolean {
  return resolveBridgeMentionsFromMsg(msg) !== null;
}

export async function sendBridgeFromComposer(msg: string): Promise<void> {
  if (!W.host) return;
  const host = W.host;
  const convId = host.getState().activeConversationId;
  const resolved = resolveBridgeMentionsFromMsg(msg);
  if (!convId || !resolved) return;

  const { targets, tokens, question } = resolved;
  const effectiveQuestion = question || "Summarize your current status and key details.";
  const displayUserMsg = question ? msg.trim() : `${tokens.join(" ")} ${effectiveQuestion}`;

  host.appendMsg("user", displayUserMsg, false, [], {
    forceScroll: true,
  });

  const pendingBySession = new Map<string, HTMLElement>();
  for (const target of targets) {
    const pendingEl = host.appendMsg(
      "assistant",
      `Querying ${target.title} (${target.hostLabel})...`,
      false
    );
    pendingBySession.set(target.sessionId, pendingEl);
  }
  W.bridgeBusy = true;

  try {
    await Promise.allSettled(
      targets.map(async (target) => {
        const pendingEl = pendingBySession.get(target.sessionId);
        try {
          const res = await localJson<{ ok: boolean; result: { timelineMarkdown: string } }>(
            "/api/bridge/ask",
            {
              method: "POST",
              body: {
                fromConversationId: convId,
                targetSessionId: target.sessionId,
                question: effectiveQuestion,
                allowPingPong: W.pingPongOn,
                maxRounds: W.bridgeMaxRounds,
                persistToTimeline: true,
              },
            }
          );
          const cardEl = host.appendMsg("assistant", res.result.timelineMarkdown, true);
          decorateBridgeMessageElement(cardEl, res.result.timelineMarkdown);
          if (pendingEl && pendingEl.parentNode) {
            pendingEl.replaceWith(cardEl);
          }
          host.scrollChatToBottom(false);
        } catch (err) {
          if (pendingEl) {
            pendingEl.textContent = `[Bridge Error · ${target.title}] ${(err as Error).message}`;
          }
        }
      })
    );
  } finally {
    W.bridgeBusy = false;
  }
}

function closeMentionPopover(): void {
  W.mentionOpen = false;
  W.mentionStartIdx = -1;
  W.mentionFocusIdx = 0;
  const pop = elById("pidevMentionPop");
  if (pop) pop.classList.add("hidden");
}

function buildMentionTreeForHost(items: BridgeTargetItem[]): MentionFolderNode {
  const root: MentionFolderNode = { name: "", children: new Map(), items: [] };
  for (const item of items) {
    const segs = getRelativeFolderSegments(item);
    let cur = root;
    for (const seg of segs) {
      let child = cur.children.get(seg);
      if (!child) {
        child = { name: seg, children: new Map(), items: [] };
        cur.children.set(seg, child);
      }
      cur = child;
    }
    cur.items.push(item);
  }
  return root;
}

function countMentionNodeItems(node: MentionFolderNode): number {
  let total = node.items.length;
  for (const child of node.children.values()) {
    total += countMentionNodeItems(child);
  }
  return total;
}

function renderMentionTreeNodes(
  hostId: string,
  node: MentionFolderNode,
  depth: number,
  parentPath: string,
  flatOut: BridgeTargetItem[],
  forceExpand: boolean
): string {
  let html = "";
  const sortedFolders = Array.from(node.children.entries()).sort(([a], [b]) => {
    if (a === "Standalone") return 1;
    if (b === "Standalone") return -1;
    return a.localeCompare(b);
  });

  for (const [folderName, child] of sortedFolders) {
    const fullPath = parentPath ? `${parentPath}/${folderName}` : folderName;
    const folderKey = `${hostId}::${fullPath}`;
    const isCollapsed = !forceExpand && W.mentionCollapsedFolders.has(folderKey);
    const pad = 6 + depth * 14;
    const subCount = countMentionNodeItems(child);
    const isStandalone = depth === 0 && folderName === "Standalone";
    html += `
      <div class="ws-at-folder" style="padding-left:${pad}px;">
        <button type="button" class="ws-tree-toggle" data-at-toggle="${escHtml(folderKey)}" aria-label="Toggle ${escHtml(folderName)}">${isCollapsed ? SVG_CHEV_RIGHT : SVG_CHEV_DOWN}</button>
        <span class="ws-sp-ico">${isStandalone ? SVG_STANDALONE : SVG_FOLDER}</span>
        <span class="ws-at-folder-name" data-at-toggle="${escHtml(folderKey)}">${escHtml(folderName)}</span>
        ${isCollapsed ? `<span class="ws-at-folder-cnt">${subCount}</span>` : ""}
      </div>`;
    if (!isCollapsed) {
      for (const item of child.items) {
        const idx = flatOut.length;
        flatOut.push(item);
        const itemPad = 30 + depth * 14;
        html += `
          <button type="button" class="ws-at-item ${idx === W.mentionFocusIdx ? "focused" : ""}" data-at-idx="${idx}" style="padding-left:${itemPad}px;">
            <span class="ws-sp-ico">${SVG_CHAT}</span>
            <span class="ws-at-item-title">${escHtml(item.title || "Untitled")}</span>
          </button>`;
      }
      html += renderMentionTreeNodes(hostId, child, depth + 1, fullPath, flatOut, forceExpand);
    }
  }
  return html;
}

function insertMentionSelection(target: BridgeTargetItem): void {
  const ta = elById("promptInput") as HTMLTextAreaElement | null;
  if (!ta) return;
  const token = formatMentionToken(target);
  W.mentionMap.set(token, target);

  const curVal = ta.value;
  const caret = ta.selectionStart ?? curVal.length;
  const start = W.mentionStartIdx >= 0 ? W.mentionStartIdx : curVal.lastIndexOf("@", caret);
  if (start >= 0) {
    const before = curVal.slice(0, start);
    const after = curVal.slice(caret);
    const inserted = `${token} `;
    ta.value = before + inserted + after;
    const nextPos = before.length + inserted.length;
    ta.focus();
    ta.setSelectionRange(nextPos, nextPos);
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  }
  closeMentionPopover();
}

function renderMentionPopover(): void {
  const pop = elById("pidevMentionPop");
  const ta = elById("promptInput") as HTMLTextAreaElement | null;
  if (!pop || !ta || !W.mentionOpen) return;

  const q = W.mentionQuery.trim().toLowerCase();
  const filtered = W.bridgeTargets.filter((t) => {
    if (!q) return true;
    const segs = getRelativeFolderSegments(t).join("/").toLowerCase();
    return (
      (t.title || "").toLowerCase().includes(q) ||
      segs.includes(q) ||
      (t.hostLabel || "").toLowerCase().includes(q)
    );
  });

  // Group by host (Local first, then online remote PCs)
  const byHost = new Map<string, { label: string; latencyMs: number; items: BridgeTargetItem[] }>();
  for (const t of filtered) {
    let g = byHost.get(t.hostId);
    if (!g) {
      g = { label: t.hostLabel, latencyMs: t.latencyMs, items: [] };
      byHost.set(t.hostId, g);
    }
    g.items.push(t);
  }

  const flatItems: BridgeTargetItem[] = [];
  let bodyHtml = "";
  const sortedHosts = Array.from(byHost.entries()).sort(([a], [b]) => {
    if (a === "local") return -1;
    if (b === "local") return 1;
    return a.localeCompare(b);
  });

  for (const [hid, group] of sortedHosts) {
    const tree = buildMentionTreeForHost(group.items);
    const meta = hid === "local" ? "This PC" : `${group.latencyMs}ms`;
    bodyHtml += `
      <div class="ws-at-host-hdr">
        <span class="ws-dot ${hid === "local" ? "ok" : "remote"}"></span>
        <span>${escHtml(group.label)}</span>
        <span class="ws-at-host-meta">${escHtml(meta)}</span>
      </div>
      ${renderMentionTreeNodes(hid, tree, 0, "", flatItems, q.length > 0)}`;
  }

  if (filtered.length === 0) {
    bodyHtml = `<div class="ws-at-empty">No matching online conversations</div>`;
  } else if (flatItems.length > 0 && W.mentionFocusIdx >= flatItems.length) {
    W.mentionFocusIdx = 0;
  }

  const existingBody = pop.querySelector<HTMLElement>("#wsAtBody");
  if (!existingBody) {
    pop.innerHTML = `
      <div class="ws-at-hdr">
        <span class="ws-at-title">Mention Conversation</span>
        <div style="display:flex; align-items:center; gap:5px;">
          <button type="button" class="ws-mini-btn" id="btnMentionSyncNow" title="Sync remote PCs now">${SVG_REFRESH}</button>
          <button type="button" class="ws-pp-btn ${W.pingPongOn ? "on" : ""}" id="btnMentionPingPong" title="Toggle multi-round Ping-Pong negotiation">
            Ping-Pong: ${W.pingPongOn ? "ON" : "OFF"}
          </button>
        </div>
      </div>
      <div class="ws-at-body" id="wsAtBody">${bodyHtml}</div>
    `;

    elById("btnMentionSyncNow")?.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      triggerRefreshSpin(ev.currentTarget as HTMLElement);
      W.mentionLastFetchAt = Date.now();
      const activeConvId = W.host?.getState().activeConversationId || "";
      void localJson<{ targets: BridgeTargetItem[] }>(
        `/api/bridge/targets?excludeConversationId=${encodeURIComponent(activeConvId)}&timeoutMs=1500`
      )
        .then((res) => {
          W.bridgeTargets = res.targets || [];
          if (W.mentionOpen) renderMentionPopover();
        })
        .catch(() => undefined);
    });

    elById("btnMentionPingPong")?.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      W.pingPongOn = !W.pingPongOn;
      renderMentionPopover();
    });
  } else {
    existingBody.innerHTML = bodyHtml;
    const ppBtn = elById("btnMentionPingPong");
    if (ppBtn) {
      ppBtn.classList.toggle("on", W.pingPongOn);
      ppBtn.textContent = `Ping-Pong: ${W.pingPongOn ? "ON" : "OFF"}`;
    }
  }

  // Position cleanly above the composer box
  const composerBox = ta.closest(".composer") || ta;
  const rect = composerBox.getBoundingClientRect();
  pop.style.left = `${Math.max(8, Math.round(rect.left))}px`;
  pop.style.width = `${Math.min(440, Math.max(300, Math.round(rect.width * 0.72)))}px`;
  pop.style.bottom = `${Math.max(12, Math.round(window.innerHeight - rect.top + 8))}px`;
  pop.classList.remove("hidden");

  // Re-apply focused class accurately
  pop.querySelectorAll<HTMLButtonElement>("[data-at-idx]").forEach((btn) => {
    const idx = Number(btn.dataset.atIdx);
    btn.classList.toggle("focused", idx === W.mentionFocusIdx);
    btn.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (flatItems[idx]) insertMentionSelection(flatItems[idx]);
    });
    btn.addEventListener("mouseenter", () => {
      W.mentionFocusIdx = idx;
      pop.querySelectorAll<HTMLButtonElement>("[data-at-idx]").forEach((b) => {
        b.classList.toggle("focused", Number(b.dataset.atIdx) === idx);
      });
    });
  });

  pop.querySelectorAll<HTMLElement>("[data-at-toggle]").forEach((el) => {
    el.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const key = el.dataset.atToggle || "";
      if (!key) return;
      if (W.mentionCollapsedFolders.has(key)) W.mentionCollapsedFolders.delete(key);
      else W.mentionCollapsedFolders.add(key);
      renderMentionPopover();
    });
  });

  (pop as HTMLElement & { _flatItems?: BridgeTargetItem[] })._flatItems = flatItems;
}

function attachMentionPicker(): void {
  const ta = elById("promptInput") as HTMLTextAreaElement | null;
  if (!ta || elById("pidevMentionPop")) return;

  const pop = document.createElement("div");
  pop.id = "pidevMentionPop";
  pop.className = "ws-at-pop hidden";
  document.body.appendChild(pop);

  const checkTrigger = () => {
    const caret = ta.selectionStart ?? ta.value.length;
    const before = ta.value.slice(0, caret);
    const m = before.match(/(^|\s)@([^\s@\[\]]*)$/);
    if (!m) {
      if (W.mentionOpen) closeMentionPopover();
      return;
    }
    const atOffset = before.length - m[2].length - 1;
    const wasOpen = W.mentionOpen;
    W.mentionOpen = true;
    W.mentionStartIdx = atOffset;
    W.mentionQuery = m[2] || "";
    W.mentionFocusIdx = 0;
    renderMentionPopover();

    // Auto-sync online targets only once per minute (manual ↻ button triggers immediate 1-shot sync)
    if (W.mentionLastFetchAt === 0 || Date.now() - W.mentionLastFetchAt >= REMOTE_AUTO_SYNC_INTERVAL_MS) {
      W.mentionLastFetchAt = Date.now();
      const activeConvId = W.host?.getState().activeConversationId || "";
      void localJson<{ targets: BridgeTargetItem[] }>(
        `/api/bridge/targets?excludeConversationId=${encodeURIComponent(activeConvId)}&timeoutMs=1500`
      )
        .then((res) => {
          W.bridgeTargets = res.targets || [];
          if (W.mentionOpen) renderMentionPopover();
        })
        .catch(() => undefined);
    }
  };

  ta.addEventListener("input", checkTrigger);
  ta.addEventListener("click", checkTrigger);

  // Capture phase so Enter/Tab/Arrow keys control the mention tree before sendPrompt() fires
  ta.addEventListener(
    "keydown",
    (ev) => {
      if (!W.mentionOpen) return;
      const flatItems =
        (pop as HTMLElement & { _flatItems?: BridgeTargetItem[] })._flatItems || [];
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        closeMentionPopover();
      } else if (ev.key === "ArrowDown") {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        if (flatItems.length > 0) {
          W.mentionFocusIdx = (W.mentionFocusIdx + 1) % flatItems.length;
          renderMentionPopover();
        }
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        if (flatItems.length > 0) {
          W.mentionFocusIdx = (W.mentionFocusIdx - 1 + flatItems.length) % flatItems.length;
          renderMentionPopover();
        }
      } else if ((ev.key === "Enter" || ev.key === "Tab") && !ev.isComposing) {
        if (flatItems.length > 0 && flatItems[W.mentionFocusIdx]) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          insertMentionSelection(flatItems[W.mentionFocusIdx]);
        }
      }
    },
    true
  );

  document.addEventListener("mousedown", (ev) => {
    if (!W.mentionOpen) return;
    const t = ev.target as Node;
    if (!pop.contains(t) && t !== ta) closeMentionPopover();
  });
}

// ---------------------------------------------------------------------------
// 5. Bottom-Left Quota/Sync Popover
// ---------------------------------------------------------------------------

function injectQuotaPopoverHooks(): void {
  const pop = document.createElement("div");
  pop.id = "quotaPopover";
  pop.className = "ws-quota-pop hidden";
  document.body.appendChild(pop);

  const usageBox = elById("usageBox");

  if (usageBox) {
    usageBox.style.cursor = "pointer";
    usageBox.title = "클릭하여 기기별 통합 사용량 · 원격 호스트 · 비동기 동기화 팝오버 열기";
    usageBox.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void toggleQuotaPopover();
    });
  }

  document.addEventListener("click", (ev) => {
    if (!W.quotaPopOpen) return;
    const target = ev.target as Node;
    const openBtn = elById("btnAccOpenQuotaSync");
    if (!pop.contains(target) && !usageBox?.contains(target) && !openBtn?.contains(target)) {
      W.quotaPopOpen = false;
      pop.classList.add("hidden");
    }
  });
}

async function toggleQuotaPopover(): Promise<void> {
  const pop = elById("quotaPopover");
  if (!pop) return;
  if (W.quotaPopOpen) {
    W.quotaPopOpen = false;
    pop.classList.add("hidden");
    return;
  }
  W.quotaPopOpen = true;
  pop.classList.remove("hidden");
  pop.innerHTML = `<div style="padding:14px; font-size:12px; color:var(--muted);">통합 통계 및 동기화 상태 조회 중...</div>`;
  await refreshAndRenderQuotaPopover(false);
}

async function refreshAndRenderQuotaPopover(triggerSyncNow: boolean): Promise<void> {
  const pop = elById("quotaPopover");
  if (!pop || !W.host) return;
  const st = W.host.getState();
  const qs = new URLSearchParams({ probeHosts: "1" });
  if (st.activeConversationId) qs.set("conversationId", st.activeConversationId);
  else if (st.activeCwd) qs.set("root", st.activeCwd);

  try {
    const data = triggerSyncNow
      ? await localJson<SyncStatusPayload>("/api/sync/now", {
          method: "POST",
          body: { conversationId: st.activeConversationId, root: st.activeCwd },
        })
      : await localJson<SyncStatusPayload>(`/api/sync/status?${qs.toString()}`);

    W.syncStatus = data;
    W.remoteHosts = data.remoteHosts || [];
    renderQuotaPopoverContent(pop, data);
  } catch (err) {
    pop.innerHTML = `<div style="padding:14px; color:#dc2626;">통계 조회 오류: ${escHtml(
      (err as Error).message
    )}</div>`;
  }
}

function renderQuotaPopoverContent(pop: HTMLElement, data: SyncStatusPayload): void {
  const planText = elById("composerQuotaPlan")?.textContent || "Google AI";
  const remText = elById("composerQuotaRem")?.textContent || "--";
  const syncTime = data.lastSyncedAt
    ? new Date(data.lastSyncedAt).toLocaleTimeString()
    : "동기화 기록 없음";

  const machineRows = data.machines
    .map(
      (m) => `
      <div class="ws-q-row">
        <span><strong>${escHtml(m.machineLabel)}</strong> ${m.isLocal ? `<span class="ws-tag">현재 OS</span>` : ""}</span>
        <span style="font-family:var(--mono); font-size:11px;">오늘 ${fmtTok(m.today.totalTokens)} · 7일 ${fmtTok(m.sevenDays.totalTokens)}</span>
      </div>`
    )
    .join("");

  const hostRows =
    data.remoteHosts.length === 0
      ? `<div style="font-size:11.5px; color:var(--muted);">페어링된 원격 호스트 없음</div>`
      : data.remoteHosts
          .map(
            (h) => `
          <div class="ws-q-row">
            <span>${h.online ? "🟢" : "⚪"} ${escHtml(h.label)} (${escHtml(h.transport)})</span>
            <span>${h.online ? `${h.latencyMs ?? 0}ms` : "오프라인"}</span>
          </div>`
          )
          .join("");

  const peerBp = data.peerBlueprintForActiveRepo;
  pop.innerHTML = `
    <div class="ws-qp-hdr">
      <div>
        <strong>쿼터 · 기기별 통합 사용량 · 오프라인 우체통</strong>
        <div style="font-size:11px; color:var(--muted);">${escHtml(planText)} · ${escHtml(remText)}</div>
      </div>
      <div style="display:flex; gap:5px;">
        <button type="button" class="ws-mini-btn" id="btnQpRefreshQuota">쿼터 갱신</button>
        <button type="button" class="ws-mini-btn primary" id="btnQpSyncNow">[지금 동기화]</button>
      </div>
    </div>
    <div class="ws-qp-sec">
      <div class="ws-qp-title">전체 합산 사용량 (${data.machines.length}개 기기/OS)</div>
      <div style="font-family:var(--mono); font-size:12px; margin-bottom:4px;">
        일간: <strong>${fmtTok(data.aggregated.today.totalTokens)}</strong> tok ·
        주간(7d): <strong>${fmtTok(data.aggregated.sevenDays.totalTokens)}</strong> tok (캐시 ${fmtTok(data.aggregated.sevenDays.cacheReadTokens)})
      </div>
      ${machineRows}
    </div>
    <div class="ws-qp-sec">
      <div class="ws-qp-title" style="display:flex; justify-content:space-between;">
        <span>ONLINE REMOTE PCS</span>
      </div>
      ${hostRows}
    </div>
    ${
      peerBp
        ? `<div class="ws-qp-sec">
            <div class="ws-qp-title">타 기기 인계 도면</div>
            <div style="display:flex; justify-content:space-between; align-items:center; font-size:11.5px;">
              <span>${escHtml(peerBp.machineLabel)} (${escHtml(peerBp.branch || "main")})</span>
              <button type="button" class="ws-mini-btn" id="btnQpApplyPeerBp">불러오기</button>
            </div>
          </div>`
        : ""
    }
    <div class="ws-qp-sec">
      <div class="ws-qp-title">비동기 오프라인 우체통 (${data.dirty ? "미전송 ●" : escHtml(syncTime)})</div>
      <div style="display:flex; gap:5px;">
        <select id="wsSyncProvSel" class="sel" style="padding:4px 6px;">
          <option value="none" ${data.config.provider === "none" ? "selected" : ""}>사용 안 함</option>
          <option value="gist" ${data.config.provider === "gist" ? "selected" : ""}>GitHub Secret Gist</option>
          <option value="folder" ${data.config.provider === "folder" ? "selected" : ""}>듀얼부팅 공유 폴더</option>
        </select>
        <input type="text" id="wsSyncTargetIn" class="sel" style="flex:1; padding:4px 7px;" placeholder="${
          data.config.provider === "folder"
            ? "/mnt/shared/.pidev-sync"
            : data.config.ghCliTokenAvailable
              ? "gh auth 자동 감지됨 (선택)"
              : "GitHub Token (ghp_...)"
        }" value="${data.config.provider === "folder" ? escHtml(data.config.folderPath) : ""}" />
        <button type="button" class="ws-mini-btn" id="btnQpSaveSyncCfg">적용</button>
      </div>
      ${data.lastError ? `<div style="font-size:11px; color:#dc2626;">${escHtml(data.lastError)}</div>` : ""}
    </div>
  `;

  pop.querySelector("#btnQpSyncNow")?.addEventListener("click", async () => {
    await refreshAndRenderQuotaPopover(true);
    showNotice("동기화 완료");
  });
  pop.querySelector("#btnQpRefreshQuota")?.addEventListener("click", () => {
    if (W.host?.triggerGoogleLogin) void W.host.triggerGoogleLogin(false);
  });
  pop.querySelector("#btnQpApplyPeerBp")?.addEventListener("click", async () => {
    const st = W.host?.getState();
    try {
      await localJson("/api/sync/apply-blueprint", {
        method: "POST",
        body: { conversationId: st?.activeConversationId, root: st?.activeCwd },
      });
      showNotice("인계 도면 반영 완료");
    } catch (err) {
      showNotice((err as Error).message, true);
    }
  });
  const provSel = pop.querySelector("#wsSyncProvSel") as HTMLSelectElement | null;
  const targetIn = pop.querySelector("#wsSyncTargetIn") as HTMLInputElement | null;
  pop.querySelector("#btnQpSaveSyncCfg")?.addEventListener("click", async () => {
    const provider = provSel?.value || "none";
    const val = targetIn?.value.trim() || "";
    const body: Record<string, unknown> = { provider };
    if (provider === "folder") body.folderPath = val;
    if (provider === "gist" && val) body.gistToken = val;
    try {
      await localJson("/api/sync/config", { method: "POST", body });
      await refreshAndRenderQuotaPopover(provider !== "none");
      showNotice("동기화 설정 저장 완료");
    } catch (err) {
      showNotice((err as Error).message, true);
    }
  });
}

// ---------------------------------------------------------------------------
// 6. Styles & Lifecycle Bootstrap
// ---------------------------------------------------------------------------

const WORKSPACE_UI_CSS = `
.ws-dot { width:7px; height:7px; border-radius:50%; background:#22c55e; display:inline-block; }
.ws-dot.remote { background:#6366f1; }

.ws-hdr-icon-group { display:inline-flex; align-items:center; gap:5px; margin-left:auto; margin-right:6px; }
.ws-hdr-btn { display:inline-flex; align-items:center; justify-content:center; gap:4px; padding:4px 9px; border-radius:7px; border:1px solid var(--border); background:var(--bg-elev, #ffffff); color:var(--text-strong); font-size:11.5px; font-weight:600; cursor:pointer; white-space:nowrap; }
.ws-hdr-icon-btn { height:28px; min-width:30px; padding:0 7px; }
.ws-icon-cnt { font-size:10.5px; font-weight:700; line-height:1; }
.ws-hdr-btn:hover { border-color:var(--accent); color:var(--accent); }
.ws-hdr-btn.active { border-color:var(--accent); background:rgba(99,102,241,0.12); color:var(--accent); }
.ws-split-btn { background:var(--bg); }

.ws-mini-btn { padding:3px 8px; border-radius:6px; border:1px solid var(--border); background:var(--bg-elev, #ffffff); color:var(--text-strong); font-size:11px; cursor:pointer; white-space:nowrap; }
.ws-mini-btn.primary { background:var(--accent); border-color:var(--accent); color:#fff; font-weight:600; }
.ws-mini-btn.danger { color:#dc2626; border-color:rgba(220,38,38,0.35); }
.ws-link-btn { background:none; border:none; color:var(--accent); font-size:11px; cursor:pointer; padding:0; }

.ws-split-chat { flex:1 1 0; min-width:280px; display:flex; flex-direction:column; background:var(--bg); border-left:1px solid var(--border); height:100vh; overflow:hidden; }
.ws-split-chat.hidden { display:none !important; }
.ws-sp-view { flex:1; min-height:0; display:flex; flex-direction:column; background:var(--bg); }
.ws-sp-view.hidden { display:none !important; }
.ws-sp-frame-wrap { flex:1; min-height:0; display:flex; }
.ws-sp-frame-wrap.hidden { display:none !important; }
.ws-split-iframe { width:100%; height:100%; border:none; display:block; background:var(--bg); }
.ws-main-remote-wrap { position:absolute; inset:0; z-index:20; background:var(--bg); display:flex; }
.ws-main-remote-wrap.hidden { display:none !important; }
.ws-embed-host-tag { display:inline-flex; align-items:center; padding:2px 7px; border-radius:999px; background:rgba(99,102,241,0.14); color:#4f46e5; font-size:10.5px; font-weight:700; margin-right:6px; flex-shrink:0; }

.ws-sp-hdr { display:flex; align-items:center; gap:8px; height:42px; padding:0 12px; border-bottom:1px solid var(--border); background:var(--bg-elev, #ffffff); flex-shrink:0; }
.ws-sp-title { font-size:12.5px; font-weight:700; color:var(--text-strong); }
.ws-sp-hosts { display:flex; align-items:center; gap:5px; padding:8px 12px; border-bottom:1px solid var(--border); background:var(--bg-elev, #ffffff); overflow-x:auto; flex-shrink:0; }
.ws-sp-host-tab { display:inline-flex; align-items:center; gap:5px; padding:4px 9px; border-radius:999px; border:1px solid var(--border); background:var(--bg); color:var(--text-strong); font-size:11.5px; font-weight:600; cursor:pointer; white-space:nowrap; }
.ws-sp-host-tab:hover:not(:disabled) { border-color:var(--accent); color:var(--accent); }
.ws-sp-host-tab.active { border-color:var(--accent); background:rgba(99,102,241,0.12); color:var(--accent); }
.ws-sp-host-tab:disabled { opacity:0.48; cursor:not-allowed; }
.ws-sp-host-tab.add { border-style:dashed; color:var(--muted); }
.ws-sp-host-meta { font-size:10px; font-weight:500; color:var(--muted); font-family:var(--mono); }
.ws-dot.off { background:#94a3b8; }

.ws-sp-search-wrap { padding:8px 12px; border-bottom:1px solid var(--border); background:var(--bg); flex-shrink:0; }
.ws-sp-search { width:100%; box-sizing:border-box; height:30px; padding:0 10px; border-radius:8px; border:1px solid var(--border-strong, #cbd5e1); background:var(--bg-elev, #ffffff); color:var(--text-strong); font-size:12px; font-family:var(--sans); outline:none; }
.ws-sp-search:focus { border-color:var(--accent); }

.ws-sp-body { flex:1; min-height:0; overflow-y:auto; padding:10px 12px; display:flex; flex-direction:column; gap:14px; }
.ws-sp-empty { margin:auto; text-align:center; font-size:12.5px; color:var(--muted); padding:24px; }
.ws-sp-empty.err { color:#dc2626; }
.ws-sp-sec { display:flex; flex-direction:column; gap:6px; }
.ws-sp-sec-hdr { display:flex; align-items:center; justify-content:space-between; font-size:10.5px; font-weight:700; color:var(--subtle); letter-spacing:0.04em; padding:0 2px; }
.ws-sp-proj-group { border:1px solid var(--border); border-radius:9px; background:var(--bg-elev, #ffffff); overflow:hidden; }
.ws-sp-proj-hdr { display:flex; align-items:center; gap:6px; padding:7px 9px; background:var(--bg-panel, #f1f5fb); border-bottom:1px solid var(--border); }
.ws-sp-proj-name { font-size:12px; font-weight:700; color:var(--text-strong); flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ws-sp-new-btn { padding:2px 7px; border-radius:6px; border:1px solid var(--border-strong, #cbd5e1); background:var(--bg-elev, #ffffff); color:var(--text-strong); font-size:10.5px; font-weight:600; cursor:pointer; white-space:nowrap; }
.ws-sp-new-btn:hover { border-color:var(--accent); color:var(--accent); }
.ws-sp-proj-convs { display:flex; flex-direction:column; padding:4px; gap:2px; }
.ws-sp-item { display:flex; align-items:center; gap:7px; width:100%; text-align:left; padding:6px 8px; border:none; border-radius:7px; background:transparent; color:var(--text-strong); font-size:12px; font-family:var(--sans); cursor:pointer; }
.ws-sp-item:hover { background:var(--bg-hover, #e9effc); }
.ws-sp-ico { display:inline-flex; align-items:center; color:var(--muted); flex-shrink:0; }
@keyframes wsSpinOnce { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
.ws-spin-ico { display:inline-block; transform-origin:center; }
.ws-spin-once { animation: wsSpinOnce 0.52s cubic-bezier(0.22, 1, 0.36, 1) 1; }
.ws-sp-item-title { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:500; }
.ws-sp-item-sub { font-size:10.5px; color:var(--muted); font-family:var(--mono); max-width:120px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ws-sp-none { font-size:11.5px; color:var(--muted); padding:6px 8px; }

.ws-sb-remote-sec { margin-top:14px; padding-top:10px; border-top:1px solid var(--border); }
.ws-sb-remote-hdr { margin-bottom:4px; }
.ws-sb-remote-tree { display:flex; flex-direction:column; gap:4px; }
.ws-sbr-pc { display:flex; flex-direction:column; gap:1px; }
.ws-sbr-pc-hdr { display:flex; align-items:center; gap:5px; padding:4px 4px; border-radius:6px; font-size:11.5px; font-weight:700; color:var(--text-strong); user-select:none; cursor:grab; }
.ws-sbr-pc-hdr:active { cursor:grabbing; }
.ws-sbr-pc.dragging { opacity:0.45; }
.ws-sbr-pc.drop-before { box-shadow:0 -2px 0 0 var(--accent); }
.ws-sbr-pc.drop-after { box-shadow:0 2px 0 0 var(--accent); }
.ws-sbr-pc-hdr:hover { background:var(--bg-hover, #e9effc); }
.ws-sbr-pc-hdr.offline { opacity:0.55; }
.ws-sbr-pc-name { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; cursor:pointer; }
.ws-sbr-pc-meta { font-size:10px; font-weight:500; color:var(--muted); font-family:var(--mono); flex-shrink:0; }
.ws-sbr-folder { display:flex; align-items:center; gap:5px; padding:3px 4px; border-radius:6px; font-size:11.5px; font-weight:600; color:var(--muted); user-select:none; }
.ws-sbr-folder:hover { background:var(--bg-hover, #e9effc); }
.ws-sbr-folder-name { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; cursor:pointer; }
.ws-sbr-conv { display:flex; align-items:center; gap:6px; width:100%; text-align:left; border:none; border-radius:7px; padding:4px 6px; background:transparent; color:var(--text); font-size:12px; font-family:var(--sans); cursor:pointer; }
.ws-sbr-conv:hover { background:var(--bg-hover, #e9effc); color:var(--text-strong); }
.ws-sbr-conv.active { background:var(--bg-active, #e0e7ff); color:var(--accent-hover, #4338ca); font-weight:600; }
.ws-sbr-conv-title { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ws-sbr-body { padding:2px 0 6px 6px; border-left:1px solid var(--border); margin-left:9px; }
.ws-sbr-sec-hdr { padding-left:6px !important; }
.ws-sbr-sec-lbl { cursor:pointer; }
.ws-sbr-sec-lbl:hover { color:var(--accent); }
.ws-sbr-subhdr { display:flex; align-items:center; justify-content:space-between; padding:6px 6px 2px 14px; }
.ws-sbr-subhdr-btn { border:none; background:transparent; padding:1px 4px; border-radius:4px; font-size:10px; font-weight:700; letter-spacing:0.06em; color:var(--subtle); cursor:pointer; text-align:left; }
.ws-sbr-subhdr-btn:hover, .ws-sbr-subhdr.active .ws-sbr-subhdr-btn { color:var(--accent); background:var(--bg-hover, #e9effc); }
.ws-sbr-folder.active { background:var(--bg-hover, #e9effc); color:var(--accent); }
.ws-sbr-add-btn { opacity:0; transition:opacity 0.12s; margin-left:auto; flex-shrink:0; }
.ws-sbr-folder:hover .ws-sbr-add-btn, .ws-sbr-add-btn:focus-visible { opacity:1; }
.ws-sbr-pc-add { margin-left:4px; flex-shrink:0; }
.ws-sbr-ren-in { flex:1; min-width:0; font-size:12px; font-family:var(--sans); color:var(--text-strong); background:var(--bg-elev, #ffffff); border:1px solid var(--accent); border-radius:4px; padding:1px 5px; outline:none; }
.ws-rmv-opt { width:100%; cursor:pointer; text-align:left; font-family:var(--sans); color:var(--text-strong); }
.ws-rmv-opt:hover { border-color:var(--accent); background:var(--bg-hover, #e9effc); }
.ws-rfb-list { border:1px solid var(--border); border-radius:10px; background:var(--bg); height:270px; overflow-y:auto; padding:5px; display:flex; flex-direction:column; gap:2px; }
.ws-rfb-row { display:flex; align-items:center; gap:7px; padding:6px 8px; border-radius:7px; cursor:pointer; font-size:12.5px; color:var(--text-strong); user-select:none; }
.ws-rfb-row:hover { background:var(--bg-hover, #e9effc); }
.ws-rfb-row.selected { background:rgba(99,102,241,0.14); color:var(--accent-hover, #4338ca); font-weight:600; }
.ws-rfb-name { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ws-rfb-empty { padding:24px 12px; text-align:center; font-size:12px; color:var(--muted); }
.ws-rfb-empty.err { color:#dc2626; }
.ws-sbr-empty { font-size:11px; color:var(--muted); padding:4px 8px; }
.ws-sbr-empty.err { color:#dc2626; }

.ws-pp-btn { padding:2px 8px; border-radius:999px; border:1px solid var(--border); background:var(--bg-elev, #ffffff); color:var(--muted); font-size:11px; font-weight:700; cursor:pointer; }
.ws-pp-btn.on { background:rgba(99,102,241,0.15); border-color:#6366f1; color:#4f46e5; }

.ws-bridge-card { border:1px solid var(--border); border-radius:9px; background:var(--bg); padding:7px 10px; }
.ws-bridge-card.incoming { border-color:rgba(16,185,129,0.4); background:rgba(16,185,129,0.05); }
.ws-bridge-card.incoming .ws-br-tag { background:rgba(16,185,129,0.16); color:#047857; }
.ws-bridge-live { border:1px dashed #6366f1; border-radius:9px; background:rgba(99,102,241,0.05); padding:8px 11px; font-size:12px; }
.ws-bridge-live-hdr { display:flex; align-items:center; gap:7px; font-weight:600; color:#4f46e5; margin-bottom:4px; }
.ws-bridge-live-q { font-size:11.5px; color:var(--muted); white-space:pre-wrap; }
.ws-at-pop { position:fixed; z-index:3100; max-height:320px; background:var(--bg-elev, #ffffff); border:1px solid var(--border-strong, #cbd5e1); border-radius:12px; box-shadow:0 16px 40px rgba(15,23,42,0.18), 0 2px 8px rgba(15,23,42,0.06); display:flex; flex-direction:column; overflow:hidden; }
.ws-at-pop.hidden { display:none !important; }
.ws-at-hdr { display:flex; align-items:center; justify-content:space-between; padding:8px 11px; border-bottom:1px solid var(--border); background:var(--bg-elev, #ffffff); flex-shrink:0; }
.ws-at-title { font-size:11.5px; font-weight:700; color:var(--text-strong); }
.ws-at-body { overflow-y:auto; padding:6px; display:flex; flex-direction:column; gap:1px; }
.ws-at-host-hdr { display:flex; align-items:center; gap:6px; padding:5px 8px 3px; font-size:10.5px; font-weight:700; color:var(--subtle); text-transform:uppercase; letter-spacing:0.04em; }
.ws-at-host-meta { margin-left:auto; font-family:var(--mono); font-size:10px; font-weight:500; text-transform:none; }
.ws-at-folder { display:flex; align-items:center; gap:5px; padding:3px 8px; font-size:11.5px; font-weight:600; color:var(--muted); user-select:none; border-radius:6px; }
.ws-at-folder:hover { background:var(--bg, #f6f8fc); }
.ws-at-folder-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; cursor:pointer; flex:1; min-width:0; }
.ws-at-folder-cnt { font-size:10px; font-weight:600; color:var(--subtle); padding:0 5px; border-radius:999px; background:var(--bg-panel, #f1f5fb); }
.ws-tree-toggle { display:inline-flex; align-items:center; justify-content:center; width:18px; height:18px; padding:0; border:none; border-radius:4px; background:transparent; color:var(--muted); font-size:11px; line-height:1; cursor:pointer; flex-shrink:0; }
.ws-tree-toggle:hover { background:var(--bg-hover, #e9effc); color:var(--text-strong); }
.ws-sp-sec-toggle { display:inline-flex; align-items:center; gap:4px; border:none; background:transparent; color:var(--subtle); font-size:10.5px; font-weight:700; letter-spacing:0.04em; cursor:pointer; padding:0; }
.ws-sp-sec-toggle:hover { color:var(--text-strong); }
.ws-tree-toggle-ico { font-size:11px; width:12px; text-align:center; }
.ws-at-item { display:flex; align-items:center; gap:6px; width:100%; text-align:left; border:none; border-radius:7px; padding:5px 8px; background:transparent; color:var(--text-strong); font-size:12px; font-family:var(--sans); cursor:pointer; }
.ws-at-item:hover, .ws-at-item.focused { background:var(--bg-hover, #e9effc); color:var(--accent-hover, #4338ca); }
.ws-at-item-title { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:500; }
.ws-at-empty { padding:16px; text-align:center; font-size:12px; color:var(--muted); }
.ws-bridge-hdr { width:100%; display:flex; align-items:center; gap:7px; background:none; border:none; padding:0; cursor:pointer; text-align:left; color:var(--text-strong); font-size:12px; }
.ws-br-tag { font-size:10px; font-weight:700; padding:1px 6px; border-radius:4px; background:rgba(99,102,241,0.15); color:#4f46e5; }
.ws-br-title { font-weight:600; flex:1; }
.ws-br-status { font-size:11px; color:var(--muted); font-family:var(--mono); }
.ws-bridge-summary { font-size:12px; color:var(--text); margin-top:5px; padding-left:16px; }
.ws-bridge-details { margin-top:8px; padding-top:8px; border-top:1px dashed var(--border); display:flex; flex-direction:column; gap:6px; font-size:11.5px; }
.ws-br-round { padding:6px 8px; border-radius:6px; background:var(--bg-elev, #ffffff); border:1px solid var(--border); }
.ws-br-f { color:var(--muted); margin-top:3px; }

.ws-list-card { display:flex; justify-content:space-between; align-items:center; gap:10px; padding:8px 10px; border-radius:8px; border:1px solid var(--border); background:var(--bg); font-size:12px; }
.ws-tag { display:inline-block; padding:1px 6px; border-radius:4px; background:rgba(100,116,139,0.16); color:var(--text-strong); font-size:10px; font-weight:700; margin-left:4px; }
.ws-tag.ok { background:rgba(34,197,94,0.16); color:#15803d; }
.ws-tag.warn { background:rgba(245,158,11,0.18); color:#b45309; }

.ws-quota-pop { position:fixed; left:14px; bottom:52px; width:420px; max-width:calc(100vw - 28px); max-height:80vh; overflow-y:auto; z-index:2200; background:var(--bg-elev, #ffffff); border:1px solid var(--border); border-radius:12px; box-shadow:0 16px 40px rgba(0,0,0,0.28); padding:12px; display:flex; flex-direction:column; gap:10px; }
.ws-quota-pop.hidden { display:none !important; }
.ws-qp-hdr { display:flex; justify-content:space-between; align-items:flex-start; gap:8px; padding-bottom:8px; border-bottom:1px solid var(--border); font-size:12.5px; }
.ws-qp-sec { display:flex; flex-direction:column; gap:4px; padding-bottom:8px; border-bottom:1px solid var(--border); }
.ws-qp-sec:last-child { border-bottom:none; padding-bottom:0; }
.ws-qp-title { font-size:11px; font-weight:700; color:var(--muted); text-transform:uppercase; }
.ws-q-row { display:flex; justify-content:space-between; align-items:center; font-size:11.5px; padding:2px 0; }

.ws-toast { position:fixed; right:18px; bottom:18px; z-index:3000; padding:9px 14px; border-radius:9px; background:#1e293b; color:#f8fafc; font-size:12.5px; box-shadow:0 8px 24px rgba(0,0,0,0.25); opacity:0; pointer-events:none; transition:opacity 0.18s ease; }
.ws-toast.err { background:#991b1b; }
.ws-toast.show { opacity:1; }
`;

export function attachWorkspaceHost(host: PidevHostApi): void {
  if (W.host) return;
  W.host = host;

  const styleEl = document.createElement("style");
  styleEl.textContent = WORKSPACE_UI_CSS;
  document.head.appendChild(styleEl);

  installMultiHostFetchInterceptor();

  // If this window is an embedded split pane targeting a remote PC, route fetches to that host
  if (IS_EMBED_MODE && EMBED_HOST_ID !== "local") {
    W.activeHostId = EMBED_HOST_ID;
    W.activeHostLabel = EMBED_HOST_LABEL;
  }

  injectHeaderAndSplitChatPane();
  attachMentionPicker();
  if (!IS_EMBED_MODE) {
    injectQuotaPopoverHooks();
    void refreshSidebarRemotePcs(true);
    W.sbRemoteSyncTimer = window.setInterval(() => {
      void refreshSidebarRemotePcs(true);
    }, REMOTE_AUTO_SYNC_INTERVAL_MS);
  }

  host.es.addEventListener("workspace", () => {
    updateRefWorkspacesButton();
    if (IS_EMBED_MODE && W.activeHostId !== "local") {
      window.parent.postMessage({ type: "pidev:remote-workspace-changed", hostId: W.activeHostId }, "*");
    }
    if (!IS_EMBED_MODE && W.splitPanes.some((p) => p.mode === "picker" && p.pickerHostId === "local")) {
      void fetchHostWorkspaceForPicker("local", true);
    }
  });

  host.es.addEventListener("peers", () => {
    if (!IS_EMBED_MODE) {
      void refreshSidebarRemotePcs(true);
    }
  });

  // Show live incoming Bridge queries inside target conversation B as they happen
  host.es.addEventListener("bridge", ((ev: MessageEvent) => {
    try {
      const d = JSON.parse(ev.data) as {
        type?: string;
        conversationId?: string;
        bridgeId?: string;
        fromLabel?: string;
        round?: number;
        question?: string;
        timelineMarkdown?: string;
      };
      const activeId = host.getState().activeConversationId;
      if (!activeId || d.conversationId !== activeId) return;

      const liveKey = `${d.bridgeId || "br"}-${d.round || 1}`;
      if (d.type === "bridge_incoming_start") {
        const msgEl = host.appendMsg("assistant", "", false, [], { forceScroll: true });
        msgEl.dataset.bridgeLiveKey = liveKey;
        const bodyEl = msgEl.querySelector(".msg-body") || msgEl;
        const roundPart = d.round && d.round > 1 ? ` (R${d.round})` : "";
        bodyEl.innerHTML = `
          <div class="ws-bridge-live">
            <div class="ws-bridge-live-hdr">
              <span>⇄</span>
              <span>Query from ${escHtml(d.fromLabel || "Peer Session")} · responding${roundPart}...</span>
            </div>
            <div class="ws-bridge-live-q">${escHtml(d.question || "")}</div>
          </div>`;
        host.scrollChatToBottom(false);
      } else if (d.type === "bridge_incoming_done" && d.timelineMarkdown) {
        const existing = document.querySelector(`[data-bridge-live-key="${CSS.escape(liveKey)}"]`);
        existing?.remove();
        const cardEl = host.appendMsg("assistant", d.timelineMarkdown, true);
        decorateBridgeMessageElement(cardEl, d.timelineMarkdown);
        host.scrollChatToBottom(false);
      }
    } catch {
      // ignore malformed bridge frame
    }
  }) as EventListener);

  let lastConvId: string | null = null;
  window.setInterval(() => {
    const cur = host.getState().activeConversationId;
    if (cur !== lastConvId) {
      lastConvId = cur;
      updateRefWorkspacesButton();
    }
  }, 800);

  updateRefWorkspacesButton();
}

(window as unknown as { pidevWorkspace: unknown }).pidevWorkspace = {
  attachHost: attachWorkspaceHost,
  decorateBridgeMessageElement,
  shouldHandleBridgeComposer,
  sendBridgeFromComposer,
  openQuotaPopover: () => void toggleQuotaPopover(),
  openRemoteFolderBrowser: () => openRemoteAddProjectModal(W.activeHostId, W.activeHostLabel),
  isRemoteActive: () => W.activeHostId !== "local",
};
