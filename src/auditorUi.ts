/**
 * pidev Auditor UI (browser IIFE bundle → public/bundle/auditor-ui.js)
 *
 * Additive layer on top of public/index.html:
 *  - Composer: [engine: Gemini | Claude] + Claude-specific [model · mode · think] slots
 *  - Timeline: speaker badges, audit banner + summary card
 *  - Right pane:
 *      - Slide-in folder-scoped file tree picker (`Analyze`)
 *      - Unified `Claude` pane (inline Analysis Reports + 1:1 Claude chat in one feed)
 *        with multi-tab management (+ new, inline rename, delete, drag reorder)
 *        and unified fixer choice (Gemini vs Claude)
 *  - Left sidebar footer: symmetric Gemini + Claude account rows
 */

import type {
  AuditFinding,
  AuditReport,
  FactLocation,
  PidevStateSnapshot,
} from "./types/auditorBridge.ts";

interface PidevHost {
  getState(): {
    activeConversationId: string | null;
    viewerTabs: Array<{ id: string; type: string; fullPath?: string }>;
    viewerState: { type?: string; fullPath?: string } | null;
  };
  es: EventSource;
  appendMsg(cls: string, content: string, isMarkdown?: boolean): HTMLElement;
  renderMarkdown(text: string): string;
  openFileViewer(root: string, rel: string, full: string, opts?: { line?: number | null }): Promise<void>;
  sendGeminiMessage(text: string): void;
  scrollChatToBottom(force?: boolean): void;
  notifyCompletion?(payload: {
    conversationId?: string;
    hostId?: string;
    title?: string;
    body?: string;
    speaker?: string;
  }): void;
}

type WfTab = "file" | "hub" | "picker" | "claude";
type Engine = "gemini" | "claude";

type ClaudeFeedItem =
  | { kind: "report"; id: string; report: AuditReport }
  | { kind: "user"; id: string; text: string }
  | {
      kind: "claude";
      id: string;
      text: string;
      meta?: string;
      pending?: boolean;
      hideForward?: boolean;
      checkpointId?: string | null;
      checkpointFiles?: string[];
    };

interface ClaudeTab {
  id: string;
  title: string;
  customTitle: boolean;
  sessionId: string;
  resumed: boolean;
  items: ClaudeFeedItem[];
  contexts: { decisions: boolean; task: boolean; audit: boolean; diff: boolean; openFile: boolean };
  focusFindingId: string | null;
}

interface ClaudeTabBucket {
  activeTabId: string;
  tabs: ClaudeTab[];
}

interface ClaudeAuthInfo {
  installed: boolean;
  loggedIn: boolean;
  email: string | null;
  orgName: string | null;
  subscriptionType: string | null;
  authMethod: string | null;
  error?: string;
}

interface ClaudeUsageInfo {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

const SPEAKER_RE = /^<!--pidev:speaker=([\w-]+)(?:;audit=([\w.-]+))?-->\s*\n?/;
const TABS_STORAGE_KEY = "pidev.claudeTabs.v2";

function loadPersistedBuckets(): Map<string, ClaudeTabBucket> {
  const map = new Map<string, ClaudeTabBucket>();
  try {
    const raw = localStorage.getItem(TABS_STORAGE_KEY);
    if (!raw) return map;
    const obj = JSON.parse(raw) as Record<string, ClaudeTabBucket>;
    for (const [k, v] of Object.entries(obj || {})) {
      if (v && Array.isArray(v.tabs) && v.tabs.length > 0) {
        for (const t of v.tabs) {
          t.items = (t.items || []).filter((it) => !(it.kind === "claude" && it.pending));
        }
        map.set(k, v);
      }
    }
  } catch {
    // ignore corrupt storage
  }
  return map;
}

const S = {
  host: null as PidevHost | null,
  convId: null as string | null,
  snapshot: null as PidevStateSnapshot | null,
  claudeInstalled: false,
  claudeVersion: "" as string,
  claudeAuth: null as ClaudeAuthInfo | null,
  claudeUsage: null as ClaudeUsageInfo | null,
  ghSyncConnected: false,
  ghCliAvailable: false,
  ghSyncMachineCount: 0,
  changedFiles: [] as Array<{ path: string; status: string }>,
  scopeDir: null as string | null,
  scopeRelPrefix: "" as string,
  autoAudit: false,
  activeWf: "file" as WfTab,
  selected: new Set<string>(),
  fixer: (localStorage.getItem("pidev.fixer") === "claude" ? "claude" : "gemini") as Engine,
  engine: (localStorage.getItem("pidev.engine") === "claude" ? "claude" : "gemini") as Engine,
  analyzeEngine: (localStorage.getItem("pidev.analyzeEngine") === "gemini" ? "gemini" : "claude") as Engine,
  accountsPopOpen: false,
  enginesPopOpen: false,
  tabBuckets: loadPersistedBuckets(),
  hydratedConvs: new Set<string>(),
  renamingTabId: null as string | null,
  draggingTabId: null as string | null,
  jobs: new Map<string, { resolve: (v: Record<string, unknown>) => void }>(),
  earlyJobResults: new Map<string, Record<string, unknown>>(),
  busy: new Set<string>(),
  auditRunning: false,
  auditAutoFix: false,
  auditStartedAt: 0,
  auditProgressText: "",
  auditSteps: [] as string[],
};

const $ = (id: string): HTMLElement | null => document.getElementById(id);

function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function uuid(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function serializeBucket(v: ClaudeTabBucket): ClaudeTabBucket {
  return {
    activeTabId: v.activeTabId,
    tabs: v.tabs.slice(0, 20).map((t) => ({
      ...t,
      items: t.items.slice(-40).filter((it) => !(it.kind === "claude" && it.pending)),
    })),
  };
}

let persistTabsTimer: number | null = null;

function saveBuckets(): void {
  try {
    const out: Record<string, ClaudeTabBucket> = {};
    for (const [k, v] of S.tabBuckets.entries()) {
      out[k] = serializeBucket(v);
    }
    localStorage.setItem(TABS_STORAGE_KEY, JSON.stringify(out));
  } catch {
    // storage quota exceeded — keep in-memory state
  }
  const convId = S.convId;
  if (!convId) return;
  const bucket = S.tabBuckets.get(convId);
  if (!bucket) return;
  S.hydratedConvs.add(convId);
  if (persistTabsTimer) clearTimeout(persistTabsTimer);
  const payload = serializeBucket(bucket);
  persistTabsTimer = window.setTimeout(() => {
    persistTabsTimer = null;
    void api("/api/auditor/claude-tabs", { conversationId: convId, bucket: payload }).catch(() => {
      // ignore transient network error
    });
  }, 150);
}

function makeClaudeTab(index: number): ClaudeTab {
  return {
    id: uuid(),
    title: `Claude ${index}`,
    customTitle: false,
    sessionId: uuid(),
    resumed: false,
    items: [],
    contexts: { decisions: true, task: true, audit: true, diff: false, openFile: false },
    focusFindingId: null,
  };
}

function getBucket(convId?: string | null): ClaudeTabBucket {
  const key = convId ?? S.convId ?? "_";
  let bucket = S.tabBuckets.get(key);
  if (!bucket) {
    bucket = { activeTabId: "", tabs: [] };
    S.tabBuckets.set(key, bucket);
  }
  if (bucket.tabs.length > 0 && !bucket.tabs.some((t) => t.id === bucket!.activeTabId)) {
    bucket.activeTabId = bucket.tabs[0].id;
  }
  return bucket;
}

function activeClaudeTab(): ClaudeTab {
  const bucket = getBucket();
  if (bucket.tabs.length === 0) {
    const first = makeClaudeTab(1);
    bucket.tabs.push(first);
    bucket.activeTabId = first.id;
    saveBuckets();
  }
  return bucket.tabs.find((t) => t.id === bucket.activeTabId) || bucket.tabs[0];
}

function attachReportToActiveTab(report: AuditReport): void {
  const tab = activeClaudeTab();
  const exists = tab.items.some((it) => it.kind === "report" && it.report.id === report.id);
  if (!exists) {
    tab.items.push({ kind: "report", id: `rep-${report.id}`, report });
    tab.contexts.audit = true;
    if (!tab.customTitle) {
      const sel = report.inputs?.selectedFiles || [];
      if (sel.length === 1) {
        const base = sel[0].split("/").pop() || sel[0];
        tab.title = base;
      } else if (sel.length > 1) {
        const base = sel[0].split("/").pop() || sel[0];
        tab.title = `${base} +${sel.length - 1}`;
      }
    }
    saveBuckets();
  }
}

async function api<T = Record<string, unknown>>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, body === undefined
    ? undefined
    : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  return data;
}

async function runJob(url: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { jobId } = await api<{ jobId: string }>(url, body);
  const early = S.earlyJobResults.get(jobId);
  if (early) {
    S.earlyJobResults.delete(jobId);
    return early;
  }
  return new Promise((resolve) => S.jobs.set(jobId, { resolve }));
}

function toast(text: string, isError = false): void {
  let el = $("auditorToast");
  if (!el) {
    el = document.createElement("div");
    el.id = "auditorToast";
    el.className = "aud-toast";
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.classList.toggle("err", isError);
  el.classList.add("show");
  clearTimeout((el as HTMLElement & { _t?: number })._t);
  (el as HTMLElement & { _t?: number })._t = window.setTimeout(() => el!.classList.remove("show"), 3200);
}

// ---------------------------------------------------------------------------
// Styles — calm low-chroma slate/paper palette, guaranteed scroll
// ---------------------------------------------------------------------------

const CSS = `
/* Timeline speaker badges (restrained) */
.spk-badge{display:inline-flex;align-items:center;gap:4px;font-family:var(--sans);font-size:10.5px;font-weight:600;letter-spacing:.01em;padding:1px 7px;border-radius:999px;margin-bottom:6px;border:1px solid var(--border-strong);color:var(--muted);background:var(--bg-panel)}
.spk-gemini{color:#3730a3;background:#eef2ff;border-color:#c7d2fe}
.spk-claude{color:#334155;background:#f1f5f9;border-color:#cbd5e1}
.spk-auditor{color:#334155;background:#f1f5f9;border-color:#cbd5e1}
.msg.assistant.speaker-claude{border-left:2px solid #94a3b8;padding-left:12px}
.msg.assistant.speaker-auditor{border-left:2px solid #94a3b8;padding-left:12px}
.aud-banner{max-width:1040px;width:100%;margin:8px auto 2px;display:flex;align-items:center;gap:10px;font-family:var(--sans);font-size:11px;color:var(--muted)}
.aud-banner:before,.aud-banner:after{content:"";flex:1;border-top:1px dashed var(--border-strong)}
.aud-banner b{color:var(--text-strong);font-weight:600}
.aud-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}

/* Buttons — neutral by default, one primary accent */
.aud-btn{height:27px;padding:0 10px;border-radius:7px;border:1px solid var(--border-strong);background:#fff;color:var(--text-strong);font-family:var(--sans);font-size:11.5px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:4px;transition:background .12s,border-color .12s,color .12s;white-space:nowrap}
.aud-btn:hover:not(:disabled){border-color:#94a3b8;background:#f8fafc}
.aud-btn:disabled{opacity:.42;cursor:not-allowed}
.aud-btn.primary{background:#0f172a;color:#fff;border-color:#0f172a}
.aud-btn.primary:hover:not(:disabled){background:#1e293b;border-color:#1e293b}
.aud-btn.ghost{border-color:transparent;background:transparent;color:var(--muted)}
.aud-btn.ghost:hover:not(:disabled){background:#f1f5f9;color:var(--text-strong);border-color:transparent}
.aud-btn.danger-ghost{border-color:var(--border-strong);background:#fff;color:#64748b}
.aud-btn.danger-ghost:hover:not(:disabled){border-color:#fca5a5;color:#b91c1c;background:#fef2f2}
.aud-pending{font-size:12.5px;color:var(--muted);padding:4px 2px}
@keyframes audSpin{to{transform:rotate(360deg)}}
.aud-prog{border:1px solid var(--border);border-radius:11px;background:#fff;padding:12px 14px;display:flex;flex-direction:column;gap:8px;font-family:var(--sans)}
.aud-prog-top{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:700;color:var(--text-strong)}
.aud-prog-spin{width:13px;height:13px;border:2px solid #e2e8f0;border-top-color:#0f172a;border-radius:50%;animation:audSpin .75s linear infinite;flex-shrink:0}
.aud-prog-tag{font-size:10.5px;font-weight:700;padding:1px 7px;border-radius:999px;background:#f1f5f9;color:#334155;letter-spacing:.03em}
.aud-prog-el{margin-left:auto;font-family:var(--mono);font-size:11px;font-weight:500;color:var(--muted)}
.aud-prog-steps{display:flex;flex-direction:column;gap:4px;padding-left:2px}
.aud-prog-step{display:flex;align-items:baseline;gap:7px;font-size:12px;line-height:1.5;color:var(--muted)}
.aud-prog-step.cur{color:var(--text-strong);font-weight:500}
.aud-prog-step.done{color:var(--subtle)}
.aud-prog-ico{width:12px;text-align:center;flex-shrink:0;font-size:11px}

/* Right pane Claude tab bar (mirrors #scopeTabs) */
.wf-tabs{display:none;align-items:center;gap:6px;padding:6px 10px;border-bottom:1px solid var(--border);background:#fff;flex-shrink:0;overflow-x:auto}
.wf-tabs.show{display:flex}
.ctab{position:relative;display:inline-flex;align-items:center;gap:5px;height:27px;padding:0 8px 0 11px;border-radius:999px;border:1px solid var(--border-strong);background:var(--bg-panel);color:var(--text);font-family:var(--sans);font-size:12px;cursor:pointer;max-width:210px;white-space:nowrap;flex-shrink:0;transition:background .12s,border-color .12s,color .12s}
.ctab:hover{background:#fff;border-color:#94a3b8;color:var(--text-strong)}
.ctab.active{background:#0f172a;color:#fff;border-color:#0f172a}
.ctab.dragging{opacity:.35;border-style:dashed}
.ctab-title{overflow:hidden;text-overflow:ellipsis;font-weight:600;line-height:1.4;max-width:130px}
.ctab-input{width:110px;height:20px;border:1px solid #94a3b8;border-radius:4px;padding:0 5px;font-family:var(--sans);font-size:11.5px;font-weight:600;background:#fff;color:#0f172a;outline:none}
.ctab-act{border:none;background:transparent;color:inherit;opacity:.55;cursor:pointer;width:16px;height:16px;border-radius:4px;display:inline-grid;place-items:center;font-size:11px;padding:0;line-height:1;transition:opacity .1s,background .1s}
.ctab-act:hover{opacity:1;background:rgba(148,163,184,.25)}
.ctab.active .ctab-act:hover{background:rgba(255,255,255,.2)}
.ctab-new{display:inline-flex;align-items:center;justify-content:center;height:27px;padding:0 10px;border:1px dashed var(--border-strong);background:#fff;color:var(--muted);border-radius:999px;font-family:var(--sans);font-size:11.5px;font-weight:600;cursor:pointer;flex-shrink:0;transition:all .12s}
.ctab-new:hover{border-color:#0f172a;color:#0f172a;background:#f8fafc}
.wf-tabs-spacer{flex:1;min-width:8px}

/* Right pane container + guaranteed scrolling */
.wf-panel{flex:1 1 auto;min-height:0;display:none;flex-direction:column;overflow:hidden;background:#f8fafc}
.wf-panel.show{display:flex}
.wf-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;padding:14px 16px 20px;display:flex;flex-direction:column;gap:14px}
.wf-scroll > *{flex-shrink:0}
.wf-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 14px;border-bottom:1px solid var(--border);background:#fff;flex-shrink:0;flex-wrap:wrap}
.wf-title{font-family:var(--sans);font-size:13px;font-weight:700;color:var(--text-strong)}
.wf-sub{font-size:11px;color:var(--muted);font-weight:500;margin-left:6px}
.wf-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.wf-status{font-size:11.5px;color:var(--muted)}
.wf-empty{padding:36px 20px;text-align:center;color:var(--muted);font-size:13px;line-height:1.7}

/* Report block inside Claude feed — calm monochrome card */
.rep-card{border:1px solid var(--border);border-radius:12px;background:#fff;box-shadow:0 1px 2px rgba(15,23,42,.04);display:flex;flex-direction:column}
.rep-head{padding:10px 14px;border-bottom:1px solid var(--border);display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.rep-head-meta{font-family:var(--sans);font-size:11.5px;color:var(--muted);display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.rep-head-meta b{color:var(--text-strong);font-weight:700;font-size:12px}
.rep-body{padding:14px;display:flex;flex-direction:column;gap:14px;font-family:var(--sans);font-size:13px;line-height:1.6;color:var(--text)}
.rep-verdict{font-size:13.5px;font-weight:600;color:var(--text-strong);line-height:1.55}
.rep-summary-line{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:11.5px;color:var(--muted);margin-top:6px}
.rep-tag{display:inline-flex;align-items:center;gap:4px;font-size:11px;font-weight:600;padding:1px 7px;border-radius:5px;background:#f1f5f9;color:#334155}
.rep-tag.crit{background:#fef2f2;color:#b91c1c}
.rep-tag.warn{background:#fffbeb;color:#b45309}
.rep-note{font-size:12px;color:var(--muted);margin-top:4px;line-height:1.55}

.rep-sec-title{font-size:11px;font-weight:700;color:var(--muted);letter-spacing:.02em;margin-bottom:6px;display:flex;align-items:center;justify-content:space-between;gap:8px}
.rep-roles{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:5px}
.rep-roles li{font-size:12.5px;line-height:1.55;color:var(--text)}
.rep-conn{display:flex;flex-wrap:wrap;gap:5px;margin-top:6px}

/* Subtle neutral file pointer */
.aud-ptr{font-family:var(--mono);font-size:11px;color:#334155;background:#f1f5f9;border:1px solid #e2e8f0;border-radius:5px;padding:1px 6px;cursor:pointer;line-height:1.5;display:inline-block;transition:background .12s,border-color .12s}
.aud-ptr:hover{background:#e2e8f0;border-color:#cbd5e1;color:#0f172a}

/* Collapsible details (flow, structure, local scan) */
.rep-details{border-top:1px solid var(--border);padding-top:10px}
.rep-details summary{cursor:pointer;font-size:12px;font-weight:600;color:var(--muted);user-select:none;list-style:none;display:flex;align-items:center;gap:6px}
.rep-details summary::-webkit-details-marker{display:none}
.rep-details summary::before{content:"▸";font-size:10px;transition:transform .12s}
.rep-details[open] summary::before{transform:rotate(90deg)}
.rep-details summary:hover{color:var(--text-strong)}
.rep-details-body{margin-top:10px;display:flex;flex-direction:column;gap:10px;font-size:12px}
.aud-agreed{font-size:12px;color:var(--muted);white-space:pre-wrap;background:#f8fafc;padding:8px 10px;border-radius:7px;border:1px solid var(--border)}
.aud-flow{display:flex;flex-direction:column;gap:4px;margin:0;padding:0;list-style:none;counter-reset:fl}
.aud-flow li{counter-increment:fl;padding:6px 10px 6px 28px;border-radius:7px;background:#f8fafc;position:relative;font-size:12px;line-height:1.5}
.aud-flow li:before{content:counter(fl);position:absolute;left:9px;top:6px;font-weight:700;color:var(--muted);font-size:11px}
.aud-flow li.dev{border-left:2px solid #b45309;background:#fffdf7}
.aud-flow li .note{display:block;color:#b45309;font-size:11.5px;margin-top:2px}
.aud-struct{font-family:var(--mono);font-size:11px;line-height:1.6}
.aud-struct .add{color:#15803d}.aud-struct .rem{color:#b91c1c}.aud-struct .chg{color:#b45309}
.aud-pre{white-space:pre-wrap;font-family:var(--mono);font-size:11px;background:#f8fafc;border:1px solid var(--border);border-radius:7px;padding:8px;max-height:220px;overflow:auto;margin-top:6px}

/* Findings list — clean white rows with subtle left accent */
.rep-findings{display:flex;flex-direction:column;gap:8px;border-top:1px solid var(--border);padding-top:12px}
.aud-find{border:1px solid var(--border);border-left:3px solid #cbd5e1;border-radius:8px;padding:9px 11px;display:flex;gap:9px;align-items:flex-start;background:#fff}
.aud-find.CRITICAL{border-left-color:#dc2626}
.aud-find.WARN{border-left-color:#d97706}
.aud-find input[type="checkbox"]{margin-top:3px;cursor:pointer}
.aud-find-body{flex:1;min-width:0}
.aud-find-title{font-weight:600;color:var(--text-strong);font-size:12.5px;display:flex;align-items:baseline;gap:6px;flex-wrap:wrap}
.sev-lbl{font-size:10.5px;font-weight:700;letter-spacing:.03em;flex-shrink:0}
.sev-lbl.CRITICAL{color:#b91c1c}
.sev-lbl.WARN{color:#b45309}
.sev-lbl.NIT{color:#64748b}
.aud-find-meta{font-size:12px;color:var(--muted);margin-top:3px;line-height:1.5}
.aud-find-tools{display:flex;gap:6px;align-items:center;margin-top:6px;flex-wrap:wrap}

/* Unified fixer bar inside report card footer */
.rep-foot{padding:10px 14px;border-top:1px solid var(--border);background:#f8fafc;border-radius:0 0 12px 12px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.fixer-group{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.fixer-seg{display:inline-flex;border:1px solid var(--border-strong);border-radius:7px;background:#fff;padding:2px;gap:2px}
.fixer-opt{height:22px;padding:0 9px;border:none;border-radius:5px;background:transparent;color:var(--muted);font-family:var(--sans);font-size:11px;font-weight:600;cursor:pointer;transition:all .12s}
.fixer-opt.on{background:#0f172a;color:#fff}
.fixer-opt:disabled{opacity:.4;cursor:not-allowed}

/* Chat messages inside unified Claude feed */
.aud-chat-msg{position:relative;max-width:100%;border-radius:10px;padding:9px 13px;font-family:var(--sans);font-size:13.5px;line-height:1.6;display:flex;flex-direction:column}
.aud-chat-msg.user{align-self:flex-end;background:#eef2ff;border:1px solid #e0e7ff;color:var(--text-strong);max-width:88%}
.aud-chat-msg.user .aud-user-text{white-space:pre-wrap;word-break:break-word}
.aud-chat-msg.claude{background:#fff;border:1px solid var(--border);color:var(--text)}
.aud-chat-msg .msg-actions{position:absolute;right:8px;bottom:-12px;margin-top:0;z-index:2;opacity:0;pointer-events:none;transition:opacity .15s}
.aud-chat-msg:hover .msg-actions,.aud-chat-msg:focus-within .msg-actions,.aud-chat-msg .msg-actions.copied{opacity:1;pointer-events:auto}
.aud-chat-meta{font-size:11px;color:var(--muted);margin-top:5px}

/* Bottom unified Claude composer */
.aud-composer{border-top:1px solid var(--border);padding:8px 14px 10px;display:flex;flex-direction:column;gap:7px;flex-shrink:0;background:#fff}
.aud-focus{padding:5px 9px;border-radius:7px;background:#f1f5f9;border:1px solid #cbd5e1;font-size:11.5px;color:#334155;display:flex;justify-content:space-between;align-items:center;gap:8px}
.aud-composer textarea{width:100%;min-height:54px;max-height:28vh;border:1px solid var(--border-strong);border-radius:9px;padding:8px 10px;font-family:var(--sans);font-size:13.5px;line-height:1.55;resize:vertical;outline:none;box-sizing:border-box;color:var(--text-strong)}
.aud-composer textarea:focus{border-color:#64748b}

/* Header buttons & misc */
.aud-hdr-btns{margin-left:auto;display:flex;gap:6px}
.aud-toast{position:fixed;right:18px;bottom:18px;z-index:9999;background:#0f172a;color:#fff;padding:9px 14px;border-radius:9px;font-size:12.5px;opacity:0;transform:translateY(8px);transition:all .18s;pointer-events:none;max-width:420px}
.aud-toast.show{opacity:1;transform:none}
.aud-toast.err{background:#b91c1c}
.aud-setting{display:flex;align-items:center;gap:8px;font-size:11.5px;color:var(--muted);margin:0 0 12px}
.auth-prov-tag{font-size:9.5px;font-weight:700;padding:1px 5px;border-radius:4px;flex-shrink:0;line-height:1.35;letter-spacing:.01em}
.auth-prov-tag.gem{color:#3730a3;background:#eef2ff;border:1px solid #c7d2fe}
.auth-prov-tag.cld{color:#334155;background:#f1f5f9;border:1px solid #cbd5e1}
.auth-prov-tag.gh{color:#0f172a;background:#f1f5f9;border:1px solid #cbd5e1}
.footer-btn.auth-card{flex-direction:column;align-items:stretch;gap:3px;padding:6px 9px}
.auth-card-top{display:flex;align-items:center;gap:6px;min-width:0}
.auth-card-sub{display:flex;align-items:center;gap:4px;padding-left:14px;font-family:var(--mono);font-size:10px;color:var(--muted);line-height:1.35;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.auth-plan{font-family:var(--sans);font-size:10.5px;font-weight:700;color:var(--text-strong);flex-shrink:0}
.auth-card-sub .q-cd{color:var(--subtle);font-size:9.5px;margin-left:1px}

/* Slide-in right-pane file tree picker */
@keyframes audSlideIn{from{opacity:0;transform:translateX(20px)}to{opacity:1;transform:translateX(0)}}
#viewerPane.aud-slide-in{animation:audSlideIn .18s cubic-bezier(.16,1,.3,1)}
.aud-pick-pane{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;overflow:hidden;font-family:var(--sans);background:#fff}
.aud-pick-bar{padding:9px 14px;border-bottom:1px solid var(--border);display:flex;gap:6px;align-items:center;flex-wrap:wrap;flex-shrink:0;background:#fff}
.aud-pick-search{flex:1;min-width:140px;height:28px;border:1px solid var(--border-strong);border-radius:7px;padding:0 10px;font-size:12px;outline:none}
.aud-pick-search:focus{border-color:#64748b}
.aud-pick-tree{flex:1 1 auto;min-height:0;overflow-y:auto;padding:6px 8px;display:flex;flex-direction:column;gap:1px}
.aud-pick-tree > *{flex-shrink:0}
.aud-pick-dir{font-size:12px;font-weight:600;color:var(--text-strong);padding:4px 8px;display:flex;align-items:center;gap:5px;border-radius:6px;cursor:pointer;user-select:none}
.aud-pick-dir:hover{background:#f1f5f9}
.aud-pick-chev{width:14px;display:inline-flex;align-items:center;justify-content:center;color:var(--muted);font-size:11px;flex-shrink:0}
.aud-pick-ico{width:14px;height:14px;display:inline-flex;align-items:center;justify-content:center;color:var(--muted);flex-shrink:0}
.aud-pick-cnt{margin-left:auto;font-size:10.5px;font-weight:500;color:var(--subtle)}
.aud-pick-file{display:flex;align-items:center;gap:6px;padding:4px 8px;border-radius:6px;font-size:12px;color:var(--text-strong);cursor:pointer;user-select:none}
.aud-pick-file:hover{background:#f8fafc}
.aud-pick-file .fpath{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--sans);font-size:12px}
.aud-pick-preview{opacity:0;border:none;background:transparent;color:var(--muted);cursor:pointer;font-size:11px;padding:1px 5px;border-radius:5px;flex-shrink:0;transition:opacity .12s,background .12s,color .12s}
.aud-pick-file:hover .aud-pick-preview{opacity:1}
.aud-pick-preview:hover{background:#e2e8f0;color:#0f172a}
.aud-pick-mod{font-size:10px;font-weight:600;padding:0 6px;border-radius:4px;background:#f1f5f9;color:#475569;border:1px solid #cbd5e1;flex-shrink:0}
.aud-pick-foot{padding:10px 14px;border-top:1px solid var(--border);display:flex;justify-content:space-between;align-items:center;gap:8px;background:#fff;flex-shrink:0;flex-wrap:wrap}

/* Sidebar AI Engines & Accounts Popups (opaque elevated cards) */
.sb-menu-btn{justify-content:space-between;gap:6px;padding:6px 9px}
.sb-menu-left{display:flex;align-items:center;gap:7px;min-width:0;overflow:hidden}
.sb-menu-title{font-size:11.5px;font-weight:600;color:var(--text-strong);white-space:nowrap}
.sb-menu-right{display:flex;align-items:center;gap:7px;min-width:0;margin-left:auto}
.sb-chev-wrap{display:inline-flex;align-items:center;justify-content:center;color:var(--muted);flex-shrink:0;transition:transform .16s ease}
.sb-chev-wrap.open{transform:rotate(180deg)}
.sb-prov-icons{display:inline-flex;align-items:center;gap:6px}
.sb-prov-ico{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;transition:opacity .15s,color .15s,filter .15s}
.sb-prov-ico.inactive{color:#cbd5e1;opacity:.6;filter:grayscale(1)}
.sb-prov-ico.gem.inactive path{fill:#cbd5e1 !important}
.sb-prov-ico.gh.active{color:#0f172a;opacity:1;filter:none}
.sb-prov-ico.gem.active{color:#4f46e5;opacity:1;filter:none}
.sb-prov-ico.cld.active{color:#d97757;opacity:1;filter:none}
.gh-modal-btn{height:32px;min-width:92px;padding:0 14px !important;font-size:12px !important;font-weight:600 !important;border-radius:8px !important;display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box}
.sb-pop{position:fixed;left:10px;bottom:56px;width:280px;max-width:calc(100vw - 20px);z-index:2150;background:var(--bg-elev,#ffffff);border:1px solid var(--border-strong,#cbd5e1);border-radius:12px;box-shadow:0 14px 36px rgba(15,23,42,0.16),0 2px 8px rgba(15,23,42,0.06);padding:11px;display:flex;flex-direction:column;gap:8px;isolation:isolate}
.sb-pop.hidden{display:none !important}
.sb-pop-hdr{display:flex;align-items:center;justify-content:space-between;padding-bottom:7px;border-bottom:1px solid var(--border)}
.sb-pop-title{font-size:12px;font-weight:700;color:var(--text-strong)}
.sb-pop-sub{font-size:10px;font-weight:600;color:var(--subtle);text-transform:uppercase;letter-spacing:.03em}
.sb-engine-list{display:flex;flex-direction:column;gap:7px}
.sb-engine-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 6px;border-radius:8px;background:var(--bg,#f6f8fc);border:1px solid var(--border)}
.sb-engine-lbl{font-size:11.5px;font-weight:600;color:var(--text-strong);padding-left:2px}
.sb-engine-sel{height:26px;min-width:112px;padding:0 8px;border:1px solid var(--border-strong,#cbd5e1);border-radius:6px;background:var(--bg-elev,#ffffff);color:var(--text-strong);font-size:11.5px;font-weight:600;font-family:var(--sans);cursor:pointer;outline:none}
.sb-engine-sel:focus{border-color:var(--accent)}
.sb-acc-list{display:flex;flex-direction:column;gap:6px}
.sb-acc-list .auth-row{width:100%}
.sb-acc-list .footer-btn.auth-card{background:var(--bg,#f6f8fc);border-color:var(--border)}
.sb-acc-list .footer-btn.auth-card:hover{background:var(--bg-hover,#e9effc);border-color:var(--border-strong)}
.sb-pop-foot{display:flex;align-items:center;justify-content:flex-end;padding-top:7px;border-top:1px solid var(--border)}
.sb-acc-link{background:none;border:none;color:var(--accent);font-size:11px;font-weight:600;cursor:pointer;padding:2px 0}
.sb-acc-link:hover{text-decoration:underline}
`;

// ---------------------------------------------------------------------------
// Timeline speaker decoration
// ---------------------------------------------------------------------------

function extractSpeaker(content: string): { speaker: string; auditId: string | null; body: string } | null {
  const m = String(content || "").match(SPEAKER_RE);
  if (!m) return null;
  return { speaker: m[1], auditId: m[2] || null, body: content.slice(m[0].length) };
}

function speakerLabel(speaker: string): { cls: string; text: string } {
  if (speaker === "claude") return { cls: "spk-claude", text: "Claude" };
  if (speaker === "auditor") return { cls: "spk-auditor", text: "Auditor · Gemini 분리 스트림" };
  return { cls: "spk-gemini", text: "Gemini" };
}

function buildBanner(): HTMLElement {
  const b = document.createElement("div");
  b.className = "aud-banner";
  b.innerHTML = `<span><b>Claude Analyze</b> (독립 분석)</span>`;
  return b;
}

function decorateMessage(div: HTMLElement, info: { speaker: string; auditId: string | null } | null): void {
  const speaker = info?.speaker || "gemini";
  const lbl = speakerLabel(speaker);
  div.classList.add(`speaker-${speaker}`);
  if (!div.querySelector(":scope > .spk-badge")) {
    const badge = document.createElement("div");
    badge.className = `spk-badge ${lbl.cls}`;
    badge.textContent = lbl.text;
    const body = div.querySelector(":scope > .msg-body");
    div.insertBefore(badge, body || div.firstChild);
  }
  if (info?.auditId) {
    const prev = div.previousElementSibling;
    if (!prev || !prev.classList.contains("aud-banner")) {
      div.parentElement?.insertBefore(buildBanner(), div);
    }
    const bar = document.createElement("div");
    bar.className = "aud-actions";
    bar.innerHTML = `<button type="button" class="aud-btn" data-aud="open">@Claude</button>`;
    bar.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("button")) {
        e.stopPropagation();
        openWf("claude");
      }
    });
    div.appendChild(bar);
  }
}

// ---------------------------------------------------------------------------
// Composer: [engine] + Claude [model · mode · think]
// ---------------------------------------------------------------------------

function makeField(label: string, id: string, options: Array<[string, string]>, title: string): HTMLLabelElement {
  const lab = document.createElement("label");
  lab.className = "sel-field";
  lab.title = title;
  lab.innerHTML = `<span class="sel-k">${esc(label)}</span><select class="sel" id="${id}">${options
    .map(([v, t]) => `<option value="${v}">${esc(t)}</option>`)
    .join("")}</select>`;
  return lab;
}

function injectComposer(): void {
  const left = document.querySelector(".composer-left");
  const modelSel = $("modelSelect");
  if (!left || !modelSel || $("claudeModelSelect")) return;

  const thinkField = $("thinkingSelect")?.closest(".sel-field");
  const cModel = makeField("model", "claudeModelSelect", [["auto", "Auto"], ["sonnet", "Sonnet"], ["opus", "Opus"], ["haiku", "Haiku"]], "Claude 모델");
  const cMode = makeField("mode", "claudeModeSelect", [["auto", "Auto"], ["audit", "Audit"], ["edit", "Edit"]], "Claude 모드");
  const cThink = makeField("think", "claudeThinkSelect", [["auto", "Auto"], ["off", "Off"], ["low", "Low"], ["medium", "Medium"], ["high", "High"]], "Claude 생각 깊이");
  for (const f of [cModel, cMode, cThink]) {
    f.classList.add("claude-slot");
    f.style.display = "none";
  }
  thinkField?.after(cModel);
  cModel.after(cMode);
  cMode.after(cThink);

  for (const id of ["claudeModelSelect", "claudeModeSelect", "claudeThinkSelect"]) {
    const sel = $(id) as HTMLSelectElement;
    sel.value = localStorage.getItem(`pidev.${id}`) || "auto";
    sel.addEventListener("change", () => localStorage.setItem(`pidev.${id}`, sel.value));
  }
  applyEngine();
}

function applyEngine(): void {
  if (!S.claudeInstalled && S.engine === "claude") S.engine = "gemini";
  if (!S.claudeInstalled && S.analyzeEngine === "claude") S.analyzeEngine = "gemini";
  if (!S.claudeInstalled && S.fixer === "claude") S.fixer = "gemini";

  const chatSel = $("sbChatEngineSelect") as HTMLSelectElement | null;
  if (chatSel) {
    const claudeOpt = chatSel.querySelector('option[value="claude"]') as HTMLOptionElement | null;
    if (claudeOpt) claudeOpt.disabled = !S.claudeInstalled;
    chatSel.title = S.claudeInstalled
      ? `일반 대화 엔진 (Claude ${S.claudeVersion} 사용 가능)`
      : "Claude Code CLI 미설치 — Gemini만 사용 가능";
    chatSel.value = S.engine;
  }

  const analyzeSel = $("sbAnalyzeEngineSelect") as HTMLSelectElement | null;
  if (analyzeSel) {
    const claudeOpt = analyzeSel.querySelector('option[value="claude"]') as HTMLOptionElement | null;
    if (claudeOpt) claudeOpt.disabled = !S.claudeInstalled;
    analyzeSel.title = S.claudeInstalled
      ? `Analyze engine (Claude ${S.claudeVersion} / Gemini)`
      : "Claude CLI not installed — using Gemini isolated stream";
    analyzeSel.value = S.analyzeEngine;
  }

  const isClaude = S.engine === "claude";
  for (const id of ["modelSelect", "gearSelect", "thinkingSelect"]) {
    const f = $(id)?.closest(".sel-field") as HTMLElement | null;
    if (f) f.style.display = isClaude ? "none" : "";
  }
  document.querySelectorAll<HTMLElement>(".claude-slot").forEach((f) => (f.style.display = isClaude ? "" : "none"));
}

function claudeSlots(): { model: string; mode: string; thinking: string } {
  return {
    model: ($("claudeModelSelect") as HTMLSelectElement | null)?.value || "auto",
    mode: ($("claudeModeSelect") as HTMLSelectElement | null)?.value || "auto",
    thinking: ($("claudeThinkSelect") as HTMLSelectElement | null)?.value || "auto",
  };
}

function shouldHandleComposer(msg: string): boolean {
  return /^@claude\b/i.test(msg.trim()) || (S.engine === "claude" && S.claudeInstalled);
}

async function sendFromComposer(msg: string, attachments: Array<{ fullPath?: string; name?: string }> = []): Promise<void> {
  const host = S.host;
  if (!host) return;
  const convId = host.getState().activeConversationId;
  if (!convId) {
    host.appendMsg("sys", "[warn] 먼저 좌측에서 폴더나 대화를 선택하세요.");
    return;
  }
  const explicit = /^@claude\b/i.test(msg.trim());
  let text = msg.trim().replace(/^@claude\b\s*/i, "");
  const paths = attachments.map((a) => a.fullPath).filter(Boolean);
  if (paths.length) text += `\n\n첨부 파일 경로:\n${paths.map((p) => `- ${p}`).join("\n")}`;
  if (!text) return;
  host.appendMsg("user", explicit ? msg.trim() : `@claude ${msg.trim()}`);
  const pending = host.appendMsg("assistant", "<!--pidev:speaker=claude-->\n", true);
  const body = pending.querySelector(".msg-body");
  if (body) body.innerHTML = `<div class="aud-pending">Claude 응답 생성 중...</div>`;
  const slots = S.engine === "claude" ? claudeSlots() : { model: "auto", mode: "auto", thinking: "auto" };
  try {
    const r = await runJob("/api/auditor/claude-chat", {
      conversationId: convId,
      message: text,
      target: "timeline",
      contexts: { decisions: true, task: true },
      ...slots,
    });
    if (!r.ok) throw new Error(String(r.error || "Claude 호출 실패"));
    const finalText = String(r.text || "");
    pending.dataset.rawMd = finalText;
    if (body) body.innerHTML = host.renderMarkdown(finalText);
    if (r.engine !== "claude") {
      pending.classList.remove("speaker-claude");
      pending.classList.add("speaker-auditor");
      const b = pending.querySelector(".spk-badge");
      if (b) {
        b.className = "spk-badge spk-auditor";
        b.textContent = "Auditor · Gemini 분리 스트림";
      }
    }
    if (r.checkpointId) toast("Claude 수정 완료 — 수정 전 체크포인트 저장됨");
    host.scrollChatToBottom(false);
    host.notifyCompletion?.({
      conversationId: convId,
      speaker: r.engine === "claude" ? "Claude" : "Auditor",
      body: finalText,
    });
    void refreshState();
  } catch (e) {
    if (body) body.innerHTML = `<div class="aud-pending" style="color:var(--err)">오류: ${esc((e as Error).message)}</div>`;
  }
}

// ---------------------------------------------------------------------------
// Right pane: Unified Claude Window + Slide-in Analyze File Tree Picker
// ---------------------------------------------------------------------------

function injectWorkflowPane(): void {
  const pane = $("viewerPane");
  if (!pane || $("wfTabs")) return;
  const tabs = document.createElement("div");
  tabs.className = "wf-tabs";
  tabs.id = "wfTabs";
  pane.insertBefore(tabs, pane.firstChild);

  const panel = document.createElement("div");
  panel.className = "wf-panel";
  panel.id = "wfPanel";
  pane.appendChild(panel);

  const hdr = document.querySelector(".center-hdr");
  if (hdr && !$("audHdrBtns")) {
    const g = document.createElement("div");
    g.className = "aud-hdr-btns";
    g.id = "audHdrBtns";
    g.innerHTML = `<button type="button" class="aud-btn primary" id="btnHdrAudit" title="Analyze 허브 열기 (대화 선택 · 새 대화 · 검토할 파일 선택)">Analyze</button>`;
    hdr.appendChild(g);
    $("btnHdrAudit")?.addEventListener("click", () => {
      if (!S.convId) {
        toast("먼저 좌측에서 프로젝트 폴더 대화를 선택하세요.", true);
        return;
      }
      openWf("hub");
    });
  }
  syncHeaderButtons();
}

function closeWorkflowPane(): void {
  const host = S.host;
  if (host && host.getState().viewerTabs.length > 0) {
    openWf("file");
  } else {
    $("btnVpClose")?.click();
  }
}

function syncHeaderButtons(): void {
  const btnAudit = $("btnHdrAudit") as HTMLButtonElement | null;
  if (btnAudit) {
    btnAudit.disabled = S.auditRunning || !S.convId;
    btnAudit.textContent = S.auditRunning ? "Analyzing..." : "Analyze";
  }
}

function setFileViewVisible(visible: boolean): void {
  for (const sel of ["#viewerTabs", "#viewerPane > .vp-hdr", "#vpBody"]) {
    const el = document.querySelector<HTMLElement>(sel);
    if (el) el.style.display = visible ? "" : "none";
  }
}

function openWf(tab: WfTab | "report" | "chat" | "blueprint"): void {
  const normalized: WfTab =
    tab === "file" ? "file" : tab === "hub" ? "hub" : tab === "picker" ? "picker" : "claude";
  S.activeWf = normalized;
  const pane = $("viewerPane");
  if (!pane) return;
  const wasHidden = pane.classList.contains("hidden");
  pane.classList.remove("hidden");
  $("resizerViewer")?.classList.remove("hidden");
  if (wasHidden) {
    pane.classList.remove("aud-slide-in");
    void pane.offsetWidth;
    pane.classList.add("aud-slide-in");
  }
  const wfTabs = $("wfTabs")!;
  const panel = $("wfPanel")!;
  if (normalized === "file") {
    wfTabs.classList.remove("show");
    panel.classList.remove("show");
    setFileViewVisible(true);
    return;
  }
  setFileViewVisible(false);
  panel.classList.add("show");
  if (normalized === "claude") {
    wfTabs.classList.add("show");
    renderClaudeTabBar();
    renderClaudePane();
  } else if (normalized === "hub") {
    wfTabs.classList.remove("show");
    renderAnalyzeHub();
  } else {
    wfTabs.classList.remove("show");
    syncHeaderButtons();
  }
}

function renderPanel(): void {
  syncHeaderButtons();
  if (S.activeWf === "claude") {
    renderClaudeTabBar();
    renderClaudePane();
  } else if (S.activeWf === "hub") {
    renderAnalyzeHub();
  }
}

function openClaudeContextMenu(tab: ClaudeTab, clientX: number, clientY: number): void {
  const menu = $("tabContextMenu");
  if (!menu) return;
  menu.innerHTML = `
    <button type="button" class="ctx-item" data-act="ren">이름 바꾸기</button>
    <div class="ctx-sep"></div>
    <button type="button" class="ctx-item danger" data-act="del">삭제</button>
  `;
  const close = (): void => {
    menu.classList.remove("open");
    menu.innerHTML = "";
  };
  menu.querySelector<HTMLElement>("[data-act='ren']")?.addEventListener("click", () => {
    close();
    S.renamingTabId = tab.id;
    if (S.activeWf === "hub") renderAnalyzeHub();
    else renderClaudeTabBar();
  });
  menu.querySelector<HTMLElement>("[data-act='del']")?.addEventListener("click", () => {
    close();
    deleteClaudeTab(tab.id);
  });
  const left = Math.min(window.innerWidth - 170, Math.max(8, clientX));
  const top = Math.min(window.innerHeight - 110, Math.max(8, clientY));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.classList.add("open");
}

let pendingNewClaudeModalOpts: { selectedFiles?: string[] } | null = null;

function openNewClaudeTabModal(opts: { selectedFiles?: string[] } = {}): void {
  pendingNewClaudeModalOpts = opts;
  let modal = $("claudeNewTabModal");
  if (!modal) {
    modal = document.createElement("div");
    modal.className = "modal-backdrop";
    modal.id = "claudeNewTabModal";
    modal.innerHTML = `
      <div class="modal" style="width:440px;">
        <div class="modal-hdr">
          <h3 id="claudeNewModalTitle">NEW CLAUDE CONVERSATION</h3>
          <button type="button" class="icon-btn" id="btnCloseClaudeNewModal">×</button>
        </div>
        <div id="claudeNewScopeBadge" class="modal-scope-pill"></div>
        <input type="text" class="modal-input" id="claudeNewTitleInput" placeholder="대화 이름을 입력하세요 (비워두면 기본 이름 사용)" autocomplete="off" />
        <label id="claudeNewAutoFixWrap" style="display:none;align-items:flex-start;gap:8px;margin:4px 0 14px;font-size:12.5px;color:var(--text-strong);cursor:pointer;user-select:none;">
          <input type="checkbox" id="chkAnalyzeAutoFix" style="margin-top:3px;flex-shrink:0;" />
          <span style="display:flex;flex-direction:column;gap:2px;line-height:1.4;">
            <b>Auto Fix</b>
            <span style="color:var(--muted);font-size:11.5px;font-weight:400;">Claude 지적을 설계 범위 내에서 Gemini가 자동 수정 후 요약</span>
          </span>
        </label>
        <div class="modal-footer">
          <button type="button" class="cli-btn" id="btnCancelClaudeNew">취소</button>
          <button type="button" class="cli-btn primary" id="btnConfirmClaudeNew">시작하기</button>
        </div>
      </div>`;
    document.body.appendChild(modal);

    const close = (): void => {
      pendingNewClaudeModalOpts = null;
      modal!.classList.remove("open");
    };
    const confirmCreate = (): void => {
      const inp = $("claudeNewTitleInput") as HTMLInputElement | null;
      const custom = inp?.value.trim() || "";
      const curOpts = pendingNewClaudeModalOpts || {};
      close();
      const bucket = getBucket();
      const nt = makeClaudeTab(bucket.tabs.length + 1);
      if (custom) {
        nt.title = custom;
        nt.customTitle = true;
      } else if (curOpts.selectedFiles && curOpts.selectedFiles.length > 0) {
        const base = curOpts.selectedFiles[0].split("/").pop() || curOpts.selectedFiles[0];
        nt.title = curOpts.selectedFiles.length > 1 ? `${base} +${curOpts.selectedFiles.length - 1}` : base;
      }
      bucket.tabs.push(nt);
      bucket.activeTabId = nt.id;
      saveBuckets();
      openWf("claude");
      if (curOpts.selectedFiles !== undefined) {
        const autoFix = Boolean(($("chkAnalyzeAutoFix") as HTMLInputElement | null)?.checked);
        localStorage.setItem("pidev.analyzeAutoFix", autoFix ? "1" : "0");
        void startAudit({ selectedFiles: curOpts.selectedFiles, autoFix });
      } else {
        ($("audChatInput") as HTMLTextAreaElement | null)?.focus();
      }
    };

    modal.addEventListener("click", (e) => {
      if (e.target === modal) close();
    });
    $("btnCloseClaudeNewModal")?.addEventListener("click", close);
    $("btnCancelClaudeNew")?.addEventListener("click", close);
    $("btnConfirmClaudeNew")?.addEventListener("click", confirmCreate);
    $("claudeNewTitleInput")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        confirmCreate();
      } else if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    });
  }

  const scopeDir = S.scopeDir || S.snapshot?.workspaceRoot || "";
  const scopeLabel = scopeDir ? (scopeDir.split("/").filter(Boolean).pop() || scopeDir) : "Claude";
  const isAnalyze = opts.selectedFiles !== undefined;
  const hdr = $("claudeNewModalTitle");
  if (hdr) hdr.textContent = isAnalyze ? "NEW ANALYZE CONVERSATION" : "NEW CLAUDE CONVERSATION";
  const badge = $("claudeNewScopeBadge");
  if (badge) {
    badge.textContent =
      isAnalyze && opts.selectedFiles!.length > 0
        ? `folder: ${scopeLabel} · ${opts.selectedFiles!.length}개 파일`
        : `folder: ${scopeLabel}`;
  }
  const confirmBtn = $("btnConfirmClaudeNew");
  if (confirmBtn) confirmBtn.textContent = isAnalyze ? "Analyze 시작" : "시작하기";
  const afWrap = $("claudeNewAutoFixWrap");
  const afChk = $("chkAnalyzeAutoFix") as HTMLInputElement | null;
  if (afWrap) afWrap.style.display = isAnalyze ? "flex" : "none";
  if (afChk) afChk.checked = localStorage.getItem("pidev.analyzeAutoFix") !== "0";
  const inp = $("claudeNewTitleInput") as HTMLInputElement | null;
  if (inp) inp.value = "";
  modal.classList.add("open");
  setTimeout(() => inp?.focus(), 20);
}

function renderAnalyzeHub(): void {
  const panel = $("wfPanel")!;
  if (!S.convId) {
    panel.innerHTML = noWorkspaceHtml();
    return;
  }
  const scopeDir = S.scopeDir || S.snapshot?.workspaceRoot || "";
  const scopeLabel = scopeDir ? (scopeDir.split("/").filter(Boolean).pop() || scopeDir) : "Analyze";
  const bucket = getBucket();
  const existing = bucket.tabs;
  const chatSvg = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M2.5 3.5a1.5 1.5 0 0 1 1.5-1.5h8a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5H6.5L3.5 13.5V11H4a1.5 1.5 0 0 1-1.5-1.5v-6Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>`;

  const engLabel = S.analyzeEngine === "gemini" ? "Gemini" : "Claude";
  const desc =
    existing.length > 0
      ? `기존 대화(${existing.length}개)를 선택하거나 새 대화를 생성하고, 검토할 파일을 선택해 ${engLabel} 분석을 시작할 수 있습니다.`
      : `새 대화를 생성하거나 검토할 파일을 선택해 ${engLabel} 분석을 시작할 수 있습니다.`;

  panel.innerHTML = `
    <div class="wf-head" style="justify-content:flex-end;border-bottom:none;background:transparent;padding:8px 12px 0">
      <button type="button" class="icon-btn" id="btnHubCloseX" title="닫기">×</button>
    </div>
    <div class="wf-scroll" style="background:var(--bg)">
      <div class="empty-state">
        <h2>${esc(scopeLabel)}</h2>
        ${scopeDir ? `<div class="scope-hub-path" title="${esc(scopeDir)}">${esc(scopeDir)}</div>` : ""}
        <div>${esc(desc)}</div>
        <div id="audHubListWrap"></div>
        <div class="empty-actions">
          <button type="button" class="cli-btn primary" id="btnHubNewChat">+ 새 대화 생성</button>
          <button type="button" class="cli-btn" id="btnHubPickFiles">검토할 파일 선택</button>
        </div>
      </div>
    </div>`;

  const wrap = $("audHubListWrap");
  if (wrap && existing.length > 0) {
    const listEl = document.createElement("div");
    listEl.className = "scope-hub-list";
    for (const t of existing) {
      if (S.renamingTabId === t.id) {
        const row = document.createElement("div");
        row.className = "scope-hub-item";
        row.innerHTML = `<span class="tree-ico">${chatSvg}</span>`;
        const inp = document.createElement("input");
        inp.type = "text";
        inp.value = t.title;
        inp.style.cssText =
          "flex:1;min-width:0;height:24px;border:1px solid var(--accent);border-radius:6px;padding:0 8px;font-family:var(--sans);font-size:13px;font-weight:500;background:#fff;color:var(--text-strong);outline:none;";
        let done = false;
        const commit = (save: boolean): void => {
          if (done) return;
          done = true;
          if (save) {
            const next = inp.value.trim();
            if (next) {
              t.title = next;
              t.customTitle = true;
              saveBuckets();
            }
          }
          S.renamingTabId = null;
          renderAnalyzeHub();
        };
        inp.addEventListener("keydown", (e) => {
          if (e.key === "Enter") { e.preventDefault(); commit(true); }
          else if (e.key === "Escape") { e.preventDefault(); commit(false); }
        });
        inp.addEventListener("blur", () => commit(true));
        row.appendChild(inp);
        listEl.appendChild(row);
        setTimeout(() => { inp.focus(); inp.select(); }, 0);
        continue;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "scope-hub-item";
      btn.innerHTML = `
        <span class="tree-ico">${chatSvg}</span>
        <span class="scope-hub-item-title">${esc(t.title)}</span>
        <span class="scope-hub-item-arrow">→</span>`;
      btn.addEventListener("click", () => {
        bucket.activeTabId = t.id;
        saveBuckets();
        openWf("claude");
      });
      btn.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        openClaudeContextMenu(t, e.clientX, e.clientY);
      });
      listEl.appendChild(btn);
    }
    wrap.appendChild(listEl);
  }

  $("btnHubCloseX")?.addEventListener("click", closeWorkflowPane);
  $("btnHubNewChat")?.addEventListener("click", () => openNewClaudeTabModal());
  $("btnHubPickFiles")?.addEventListener("click", () => void openAuditPickerModal());
}

function noWorkspaceHtml(): string {
  return `<div class="wf-empty">이 대화는 프로젝트 폴더에 연결되어 있지 않습니다.<br/>좌측 탐색기에서 프로젝트 폴더를 선택한 대화에서 사용할 수 있습니다.</div>`;
}

// ---------------------------------------------------------------------------
// Claude multi-tab bar (+ new, inline rename, delete, drag reorder)
// ---------------------------------------------------------------------------

function renderClaudeTabBar(): void {
  const bar = $("wfTabs");
  if (!bar) return;
  const bucket = getBucket();
  bar.innerHTML = "";

  for (const tab of bucket.tabs) {
    const el = document.createElement("div");
    el.className = `ctab${tab.id === bucket.activeTabId ? " active" : ""}`;
    el.dataset.ctab = tab.id;
    el.draggable = S.renamingTabId !== tab.id;

    if (S.renamingTabId === tab.id) {
      const inp = document.createElement("input");
      inp.type = "text";
      inp.className = "ctab-input";
      inp.value = tab.title;
      const commit = (save: boolean): void => {
        if (S.renamingTabId !== tab.id) return;
        if (save) {
          const next = inp.value.trim();
          if (next) {
            tab.title = next;
            tab.customTitle = true;
            saveBuckets();
          }
        }
        S.renamingTabId = null;
        renderClaudeTabBar();
      };
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); commit(true); }
        else if (e.key === "Escape") { e.preventDefault(); commit(false); }
      });
      inp.addEventListener("blur", () => commit(true));
      inp.addEventListener("click", (e) => e.stopPropagation());
      el.appendChild(inp);
      setTimeout(() => { inp.focus(); inp.select(); }, 0);
    } else {
      const title = document.createElement("span");
      title.className = "ctab-title";
      title.textContent = tab.title;
      title.title = `${tab.title} (더블클릭하여 이름 변경)`;
      title.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        S.renamingTabId = tab.id;
        renderClaudeTabBar();
      });
      el.appendChild(title);

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "ctab-act";
      editBtn.title = "탭 이름 변경";
      editBtn.textContent = "✎";
      editBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        S.renamingTabId = tab.id;
        renderClaudeTabBar();
      });
      el.appendChild(editBtn);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "ctab-act";
      delBtn.title = "탭 삭제";
      delBtn.textContent = "×";
      delBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        deleteClaudeTab(tab.id);
      });
      el.appendChild(delBtn);

      el.addEventListener("click", () => {
        if (bucket.activeTabId !== tab.id) {
          bucket.activeTabId = tab.id;
          saveBuckets();
          renderClaudeTabBar();
          renderClaudePane();
        }
      });

      el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        openClaudeContextMenu(tab, e.clientX, e.clientY);
      });

      // Drag-and-drop reorder
      el.addEventListener("dragstart", () => {
        S.draggingTabId = tab.id;
        el.classList.add("dragging");
      });
      el.addEventListener("dragend", () => {
        S.draggingTabId = null;
        el.classList.remove("dragging");
      });
      el.addEventListener("dragover", (e) => {
        if (S.draggingTabId && S.draggingTabId !== tab.id) e.preventDefault();
      });
      el.addEventListener("drop", (e) => {
        e.preventDefault();
        if (!S.draggingTabId || S.draggingTabId === tab.id) return;
        const from = bucket.tabs.findIndex((t) => t.id === S.draggingTabId);
        const to = bucket.tabs.findIndex((t) => t.id === tab.id);
        if (from >= 0 && to >= 0 && from !== to) {
          const [moved] = bucket.tabs.splice(from, 1);
          bucket.tabs.splice(to, 0, moved);
          saveBuckets();
          renderClaudeTabBar();
        }
      });
    }

    bar.appendChild(el);
  }

  const addBtn = document.createElement("button");
  addBtn.type = "button";
  addBtn.className = "ctab-new";
  addBtn.textContent = "+ new";
  addBtn.title = "새 Claude 대화 탭";
  addBtn.addEventListener("click", () => openNewClaudeTabModal());
  bar.appendChild(addBtn);

  const spacer = document.createElement("div");
  spacer.className = "wf-tabs-spacer";
  bar.appendChild(spacer);

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "icon-btn";
  closeBtn.title = "Claude 창 닫기";
  closeBtn.textContent = "×";
  closeBtn.addEventListener("click", closeWorkflowPane);
  bar.appendChild(closeBtn);
}

function deleteClaudeTab(tabId: string): void {
  const bucket = getBucket();
  const idx = bucket.tabs.findIndex((t) => t.id === tabId);
  if (idx < 0) return;
  const tab = bucket.tabs[idx];
  if (tab.items.length > 0 && !confirm(`"${tab.title}" 탭을 삭제할까요?`)) return;
  bucket.tabs.splice(idx, 1);
  if (bucket.tabs.length === 0) {
    bucket.activeTabId = "";
    saveBuckets();
    openWf("hub");
    return;
  }
  if (bucket.activeTabId === tabId) {
    bucket.activeTabId = bucket.tabs[Math.max(0, idx - 1)].id;
  }
  saveBuckets();
  if (S.activeWf === "hub") {
    renderAnalyzeHub();
  } else {
    renderClaudeTabBar();
    renderClaudePane();
  }
}

// ---------------------------------------------------------------------------
// Slide-in Right-Pane File Tree Picker (`Analyze`)
// ---------------------------------------------------------------------------

async function openAuditPickerModal(): Promise<void> {
  if (!S.convId) {
    toast("먼저 좌측에서 프로젝트 폴더 대화를 선택하세요.", true);
    return;
  }
  openWf("picker");
  const panel = $("wfPanel")!;
  panel.innerHTML = `<div class="aud-pick-pane"><div class="wf-head"><div class="wf-title">Analyze — 대상 파일 선택</div></div><div class="wf-empty">파일 트리 불러오는 중...</div></div>`;

  await refreshState();
  const root = S.snapshot?.workspaceRoot;
  const scopeDir = S.scopeDir || root;
  const scopePrefix = S.scopeRelPrefix || "";
  if (!root || !scopeDir) {
    panel.innerHTML = noWorkspaceHtml();
    return;
  }
  const scopeFolderName = scopeDir.split("/").filter(Boolean).pop() || scopeDir;

  const toWsRel = (scopeRel: string): string =>
    scopePrefix ? `${scopePrefix}/${scopeRel}` : scopeRel;
  const fromWsRel = (wsRel: string): string | null => {
    if (!scopePrefix) return wsRel;
    if (wsRel === scopePrefix) return null;
    if (wsRel.startsWith(scopePrefix + "/")) return wsRel.slice(scopePrefix.length + 1);
    return null;
  };

  let allScopeFiles: string[] = [];
  try {
    const idx = await api<{ files?: Array<{ relPath: string; isTextCandidate?: boolean }> }>(
      `/api/files/index?root=${encodeURIComponent(scopeDir)}`
    );
    allScopeFiles = (idx.files || [])
      .filter((f) => f.relPath && !f.relPath.startsWith(".pidev/") && f.isTextCandidate !== false)
      .map((f) => f.relPath);
  } catch {
    allScopeFiles = [];
  }

  const changedMap = new Map<string, string>();
  for (const c of S.changedFiles) {
    if (c.status === "deleted") continue;
    const localRel = fromWsRel(c.path);
    if (!localRel || localRel.startsWith(".pidev/")) continue;
    changedMap.set(localRel, c.status);
    if (!allScopeFiles.includes(localRel)) allScopeFiles.unshift(localRel);
  }
  allScopeFiles.sort((a, b) => {
    const am = changedMap.has(a) ? 0 : 1;
    const bm = changedMap.has(b) ? 0 : 1;
    return am !== bm ? am - bm : a.localeCompare(b);
  });

  const chosen = new Set<string>();
  for (const c of changedMap.keys()) chosen.add(c);
  if (chosen.size === 0) {
    const openFull = S.host?.getState().viewerState?.fullPath || "";
    if (openFull && openFull.startsWith(scopeDir + "/")) {
      const rel = openFull.slice(scopeDir.length + 1);
      if (allScopeFiles.includes(rel)) chosen.add(rel);
    }
  }

  panel.innerHTML = `
    <div class="aud-pick-pane">
      <div class="wf-head">
        <div class="wf-title">Analyze<span class="wf-sub">${esc(scopeFolderName)}/</span></div>
        <button type="button" class="icon-btn" id="btnPickCloseX" title="닫기">×</button>
      </div>
      <div class="aud-pick-bar">
        <input type="text" class="aud-pick-search" id="audPickSearch" placeholder="파일 검색..." />
        <button type="button" class="aud-btn" id="btnPickChanged">변경 (${changedMap.size})</button>
        <button type="button" class="aud-btn" id="btnPickClear">해제</button>
      </div>
      <div class="aud-pick-tree" id="audPickTree"></div>
      <div class="aud-pick-foot">
        <span class="wf-status" id="audPickCount"></span>
        <div class="wf-row">
          <button type="button" class="aud-btn" id="btnPickCancel">닫기</button>
          <button type="button" class="aud-btn primary" id="btnPickStart">Analyze</button>
        </div>
      </div>
    </div>`;

  $("btnPickCancel")?.addEventListener("click", closeWorkflowPane);
  $("btnPickCloseX")?.addEventListener("click", closeWorkflowPane);

  interface PickerTreeNode {
    name: string;
    relPath: string;
    isDir: boolean;
    children: PickerTreeNode[];
    descendantFiles: string[];
  }

  const FOLDER_SVG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M1.5 3.5h4.3l1.4 1.5h7.3v7.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-9Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/></svg>`;
  const FILE_SVG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M4 2h5.2L12.5 5.3V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M9 2v3.5h3.5" stroke="currentColor" stroke-width="1.2"/></svg>`;

  const expandedDirs = new Set<string>([""]);
  const expandAncestors = (rel: string): void => {
    const parts = rel.split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur ? `${cur}/${parts[i]}` : parts[i];
      expandedDirs.add(cur);
    }
  };
  for (const f of chosen) expandAncestors(f);

  const buildTree = (files: string[]): PickerTreeNode => {
    const rootNode: PickerTreeNode = {
      name: scopeFolderName,
      relPath: "",
      isDir: true,
      children: [],
      descendantFiles: [],
    };
    const dirMap = new Map<string, PickerTreeNode>([["", rootNode]]);
    for (const rel of files) {
      const parts = rel.split("/").filter(Boolean);
      let parent = rootNode;
      let acc = "";
      for (let i = 0; i < parts.length - 1; i++) {
        acc = acc ? `${acc}/${parts[i]}` : parts[i];
        let dirNode = dirMap.get(acc);
        if (!dirNode) {
          dirNode = { name: parts[i], relPath: acc, isDir: true, children: [], descendantFiles: [] };
          dirMap.set(acc, dirNode);
          parent.children.push(dirNode);
        }
        parent = dirNode;
      }
      const fileName = parts[parts.length - 1] || rel;
      parent.children.push({
        name: fileName,
        relPath: rel,
        isDir: false,
        children: [],
        descendantFiles: [rel],
      });
    }
    const finalize = (node: PickerTreeNode): string[] => {
      if (!node.isDir) return [node.relPath];
      node.children.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      const all: string[] = [];
      for (const ch of node.children) all.push(...finalize(ch));
      node.descendantFiles = all;
      return all;
    };
    finalize(rootNode);
    return rootNode;
  };

  const renderTree = (query = ""): void => {
    const q = query.trim().toLowerCase();
    const filtered = q ? allScopeFiles.filter((f) => f.toLowerCase().includes(q)) : allScopeFiles;
    const treeEl = $("audPickTree")!;
    if (filtered.length === 0) {
      treeEl.innerHTML = `<div class="wf-empty">현재 폴더 하위에 일치하는 파일이 없습니다.</div>`;
      updateCount();
      return;
    }

    const rootNode = buildTree(filtered);
    const dirNodeByPath = new Map<string, PickerTreeNode>();
    const parts: string[] = [];

    const emitNode = (node: PickerTreeNode, depth: number): void => {
      if (node.isDir) {
        dirNodeByPath.set(node.relPath, node);
        const isOpen = Boolean(q) || expandedDirs.has(node.relPath);
        const total = node.descendantFiles.length;
        const checkedCount = node.descendantFiles.filter((f) => chosen.has(f)).length;
        const allChecked = total > 0 && checkedCount === total;
        const padLeft = depth * 16 + 6;
        parts.push(
          `<div class="aud-pick-dir" data-toggle-dir="${esc(node.relPath)}" style="padding-left:${padLeft}px">` +
            `<span class="aud-pick-chev">${isOpen ? "▾" : "▸"}</span>` +
            `<input type="checkbox" data-dir="${esc(node.relPath)}" ${allChecked ? "checked" : ""}/>` +
            `<span class="aud-pick-ico">${FOLDER_SVG}</span>` +
            `<span>${esc(node.name)}</span>` +
            `<span class="aud-pick-cnt">${checkedCount > 0 ? `${checkedCount}/${total}` : `${total}`}</span>` +
          `</div>`
        );
        if (isOpen) {
          for (const ch of node.children) emitNode(ch, depth + 1);
        }
      } else {
        const st = changedMap.get(node.relPath);
        const padLeft = depth * 16 + 24;
        parts.push(
          `<label class="aud-pick-file" style="padding-left:${padLeft}px">` +
            `<input type="checkbox" data-file="${esc(node.relPath)}" ${chosen.has(node.relPath) ? "checked" : ""}/>` +
            `<span class="aud-pick-ico">${FILE_SVG}</span>` +
            `<span class="fpath" title="${esc(toWsRel(node.relPath))}">${esc(node.name)}</span>` +
            `${st ? `<span class="aud-pick-mod">${esc(st === "untracked" || st === "added" ? "신규" : "수정됨")}</span>` : ""}` +
            `<button type="button" class="aud-pick-preview" data-prev="${esc(node.relPath)}" title="파일 미리보기">↗</button>` +
          `</label>`
        );
      }
    };

    emitNode(rootNode, 0);
    treeEl.innerHTML = parts.join("");

    treeEl.querySelectorAll<HTMLInputElement>("input[data-dir]").forEach((cb) => {
      const key = cb.getAttribute("data-dir")!;
      const node = dirNodeByPath.get(key);
      if (!node) return;
      const checkedCount = node.descendantFiles.filter((f) => chosen.has(f)).length;
      cb.indeterminate = checkedCount > 0 && checkedCount < node.descendantFiles.length;
      cb.addEventListener("click", (e) => e.stopPropagation());
      cb.addEventListener("change", () => {
        for (const f of node.descendantFiles) {
          if (cb.checked) chosen.add(f);
          else chosen.delete(f);
        }
        renderTree(($("audPickSearch") as HTMLInputElement | null)?.value || "");
      });
    });

    treeEl.querySelectorAll<HTMLElement>("[data-toggle-dir]").forEach((row) => {
      row.addEventListener("click", () => {
        const key = row.getAttribute("data-toggle-dir")!;
        if (expandedDirs.has(key)) expandedDirs.delete(key);
        else expandedDirs.add(key);
        renderTree(($("audPickSearch") as HTMLInputElement | null)?.value || "");
      });
    });

    treeEl.querySelectorAll<HTMLInputElement>("input[data-file]").forEach((cb) =>
      cb.addEventListener("change", () => {
        const f = cb.getAttribute("data-file")!;
        if (cb.checked) chosen.add(f);
        else chosen.delete(f);
        renderTree(($("audPickSearch") as HTMLInputElement | null)?.value || "");
      })
    );

    treeEl.querySelectorAll<HTMLElement>("[data-prev]").forEach((btn) =>
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const rel = btn.getAttribute("data-prev")!;
        const wsRel = toWsRel(rel);
        void S.host?.openFileViewer(root, wsRel, `${root}/${wsRel}`, {});
      })
    );

    updateCount();
  };

  const updateCount = (): void => {
    const cnt = $("audPickCount");
    const btn = $("btnPickStart") as HTMLButtonElement | null;
    if (cnt) {
      cnt.textContent = chosen.size > 0 ? `${chosen.size}개 선택됨` : "";
    }
    if (btn) {
      btn.textContent = chosen.size > 0 ? `Analyze (${chosen.size})` : "Analyze";
    }
  };

  const searchInp = $("audPickSearch") as HTMLInputElement;
  searchInp.addEventListener("input", () => renderTree(searchInp.value));
  $("btnPickChanged")?.addEventListener("click", () => {
    chosen.clear();
    for (const c of changedMap.keys()) chosen.add(c);
    renderTree(searchInp.value);
  });
  $("btnPickClear")?.addEventListener("click", () => {
    chosen.clear();
    renderTree(searchInp.value);
  });
  $("btnPickStart")?.addEventListener("click", () => {
    const selectedFiles = Array.from(chosen).map(toWsRel);
    openNewClaudeTabModal({ selectedFiles });
  });

  renderTree("");
  setTimeout(() => searchInp.focus(), 40);
}

// ---------------------------------------------------------------------------
// Audit execution
// ---------------------------------------------------------------------------

async function startAudit(opts: { selectedFiles?: string[]; focusNote?: string; autoFix?: boolean } = {}): Promise<void> {
  const host = S.host;
  if (!host || !S.convId) return;
  try {
    S.auditRunning = true;
    S.auditAutoFix = Boolean(opts.autoFix);
    S.auditStartedAt = Date.now();
    S.auditProgressText = opts.autoFix ? "Auto Fix 준비 중..." : "분석 준비 중...";
    S.auditSteps = [S.auditProgressText];
    renderPanel();
    const slots = S.analyzeEngine === "claude" ? claudeSlots() : { model: "auto", thinking: "auto" };
    await api("/api/auditor/audit", {
      conversationId: S.convId,
      engine: S.analyzeEngine,
      model: slots.model,
      thinking: slots.thinking,
      selectedFiles: opts.selectedFiles,
      focusNote: opts.focusNote,
      autoFix: Boolean(opts.autoFix),
    });
  } catch (e) {
    S.auditRunning = false;
    S.auditProgressText = "";
    S.auditSteps = [];
    renderPanel();
    toast(`Analyze 시작 실패: ${(e as Error).message}`, true);
  }
}

function renderAuditProgressCardHtml(): string {
  const elapsedSec = S.auditStartedAt ? Math.max(0, Math.floor((Date.now() - S.auditStartedAt) / 1000)) : 0;
  const steps = S.auditSteps.length ? S.auditSteps : [S.auditProgressText || "진행 중..."];
  return `<div class="aud-prog" id="audLiveProg">
    <div class="aud-prog-top">
      <span class="aud-prog-spin"></span>
      <span class="aud-prog-tag">${S.auditAutoFix ? "AUTO FIX" : "ANALYZE"}</span>
      <span>진행 중</span>
      <span class="aud-prog-el" id="audLiveElapsed">${elapsedSec}s</span>
    </div>
    <div class="aud-prog-steps">
      ${steps
        .map((st, i) => {
          const isCur = i === steps.length - 1;
          return `<div class="aud-prog-step ${isCur ? "cur" : "done"}"><span class="aud-prog-ico">${isCur ? "⋯" : "✓"}</span><span>${esc(st)}</span></div>`;
        })
        .join("")}
    </div>
  </div>`;
}

function showPendingAudit(): void {
  const log = $("chatLog");
  if (!log || log.querySelector(".aud-live")) return;
  const wrap = document.createElement("div");
  wrap.className = "aud-live";
  wrap.style.cssText = "display:flex;flex-direction:column;gap:4px;width:100%";
  wrap.appendChild(buildBanner());
  const card = document.createElement("div");
  card.className = "msg assistant speaker-claude";
  card.innerHTML = `<div class="spk-badge spk-claude">Claude</div><div class="aud-pending">Analyze 실행 중...</div>`;
  wrap.appendChild(card);
  log.appendChild(wrap);
  S.host?.scrollChatToBottom(false);
}

function clearPendingAudit(errorText?: string): void {
  const live = document.querySelector("#chatLog .aud-live");
  if (!live) return;
  if (errorText) {
    const p = live.querySelector(".aud-pending");
    if (p) {
      p.textContent = `Analyze 실패: ${errorText}`;
      (p as HTMLElement).style.color = "var(--err)";
    }
    live.classList.remove("aud-live");
  } else {
    live.remove();
  }
}

// ---------------------------------------------------------------------------
// Unified Claude Pane rendering (Reports + 1:1 Chat in one scrollable feed)
// ---------------------------------------------------------------------------

function ptrHtml(file: string | null, line: number | null): string {
  if (!file) return "";
  return `<span class="aud-ptr" data-file="${esc(file)}" data-line="${line ?? ""}">${esc(file)}${line ? `:${line}` : ""}</span>`;
}

function locList(items: FactLocation[]): string {
  if (!items.length) return "";
  return `<ul class="rep-roles">${items
    .slice(0, 30)
    .map((l) => `<li>${ptrHtml(l.file, l.line)} <span style="color:var(--muted)">${esc(l.snippet)}</span></li>`)
    .join("")}</ul>`;
}

function agreedFlowLines(taskMd: string): string {
  const lines = taskMd.split(/\r?\n/);
  const s = lines.findIndex((l) => /^##\s*3\./.test(l.trim()));
  if (s === -1) return "";
  const out: string[] = [];
  for (let i = s + 1; i < lines.length && !/^##\s/.test(lines[i].trim()); i++) if (lines[i].trim()) out.push(lines[i].trim());
  return out.join("\n");
}

function renderReportBlockHtml(rep: AuditReport, isLatest: boolean): string {
  const p = rep.parsed;
  const f = rep.localFacts;
  const t = f.tricks;
  const compTxt = { MATCH: "도면 준수", PARTIAL: "부분 이탈", DEVIATED: "도면 이탈", UNKNOWN: "정적 점검" }[p.planCompliance];
  const counts = { CRITICAL: 0, WARN: 0, NIT: 0 } as Record<string, number>;
  p.findings.forEach((x) => counts[x.severity]++);

  // Calm local scan summary (collapse all-zero metrics)
  const v = f.verify;
  const verifyTxt = !v.ran ? `검증 ${v.status}` : v.passed ? "검증 PASS" : `검증 FAIL (${v.errorCount})`;
  const nonZeroTricks: string[] = [];
  if (t.scopeViolations.length) nonZeroTricks.push(`범위 이탈 ${t.scopeViolations.length}`);
  if (t.emptyCatches.length) nonZeroTricks.push(`빈 catch ${t.emptyCatches.length}`);
  if (t.typeSuppressions.length) nonZeroTricks.push(`타입 무시 ${t.typeSuppressions.length}`);
  if (t.anyUsages.length) nonZeroTricks.push(`any ${t.anyUsages.length}`);
  if (t.testSkips.length) nonZeroTricks.push(`테스트 스킵 ${t.testSkips.length}`);
  if (t.newTodos.length) nonZeroTricks.push(`TODO ${t.newTodos.length}`);
  const scanSummary = nonZeroTricks.length
    ? `${verifyTxt} · ${nonZeroTricks.join(" · ")}`
    : `${verifyTxt} · 로컬 스캔 이상 없음`;

  const roles = p.fileRoles || [];
  const selFiles = rep.inputs.selectedFiles || [];
  const connFiles = rep.inputs.connectedFiles || [];
  const rolesHtml =
    roles.length || connFiles.length
      ? `<div>
          <div class="rep-sec-title"><span>대상 파일 & 연결성</span><span>대상 ${selFiles.length || roles.length} · 연결 ${connFiles.length}</span></div>
          ${roles.length ? `<ul class="rep-roles">${roles.map((r) => `<li>${ptrHtml(r.file, null)} ${esc(r.role)}</li>`).join("")}</ul>` : ""}
          ${connFiles.length ? `<div class="rep-conn">${connFiles.map((cf) => ptrHtml(cf, null)).join("")}</div>` : ""}
        </div>`
      : "";

  const agreed = S.snapshot ? agreedFlowLines(S.snapshot.task) : "";
  const structHtml = f.structure.length
    ? f.structure
        .map(
          (s) => `<div class="aud-struct"><b>${ptrHtml(s.file, null)}</b> <span style="color:var(--muted)">(${s.source})</span>
          ${s.importsAdded.map((i) => `<div class="add">+ import ${esc(i)}</div>`).join("")}
          ${s.importsRemoved.map((i) => `<div class="rem">- import ${esc(i)}</div>`).join("")}
          ${s.signaturesAdded.map((i) => `<div class="add">+ ${esc(i)}</div>`).join("")}
          ${s.signaturesRemoved.map((i) => `<div class="rem">- ${esc(i)}</div>`).join("")}
          ${s.signaturesChanged.map((i) => `<div class="chg">~ ${esc(i)}</div>`).join("")}</div>`
        )
        .join("")
    : `<div style="color:var(--muted)">시그니처·의존성 변화 없음</div>`;

  const trickLocs = [
    ...t.scopeViolations,
    ...t.emptyCatches,
    ...t.typeSuppressions,
    ...t.testSkips,
    ...t.newTodos,
    ...t.anyUsages,
  ];

  const findingsHtml = p.findings.length
    ? p.findings
        .map((x: AuditFinding) => {
          const checked = isLatest && S.selected.has(x.id);
          return `<div class="aud-find ${x.severity}">
            ${isLatest ? `<input type="checkbox" data-fid="${esc(x.id)}" ${checked ? "checked" : ""}/>` : ""}
            <div class="aud-find-body">
              <div class="aud-find-title"><span class="sev-lbl ${x.severity}">${esc(x.severity)}</span><span>${esc(x.title)}</span></div>
              ${x.condition ? `<div class="aud-find-meta">원인: ${esc(x.condition)}</div>` : ""}
              ${x.fix ? `<div class="aud-find-meta">방향: ${esc(x.fix)}</div>` : ""}
              <div class="aud-find-tools">
                ${ptrHtml(x.file, x.line)}
                <button type="button" class="aud-btn ghost" style="height:22px;padding:0 7px;font-size:11px" data-ask="${esc(x.id)}" data-rep="${esc(rep.id)}">질문</button>
              </div>
            </div>
          </div>`;
        })
        .join("")
    : `<div style="color:var(--muted);font-size:12.5px">지적 항목 없음</div>`;

  const selectedCount = isLatest ? p.findings.filter((x) => S.selected.has(x.id)).length : 0;
  const fixerEngine = S.fixer === "claude" && S.claudeInstalled ? "claude" : "gemini";
  const fixBtnLabel = `${fixerEngine === "claude" ? "Claude" : "Gemini"}로 수정${selectedCount > 0 ? ` (${selectedCount})` : ""}`;

  const footerHtml = isLatest
    ? `<div class="rep-foot">
        <div class="fixer-group">
          <div class="fixer-seg" role="group" aria-label="수정 담당 모델 선택">
            <button type="button" class="fixer-opt ${fixerEngine === "gemini" ? "on" : ""}" data-fixer="gemini">Gemini</button>
            <button type="button" class="fixer-opt ${fixerEngine === "claude" ? "on" : ""}" data-fixer="claude" ${S.claudeInstalled ? "" : 'disabled title="claude CLI 미설치"'}>Claude</button>
          </div>
          <button type="button" class="aud-btn primary" data-act="applyfix" ${p.findings.length === 0 ? "disabled" : ""}>${fixBtnLabel}</button>
        </div>
      </div>`
    : "";

  return `
    <div class="rep-card" data-report-id="${esc(rep.id)}">
      <div class="rep-head">
        <div class="rep-head-meta">
          <b>Analysis</b>
          <span>·</span>
          <span>${esc(rep.engineUsed === "claude" ? rep.modelUsed : `Gemini 분리 · ${rep.modelUsed}`)}</span>
          <span>·</span>
          <span>${new Date(rep.createdAt).toLocaleTimeString()}</span>
        </div>
        <button type="button" class="aud-btn ghost" style="height:24px;padding:0 8px" data-act="reanalyze" ${S.auditRunning ? "disabled" : ""}>${S.auditRunning ? "Analyzing..." : "Re-analyze"}</button>
      </div>
      <div class="rep-body">
        <div>
          <div class="rep-verdict">${esc(p.verdict)}</div>
          <div class="rep-summary-line">
            <span class="rep-tag">${compTxt}</span>
            ${counts.CRITICAL ? `<span class="rep-tag crit">CRITICAL ${counts.CRITICAL}</span>` : ""}
            ${counts.WARN ? `<span class="rep-tag warn">WARN ${counts.WARN}</span>` : ""}
            ${counts.NIT ? `<span class="rep-tag">NIT ${counts.NIT}</span>` : ""}
            <span>${esc(scanSummary)}</span>
          </div>
          ${p.complianceNote ? `<div class="rep-note">${esc(p.complianceNote)}</div>` : ""}
          ${rep.fallbackReason ? `<div class="rep-note">${esc(rep.fallbackReason)}</div>` : ""}
        </div>

        ${rolesHtml}

        <details class="rep-details">
          <summary>실행 흐름 · 구조 변화 · 로컬 스캔 상세</summary>
          <div class="rep-details-body">
            ${agreed ? `<div><div class="rep-sec-title">합의 흐름 (task.md)</div><div class="aud-agreed">${esc(agreed)}</div></div>` : ""}
            ${p.executionFlow.length ? `<div><div class="rep-sec-title">코드 역산 흐름</div><ol class="aud-flow">${p.executionFlow.map((s) => `<li class="${s.deviation ? "dev" : ""}">${esc(s.step)}${s.note ? `<span class="note">${esc(s.note)}</span>` : ""}</li>`).join("")}</ol></div>` : ""}
            <div><div class="rep-sec-title">의존성 · 시그니처 변화</div>${structHtml}</div>
            ${trickLocs.length ? `<div><div class="rep-sec-title">로컬 스캔 감지 위치</div>${locList(trickLocs)}</div>` : ""}
            ${v.summary && v.ran ? `<div><div class="rep-sec-title">검증 로그 (RTK)</div><div class="aud-pre">${esc(v.summary)}</div></div>` : ""}
          </div>
        </details>

        <div class="rep-findings">
          <div class="rep-sec-title"><span>지적 항목 (${p.findings.length})</span></div>
          ${findingsHtml}
        </div>

        ${!p.parsedAsJson ? `<details class="rep-details"><summary>원문 응답 보기</summary><div class="rep-details-body msg-body">${S.host ? S.host.renderMarkdown(p.rawMarkdown) : esc(p.rawMarkdown)}</div></details>` : ""}
      </div>
      ${footerHtml}
    </div>`;
}

function renderClaudePane(): void {
  const panel = $("wfPanel")!;
  if (!S.convId) {
    panel.innerHTML = noWorkspaceHtml();
    return;
  }
  const tab = activeClaudeTab();
  const slots = claudeSlots();

  // Preserve current composer draft & scroll position if re-rendering
  const prevInput = ($("audChatInput") as HTMLTextAreaElement | null)?.value ?? "";
  const prevLog = $("audChatLog");
  const wasNearBottom = prevLog ? prevLog.scrollHeight - prevLog.scrollTop - prevLog.clientHeight < 60 : true;
  const prevScrollTop = prevLog ? prevLog.scrollTop : 0;

  const latestReportId = S.snapshot?.latestAudit?.id || null;
  const focus = tab.focusFindingId
    ? (() => {
        for (let i = tab.items.length - 1; i >= 0; i--) {
          const it = tab.items[i];
          if (it.kind === "report") {
            const found = it.report.parsed.findings.find((f) => f.id === tab.focusFindingId);
            if (found) return found;
          }
        }
        return S.snapshot?.latestAudit?.parsed.findings.find((f) => f.id === tab.focusFindingId) || null;
      })()
    : null;

  const feedHtml = tab.items
    .map((item, idx) => {
      if (item.kind === "report") {
        return renderReportBlockHtml(item.report, item.report.id === latestReportId);
      }
      if (item.kind === "user") {
        return `<div class="aud-chat-msg user" data-cidx="${idx}">
          <div class="aud-user-text">${esc(item.text)}</div>
          <div class="msg-actions">
            <button type="button" class="msg-act-btn" data-cedit="${idx}" title="메시지 수정 후 재실행">✎</button>
            <button type="button" class="msg-act-btn danger" data-cdel="${idx}" title="이 메시지와 이후 대화 삭제 / 파일 롤백">×</button>
            <button type="button" class="msg-copy-btn" data-ccopy="${idx}" title="복사">copy</button>
          </div>
        </div>`;
      }
      return `<div class="aud-chat-msg claude" data-cidx="${idx}">${
        item.pending
          ? `<div class="aud-pending">${esc(item.text)}</div>`
          : `<div class="msg-body">${S.host ? S.host.renderMarkdown(item.text) : esc(item.text)}</div>`
      }${item.meta ? `<div class="aud-chat-meta">${esc(item.meta)}</div>` : ""}${
        item.pending
          ? ""
          : `<div class="msg-actions">${
              item.checkpointId
                ? `<button type="button" class="msg-act-btn danger" data-crb="${idx}" title="이 수정 이전으로 파일 롤백">rollback</button>`
                : ""
            }${item.hideForward ? "" : `<button type="button" class="msg-act-btn" data-fwd="${idx}">Gemini에 수정 전달</button>`}<button type="button" class="msg-copy-btn" data-ccopy="${idx}" title="복사">copy</button></div>`
      }</div>`;
    })
    .join("");

  const runningHtml = S.auditRunning ? renderAuditProgressCardHtml() : "";
  const isGemAnalyze = S.analyzeEngine === "gemini";
  const analyzeEngName = isGemAnalyze ? "Gemini" : "Claude";
  const modelOptionsHtml = isGemAnalyze
    ? `<option value="auto">Auto</option><option value="sonnet">Neon (표준)</option><option value="opus">Carbon (심층)</option>`
    : `<option value="auto">Auto</option><option value="sonnet">Sonnet</option><option value="opus">Opus</option><option value="haiku">Haiku</option>`;

  panel.innerHTML = `
    <div class="wf-scroll" id="audChatLog">
      ${feedHtml || (!S.auditRunning ? `<div class="wf-empty">상단 <b>Analyze</b>로 파일을 선택해 분석하거나,<br/>아래 입력창에서 ${analyzeEngName}에게 바로 질문·지시하세요.</div>` : "")}
      ${runningHtml}
    </div>
    <div class="aud-composer">
      ${focus ? `<div class="aud-focus"><span>선택 지적: [${esc(focus.severity)}] ${esc(focus.title)}</span><button type="button" class="aud-btn ghost" data-act="unfocus" style="height:20px;padding:0 6px">×</button></div>` : ""}
      <textarea id="audChatInput" placeholder="${analyzeEngName}에게 질문 또는 지시 (Enter 전송 · Shift+Enter 줄바꿈)"></textarea>
      <div class="wf-row">
        <label class="sel-field"><span class="sel-k">model</span><select class="sel" id="audChatModel">${modelOptionsHtml}</select></label>
        <label class="sel-field" style="${isGemAnalyze ? "display:none" : ""}"><span class="sel-k">mode</span><select class="sel" id="audChatMode"><option value="auto">Auto</option><option value="audit">Audit</option><option value="edit">Edit</option></select></label>
        <label class="sel-field"><span class="sel-k">think</span><select class="sel" id="audChatThink"><option value="auto">Auto</option><option value="off">Off</option><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label>
        <button type="button" class="aud-btn primary" data-act="send" style="margin-left:auto">전송</button>
      </div>
    </div>`;

  const ta = $("audChatInput") as HTMLTextAreaElement;
  if (prevInput) ta.value = prevInput;

  ($("audChatModel") as HTMLSelectElement).value = localStorage.getItem("pidev.audChatModel") || slots.model;
  ($("audChatMode") as HTMLSelectElement).value = localStorage.getItem("pidev.audChatMode") || slots.mode;
  ($("audChatThink") as HTMLSelectElement).value = localStorage.getItem("pidev.audChatThink") || slots.thinking;
  for (const id of ["audChatModel", "audChatMode", "audChatThink"]) {
    const sel = $(id) as HTMLSelectElement;
    sel.addEventListener("change", () => localStorage.setItem(`pidev.${id}`, sel.value));
  }

  // Bind report card interactions
  panel.querySelectorAll<HTMLInputElement>("input[data-fid]").forEach((cb) =>
    cb.addEventListener("change", () => {
      const id = cb.getAttribute("data-fid")!;
      if (cb.checked) S.selected.add(id);
      else S.selected.delete(id);
      const fixBtn = panel.querySelector<HTMLButtonElement>('[data-act="applyfix"]');
      if (fixBtn) {
        const cnt = selectedIds().length;
        const eng = S.fixer === "claude" && S.claudeInstalled ? "Claude" : "Gemini";
        fixBtn.textContent = `${eng}로 수정${cnt > 0 ? ` (${cnt})` : ""}`;
      }
    })
  );

  panel.querySelectorAll<HTMLElement>("[data-fixer]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const val = btn.getAttribute("data-fixer") as Engine;
      if (val === "claude" && !S.claudeInstalled) return;
      S.fixer = val;
      localStorage.setItem("pidev.fixer", val);
      panel.querySelectorAll<HTMLElement>("[data-fixer]").forEach((b) =>
        b.classList.toggle("on", b.getAttribute("data-fixer") === val)
      );
      const fixBtn = panel.querySelector<HTMLButtonElement>('[data-act="applyfix"]');
      if (fixBtn) {
        const cnt = selectedIds().length;
        fixBtn.textContent = `${val === "claude" ? "Claude" : "Gemini"}로 수정${cnt > 0 ? ` (${cnt})` : ""}`;
      }
    })
  );

  panel.querySelector('[data-act="applyfix"]')?.addEventListener("click", () => {
    if (S.fixer === "claude" && S.claudeInstalled) void claudeEdit();
    else void geminiFix();
  });
  panel.querySelectorAll<HTMLElement>('[data-act="reanalyze"]').forEach((b) =>
    b.addEventListener("click", () => void openAuditPickerModal())
  );

  panel.querySelectorAll<HTMLElement>(".aud-ptr").forEach((el) =>
    el.addEventListener("click", () => openPointer(el.dataset.file || "", Number(el.dataset.line) || null))
  );

  panel.querySelectorAll<HTMLElement>("[data-ask]").forEach((el) =>
    el.addEventListener("click", () => {
      const fid = el.getAttribute("data-ask")!;
      const repId = el.getAttribute("data-rep")!;
      const repItem = tab.items.find((it) => it.kind === "report" && it.report.id === repId);
      const fnd = repItem && repItem.kind === "report"
        ? repItem.report.parsed.findings.find((x) => x.id === fid)
        : null;
      tab.focusFindingId = fid;
      tab.contexts.audit = true;
      saveBuckets();
      renderClaudePane();
      const inp = $("audChatInput") as HTMLTextAreaElement | null;
      if (inp) {
        if (fnd && !inp.value.trim()) inp.value = `[${fnd.severity}] ${fnd.title} — `;
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    })
  );

  // Bind composer interactions
  panel.querySelector('[data-act="unfocus"]')?.addEventListener("click", () => {
    tab.focusFindingId = null;
    saveBuckets();
    renderClaudePane();
  });

  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void sendChat();
    }
  });
  panel.querySelector('[data-act="send"]')?.addEventListener("click", () => void sendChat());

  panel.querySelectorAll<HTMLElement>("[data-fwd]").forEach((b) =>
    b.addEventListener("click", () => {
      const m = tab.items[Number(b.getAttribute("data-fwd"))];
      if (!m || m.kind !== "claude") return;
      S.host?.sendGeminiMessage(
        `[Claude 논의 결론 반영 요청 — 1회 수정 후 사용자 확인 대기]\n아래 결론만 정확히 반영하세요.\n\n${m.text}`
      );
      toast("결론을 Gemini 세션에 전달했습니다.");
    })
  );

  panel.querySelectorAll<HTMLElement>("[data-cedit]").forEach((b) =>
    b.addEventListener("click", () => {
      const idx = Number(b.getAttribute("data-cedit"));
      openClaudeTurnModal("edit", idx);
    })
  );

  panel.querySelectorAll<HTMLElement>("[data-cdel]").forEach((b) =>
    b.addEventListener("click", () => {
      const idx = Number(b.getAttribute("data-cdel"));
      openClaudeTurnModal("delete", idx);
    })
  );

  panel.querySelectorAll<HTMLElement>("[data-crb]").forEach((b) =>
    b.addEventListener("click", async () => {
      const m = tab.items[Number(b.getAttribute("data-crb"))];
      if (!m || m.kind !== "claude" || !m.checkpointId || !S.convId) return;
      const files = m.checkpointFiles || [];
      const msg =
        files.length > 0
          ? `이 Auto Fix 이전 상태로 파일 ${files.length}개를 되돌릴까요?\n\n${files.slice(0, 8).map((f) => `• ${f}`).join("\n")}`
          : "이 수정 이전 체크포인트로 파일을 되돌릴까요?";
      if (!confirm(msg)) return;
      try {
        const rb = await api<{ restored: string[]; deleted: string[] }>("/api/auditor/rollback", {
          conversationId: S.convId,
          checkpointIds: [m.checkpointId],
        });
        m.checkpointId = null;
        m.meta = (m.meta || "").replace(/\s*·\s*백업 저장됨/, "") + " · 롤백됨";
        saveBuckets();
        renderClaudePane();
        toast(`롤백 완료 · 복구 ${rb.restored.length} · 삭제 ${rb.deleted.length}`);
      } catch (e) {
        toast(`롤백 실패: ${(e as Error).message}`, true);
      }
    })
  );

  panel.querySelectorAll<HTMLElement>("[data-ccopy]").forEach((b) =>
    b.addEventListener("click", async () => {
      const m = tab.items[Number(b.getAttribute("data-ccopy"))];
      if (!m || m.kind === "report") return;
      try {
        await navigator.clipboard.writeText(m.text);
        b.textContent = "copied ✓";
        b.classList.add("copied");
        const wrap = b.closest(".msg-actions");
        wrap?.classList.add("copied");
        setTimeout(() => {
          b.textContent = "copy";
          b.classList.remove("copied");
          wrap?.classList.remove("copied");
        }, 1400);
      } catch {
        toast("복사 실패", true);
      }
    })
  );

  const log = $("audChatLog");
  if (log) {
    if (wasNearBottom) log.scrollTop = log.scrollHeight;
    else log.scrollTop = prevScrollTop;
  }
}

// ---------------------------------------------------------------------------
// Actions (pointer, fix, approve, rollback, distill, chat)
// ---------------------------------------------------------------------------

function openPointer(file: string, line: number | null): void {
  if (!S.host || !S.snapshot || !file) return;
  const root = S.snapshot.workspaceRoot;
  void S.host.openFileViewer(root, file, `${root}/${file}`, { line });
}

function selectedIds(): string[] {
  const rep = S.snapshot?.latestAudit;
  if (!rep) return [];
  return rep.parsed.findings.filter((f) => S.selected.has(f.id)).map((f) => f.id);
}

async function geminiFix(): Promise<void> {
  const ids = selectedIds();
  if (!ids.length) return toast("수정할 지적 항목을 체크하세요.", true);
  try {
    const r = await api<{ prompt: string }>("/api/auditor/fix-prompt", {
      conversationId: S.convId,
      findingIds: ids,
      auditId: S.snapshot?.latestAudit?.id,
    });
    S.host?.sendGeminiMessage(r.prompt);
    S.selected.clear();
    renderClaudePane();
    toast("선택 항목을 Gemini에 수정 요청했습니다.");
  } catch (e) {
    toast((e as Error).message, true);
  }
}

async function claudeEdit(): Promise<void> {
  const ids = selectedIds();
  if (!ids.length) return toast("수정할 지적 항목을 체크하세요.", true);
  if (!confirm(`선택한 ${ids.length}개 항목을 Claude가 직접 수정합니다. 실행 전 자동 백업을 저장합니다. 진행할까요?`)) return;
  const tab = activeClaudeTab();
  tab.items.push({ kind: "user", id: uuid(), text: `선택된 지적 항목 ${ids.length}개 직접 수정` });
  const pending: ClaudeFeedItem = {
    kind: "claude",
    id: uuid(),
    text: `백업 저장 후 ${ids.length}개 지적 항목을 Claude가 수정하는 중...`,
    pending: true,
  };
  tab.items.push(pending);
  renderClaudePane();
  try {
    const slots = claudeSlots();
    const r = await runJob("/api/auditor/claude-edit", {
      conversationId: S.convId,
      findingIds: ids,
      auditId: S.snapshot?.latestAudit?.id,
      model: slots.model,
      thinking: slots.thinking,
    });
    if (!r.ok) throw new Error(String(r.error || "Claude 직접 수정 실패"));
    pending.pending = false;
    pending.text = String(r.text || "수정 완료");
    pending.meta = "Claude Edit · 백업 저장됨";
    pending.checkpointId = typeof r.checkpointId === "string" ? r.checkpointId : null;
    pending.checkpointFiles = Array.isArray(r.checkpointFiles) ? (r.checkpointFiles as string[]) : [];
    S.selected.clear();
    saveBuckets();
    toast("Claude 직접 수정 완료 (메시지 × 버튼으로 파일 포함 롤백 가능)");
    await refreshState();
  } catch (e) {
    pending.pending = false;
    pending.text = `오류: ${(e as Error).message}`;
    toast((e as Error).message, true);
  }
  renderClaudePane();
}

function openClaudeTurnModal(action: "edit" | "delete", itemIndex: number): void {
  const tab = activeClaudeTab();
  const target = tab.items[itemIndex];
  if (!target || target.kind !== "user") return;

  // Collect checkpoints created at or after this turn (newest -> oldest for safe rewind)
  const cpIds: string[] = [];
  const cpFiles = new Set<string>();
  for (let i = tab.items.length - 1; i >= itemIndex; i--) {
    const it = tab.items[i];
    if (it.kind === "claude" && it.checkpointId) {
      cpIds.push(it.checkpointId);
      for (const f of it.checkpointFiles || []) cpFiles.add(f);
    }
  }
  const fileList = Array.from(cpFiles);

  let modal = $("claudeTurnActionModal");
  if (!modal) {
    modal = document.createElement("div");
    modal.className = "modal-backdrop";
    modal.id = "claudeTurnActionModal";
    modal.innerHTML = `
      <div class="modal" style="width:520px;">
        <div class="modal-hdr">
          <h3 id="claudeTurnTitle"></h3>
          <button type="button" class="icon-btn" id="btnCloseClaudeTurnModal">×</button>
        </div>
        <div id="claudeTurnDesc" style="font-size:12.5px;color:var(--muted);margin-bottom:10px;line-height:1.55;"></div>
        <textarea class="modal-input" id="claudeTurnTextarea" style="min-height:110px;resize:vertical;font-family:var(--sans);font-size:13.5px;line-height:1.6;"></textarea>
        <div id="claudeTurnPreview" style="display:none;padding:10px 12px;border-radius:9px;background:var(--bg-panel);border:1px solid var(--border);font-size:13px;max-height:140px;overflow:auto;white-space:pre-wrap;margin-bottom:10px;"></div>
        <div id="claudeTurnRollbackBox" style="margin:8px 0 12px;padding:10px 12px;border-radius:9px;background:var(--bg-panel);border:1px solid var(--border);"></div>
        <div class="modal-footer">
          <button type="button" class="cli-btn" id="btnCancelClaudeTurn">취소</button>
          <button type="button" class="cli-btn primary" id="btnConfirmClaudeTurn"></button>
        </div>
      </div>`;
    document.body.appendChild(modal);
    modal.addEventListener("click", (e) => {
      if (e.target === modal) modal!.classList.remove("open");
    });
    $("btnCloseClaudeTurnModal")?.addEventListener("click", () => modal!.classList.remove("open"));
    $("btnCancelClaudeTurn")?.addEventListener("click", () => modal!.classList.remove("open"));
  }

  const isEdit = action === "edit";
  $("claudeTurnTitle")!.textContent = isEdit ? "EDIT MESSAGE & RE-RUN" : "DELETE MESSAGE";
  $("claudeTurnDesc")!.textContent = isEdit
    ? "이 메시지를 수정하면 이 메시지 이후의 대화 내역이 초기화되고 수정된 내용으로 다시 실행됩니다."
    : "이 메시지와 그 이후의 모든 대화 내역이 삭제됩니다.";

  const ta = $("claudeTurnTextarea") as HTMLTextAreaElement;
  const prev = $("claudeTurnPreview")!;
  const confirmBtn = $("btnConfirmClaudeTurn") as HTMLButtonElement;
  if (isEdit) {
    ta.style.display = "block";
    ta.value = target.text;
    prev.style.display = "none";
    confirmBtn.className = "cli-btn primary";
    confirmBtn.textContent = "수정 후 재실행";
  } else {
    ta.style.display = "none";
    prev.style.display = "block";
    prev.textContent = target.text;
    confirmBtn.className = "cli-btn";
    confirmBtn.style.color = "#b91c1c";
    confirmBtn.style.borderColor = "#fca5a5";
    confirmBtn.textContent = "삭제하기";
  }
  if (isEdit) {
    confirmBtn.style.color = "";
    confirmBtn.style.borderColor = "";
  }

  const rbBox = $("claudeTurnRollbackBox")!;
  if (cpIds.length === 0) {
    rbBox.innerHTML = `<div style="font-size:12px;color:var(--muted);">이 대화 이후 기록된 파일 변경 내역이 없습니다. (대화 내역만 ${isEdit ? "수정" : "삭제"}됩니다)</div>`;
  } else {
    rbBox.innerHTML = `
      <label style="display:flex;align-items:center;gap:7px;font-size:12.5px;font-weight:600;color:var(--text-strong);cursor:pointer;">
        <input type="checkbox" id="chkClaudeRollbackFiles" checked />
        <span>이 대화 이후 Claude가 수정한 파일도 함께 롤백 (${fileList.length > 0 ? `${fileList.length}개 파일` : `백업 ${cpIds.length}건`})</span>
      </label>
      ${fileList.length > 0 ? `<div style="margin-top:6px;max-height:100px;overflow:auto;font-family:var(--mono);font-size:11px;color:var(--muted);line-height:1.55;">${fileList.map((f) => `<div>• ${esc(f)}</div>`).join("")}</div>` : ""}`;
  }

  confirmBtn.onclick = async () => {
    const editedText = isEdit ? ta.value.trim() : "";
    if (isEdit && !editedText) {
      toast("수정할 내용을 입력하세요.", true);
      return;
    }
    const doRollback =
      cpIds.length > 0 && Boolean(($("chkClaudeRollbackFiles") as HTMLInputElement | null)?.checked);
    modal!.classList.remove("open");

    if (doRollback && S.convId) {
      try {
        const rb = await api<{ restored: string[]; deleted: string[] }>("/api/auditor/rollback", {
          conversationId: S.convId,
          checkpointIds: cpIds,
        });
        toast(`파일 롤백 완료 · 복구 ${rb.restored.length} · 삭제 ${rb.deleted.length}`);
      } catch (e) {
        toast(`파일 롤백 실패: ${(e as Error).message}`, true);
        return;
      }
    }

    tab.items = tab.items.slice(0, itemIndex);
    tab.sessionId = uuid();
    tab.resumed = false;
    saveBuckets();
    renderClaudePane();

    if (isEdit) {
      await sendChatText(editedText);
    }
  };

  modal.classList.add("open");
  if (isEdit) setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 20);
}

function openChat(opts: { withAudit?: boolean; findingId?: string | null; prefill?: string } = {}): void {
  const tab = activeClaudeTab();
  if (opts.withAudit) tab.contexts.audit = true;
  if (opts.findingId !== undefined) tab.focusFindingId = opts.findingId;
  saveBuckets();
  openWf("claude");
  const ta = $("audChatInput") as HTMLTextAreaElement | null;
  if (ta && opts.prefill) {
    ta.value = opts.prefill;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  } else ta?.focus();
}

async function sendChat(): Promise<void> {
  const ta = $("audChatInput") as HTMLTextAreaElement | null;
  const text = ta?.value.trim() || "";
  if (!text) return;
  if (ta) ta.value = "";
  await sendChatText(text);
}

async function sendChatText(text: string): Promise<void> {
  if (!text || !S.convId) return;
  const tab = activeClaudeTab();
  tab.items.push({ kind: "user", id: uuid(), text });
  if (!tab.customTitle && tab.items.filter((i) => i.kind === "user").length === 1 && !tab.items.some((i) => i.kind === "report")) {
    tab.title = text.slice(0, 18) + (text.length > 18 ? "…" : "");
  }
  const analyzeEngName = S.analyzeEngine === "gemini" ? "Gemini" : "Claude";
  const pending: ClaudeFeedItem = { kind: "claude", id: uuid(), text: `${analyzeEngName} 응답 생성 중...`, pending: true };
  tab.items.push(pending);
  saveBuckets();
  renderClaudeTabBar();
  renderClaudePane();

  const host = S.host;
  const openFile = host?.getState().viewerState?.type === "file" ? host.getState().viewerState?.fullPath || "" : "";
  try {
    const r = await runJob("/api/auditor/claude-chat", {
      conversationId: S.convId,
      message: text,
      target: "panel",
      engine: S.analyzeEngine,
      contexts: tab.contexts,
      openFilePath: openFile,
      findingId: tab.focusFindingId,
      model: ($("audChatModel") as HTMLSelectElement | null)?.value || "auto",
      mode: S.analyzeEngine === "gemini" ? "audit" : (($("audChatMode") as HTMLSelectElement | null)?.value || "auto"),
      thinking: ($("audChatThink") as HTMLSelectElement | null)?.value || "auto",
      sessionId: tab.sessionId,
      resume: tab.resumed,
    });
    if (!r.ok) throw new Error(String(r.error || `${analyzeEngName} 호출 실패`));
    pending.pending = false;
    pending.text = String(r.text || "");
    pending.meta = `${r.engine === "claude" ? `Claude ${r.model}` : `Gemini (${r.model || "분리 스트림"})`} · ${r.mode === "edit" ? "Edit (백업 저장됨)" : "Audit"}`;
    pending.checkpointId = typeof r.checkpointId === "string" ? r.checkpointId : null;
    pending.checkpointFiles = Array.isArray(r.checkpointFiles) ? (r.checkpointFiles as string[]) : [];
    if (r.sessionUsed) tab.resumed = true;
    saveBuckets();
    host?.notifyCompletion?.({
      conversationId: S.convId || undefined,
      speaker: r.engine === "claude" ? "Claude" : "Gemini",
      body: pending.text,
    });
    if (r.checkpointId) void refreshState();
  } catch (e) {
    pending.pending = false;
    pending.text = `오류: ${(e as Error).message}`;
    saveBuckets();
  }
  if (S.activeWf === "claude") renderClaudePane();
}

// ---------------------------------------------------------------------------
// Account rows (Gemini + Claude) & Settings toggle
// ---------------------------------------------------------------------------

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatClaudePlan(sub: string | null | undefined): string {
  if (!sub) return "Claude";
  const s = sub.trim().toLowerCase();
  if (s === "pro") return "Pro";
  if (s === "max") return "Max";
  if (s === "team") return "Team";
  if (s === "enterprise") return "Enterprise";
  if (s === "free") return "Free";
  return sub.charAt(0).toUpperCase() + sub.slice(1);
}

function updateAccountsButtonSummary(): void {
  const ghIco = $("sbAccIcoGh");
  const gemIco = $("sbAccIcoGem");
  const cldIco = $("sbAccIcoCld");
  if (!ghIco || !gemIco || !cldIco) return;

  const ghOk = Boolean(S.ghSyncConnected);
  const googleOk = $("authDot")?.classList.contains("ok") || false;
  const claudeOk = Boolean(S.claudeInstalled && S.claudeAuth?.loggedIn);

  ghIco.classList.toggle("active", ghOk);
  ghIco.classList.toggle("inactive", !ghOk);
  ghIco.title = ghOk ? "GitHub: Connected" : "GitHub: Not connected";

  gemIco.classList.toggle("active", googleOk);
  gemIco.classList.toggle("inactive", !googleOk);
  gemIco.title = googleOk ? "Gemini: Connected" : "Gemini: Not signed in";

  cldIco.classList.toggle("active", claudeOk);
  cldIco.classList.toggle("inactive", !claudeOk);
  cldIco.title = claudeOk ? "Claude: Connected" : "Claude: Not connected";
}

function positionSidebarPopover(pop: HTMLElement, anchorBtn: HTMLElement, minWidth = 268): void {
  const rect = anchorBtn.getBoundingClientRect();
  const targetW = Math.min(window.innerWidth - 20, Math.max(minWidth, Math.round(rect.width + 18)));
  pop.style.left = `${Math.max(8, Math.round(rect.left))}px`;
  pop.style.bottom = `${Math.max(12, Math.round(window.innerHeight - rect.top + 8))}px`;
  pop.style.width = `${targetW}px`;
}

function toggleEnginesPopover(forceOpen?: boolean): void {
  const pop = $("enginesPopover");
  const btn = $("btnEnginesMenu");
  const caret = $("sbEngCaret");
  if (!pop || !btn) return;
  const next = typeof forceOpen === "boolean" ? forceOpen : !S.enginesPopOpen;
  if (next && S.accountsPopOpen) toggleAccountsPopover(false);
  S.enginesPopOpen = next;
  if (next) {
    positionSidebarPopover(pop, btn, 268);
    pop.classList.remove("hidden");
    caret?.classList.add("open");
  } else {
    pop.classList.add("hidden");
    caret?.classList.remove("open");
  }
}

function toggleAccountsPopover(forceOpen?: boolean): void {
  const pop = $("accountsPopover");
  const btn = $("btnAccountsMenu");
  const caret = $("sbAccCaret");
  if (!pop || !btn) return;
  const next = typeof forceOpen === "boolean" ? forceOpen : !S.accountsPopOpen;
  if (next && S.enginesPopOpen) toggleEnginesPopover(false);
  S.accountsPopOpen = next;
  if (next) {
    positionSidebarPopover(pop, btn, 410);
    pop.classList.remove("hidden");
    caret?.classList.add("open");
  } else {
    pop.classList.add("hidden");
    caret?.classList.remove("open");
  }
}

const SVG_ENGINES_ICON = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="flex-shrink:0;color:var(--muted);"><path d="M2.5 4.5h7M12.5 4.5h1M2.5 11.5h1M6.5 11.5h7" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/><circle cx="11" cy="4.5" r="1.6" stroke="currentColor" stroke-width="1.35"/><circle cx="5" cy="11.5" r="1.6" stroke="currentColor" stroke-width="1.35"/></svg>`;
const SVG_ACCOUNTS_ICON = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="flex-shrink:0;color:var(--muted);"><circle cx="8" cy="5.2" r="2.6" stroke="currentColor" stroke-width="1.35"/><path d="M2.8 13.4c.7-2.3 2.7-3.6 5.2-3.6s4.5 1.3 5.2 3.6" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>`;
const SVG_CHEVRON_UP = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.2 9.8L8 6l3.8 3.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const SVG_BRAND_GITHUB = `<svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 .8a7.2 7.2 0 0 0-2.28 14.03c.36.07.49-.16.49-.35v-1.23c-2 .43-2.42-.96-2.42-.96-.33-.83-.8-1.05-.8-1.05-.65-.45.05-.44.05-.44.72.05 1.1.74 1.1.74.64 1.1 1.68.78 2.09.6.06-.47.25-.78.46-.96-1.6-.18-3.28-.8-3.28-3.56 0-.79.28-1.43.74-1.94-.07-.18-.32-.91.07-1.9 0 0 .6-.19 1.98.74a6.9 6.9 0 0 1 3.6 0c1.38-.93 1.98-.74 1.98-.74.39.99.14 1.72.07 1.9.46.51.74 1.15.74 1.94 0 2.77-1.68 3.38-3.29 3.55.26.22.49.66.49 1.34v1.98c0 .19.13.42.5.35A7.2 7.2 0 0 0 8 .8Z"/></svg>`;
const SVG_BRAND_GEMINI = `<svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" aria-hidden="true"><defs><linearGradient id="pidevGemGrad" x1="1" y1="1" x2="15" y2="15" gradientUnits="userSpaceOnUse"><stop stop-color="#3b82f6"/><stop offset="0.55" stop-color="#6366f1"/><stop offset="1" stop-color="#a855f7"/></linearGradient></defs><path d="M8 1.1C8.35 4.85 11.15 7.65 14.9 8 11.15 8.35 8.35 11.15 8 14.9 7.65 11.15 4.85 8.35 1.1 8 4.85 7.65 7.65 4.85 8 1.1Z" fill="url(#pidevGemGrad)"/></svg>`;
const SVG_BRAND_CLAUDE = `<svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 1.6v12.8M1.6 8h12.8M3.47 3.47l9.06 9.06M12.53 3.47l-9.06 9.06M5.55 2.09l4.9 11.82M2.09 10.45l11.82-4.9" stroke="currentColor" stroke-width="1.55" stroke-linecap="round"/></svg>`;

function injectAccountRows(): void {
  const googleBtn = $("btnGoogleLogin");
  if (!googleBtn) return;
  const googleRow = googleBtn.closest(".auth-row") as HTMLElement | null;
  if (!googleRow) return;
  const sbFooter = googleRow.closest(".sb-footer");
  if (!sbFooter) return;

  // 1. Add Gemini provider tag inside Google auth card
  const googleTop = googleBtn.querySelector(".auth-card-top") || googleBtn;
  if (!googleTop.querySelector(".auth-prov-tag")) {
    const tag = document.createElement("span");
    tag.className = "auth-prov-tag gem";
    tag.textContent = "Gemini";
    const lbl = $("authLabel");
    googleTop.insertBefore(tag, lbl || null);
  }

  // 2. Inject single "AI Engines" button + opaque popup (Chat / Analyze routing)
  if (!$("btnEnginesMenu")) {
    const engBtn = document.createElement("button");
    engBtn.type = "button";
    engBtn.className = "footer-btn sb-menu-btn";
    engBtn.id = "btnEnginesMenu";
    engBtn.title = "Select AI engines for Chat & Analyze";
    engBtn.innerHTML = `
      <span class="sb-menu-left">
        ${SVG_ENGINES_ICON}
        <span class="sb-menu-title">AI Engines</span>
      </span>
      <span class="sb-menu-right">
        <span class="sb-chev-wrap" id="sbEngCaret">${SVG_CHEVRON_UP}</span>
      </span>
    `;
    sbFooter.insertBefore(engBtn, googleRow);

    const engPop = document.createElement("div");
    engPop.id = "enginesPopover";
    engPop.className = "sb-pop hidden";
    engPop.innerHTML = `
      <div class="sb-pop-hdr">
        <span class="sb-pop-title">AI Engines</span>
        <span class="sb-pop-sub">Routing</span>
      </div>
      <div class="sb-engine-list">
        <div class="sb-engine-row">
          <span class="sb-engine-lbl">Chat</span>
          <select class="sb-engine-sel" id="sbChatEngineSelect" title="Main chat engine">
            <option value="gemini">Gemini</option>
            <option value="claude">Claude</option>
          </select>
        </div>
        <div class="sb-engine-row">
          <span class="sb-engine-lbl">Analyze</span>
          <select class="sb-engine-sel" id="sbAnalyzeEngineSelect" title="Analyze & code review engine">
            <option value="gemini">Gemini</option>
            <option value="claude">Claude</option>
          </select>
        </div>
      </div>
    `;
    document.body.appendChild(engPop);

    const chatSel = $("sbChatEngineSelect") as HTMLSelectElement;
    chatSel.addEventListener("change", () => {
      S.engine = chatSel.value === "claude" ? "claude" : "gemini";
      localStorage.setItem("pidev.engine", S.engine);
      applyEngine();
    });

    const analyzeSel = $("sbAnalyzeEngineSelect") as HTMLSelectElement;
    analyzeSel.addEventListener("change", () => {
      S.analyzeEngine = analyzeSel.value === "gemini" ? "gemini" : "claude";
      localStorage.setItem("pidev.analyzeEngine", S.analyzeEngine);
      applyEngine();
      if ((S.activeWf === "claude" || S.activeWf === "hub") && $("wfPanel")?.classList.contains("show")) {
        renderPanel();
      }
    });

    engBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggleEnginesPopover();
    });

    document.addEventListener("click", (ev) => {
      if (!S.enginesPopOpen) return;
      const target = ev.target as Node;
      if (!engPop.contains(target) && !engBtn.contains(target)) {
        toggleEnginesPopover(false);
      }
    });
    window.addEventListener("resize", () => {
      if (S.enginesPopOpen) positionSidebarPopover(engPop, engBtn);
    });
  }

  // 3. Inject single "Accounts" button (with GitHub · Gemini · Claude status icons) + opaque popup
  if (!$("btnAccountsMenu")) {
    const accBtn = document.createElement("button");
    accBtn.type = "button";
    accBtn.className = "footer-btn sb-menu-btn";
    accBtn.id = "btnAccountsMenu";
    accBtn.title = "Manage GitHub, Gemini & Claude accounts";
    accBtn.innerHTML = `
      <span class="sb-menu-left">
        ${SVG_ACCOUNTS_ICON}
        <span class="sb-menu-title">Accounts</span>
      </span>
      <span class="sb-menu-right">
        <span class="sb-prov-icons">
          <span class="sb-prov-ico gh inactive" id="sbAccIcoGh">${SVG_BRAND_GITHUB}</span>
          <span class="sb-prov-ico gem inactive" id="sbAccIcoGem">${SVG_BRAND_GEMINI}</span>
          <span class="sb-prov-ico cld inactive" id="sbAccIcoCld">${SVG_BRAND_CLAUDE}</span>
        </span>
        <span class="sb-chev-wrap" id="sbAccCaret">${SVG_CHEVRON_UP}</span>
      </span>
    `;
    sbFooter.insertBefore(accBtn, googleRow);

    const pop = document.createElement("div");
    pop.id = "accountsPopover";
    pop.className = "sb-pop hidden";
    pop.innerHTML = `
      <div class="sb-pop-hdr">
        <span class="sb-pop-title">Accounts</span>
        <span class="sb-pop-sub">Providers</span>
      </div>
      <div class="sb-acc-list" id="accountsProviderList"></div>
      <div class="sb-pop-foot">
        <button type="button" class="sb-acc-link" id="btnAccOpenQuotaSync">Usage & Sync ↗</button>
      </div>
    `;
    document.body.appendChild(pop);

    const list = $("accountsProviderList")!;

    // Order in popup: 1. GitHub (top) -> 2. Gemini -> 3. Claude
    const ghRow = document.createElement("div");
    ghRow.className = "auth-row";
    ghRow.id = "githubSyncAuthRow";
    ghRow.innerHTML = `
      <button class="footer-btn auth-card" id="btnGithubSyncLogin" title="Connect GitHub Secret Gist to auto-sync your PCs">
        <span class="auth-card-top">
          <span class="dot warn" id="ghSyncDot"></span>
          <span class="auth-prov-tag gh">GitHub</span>
          <span class="auth-name" id="ghSyncLabel">Not connected</span>
        </span>
        <span class="auth-card-sub" id="ghSyncSub">
          <span class="auth-plan" id="ghSyncPlan">PC Sync</span>
          <span class="q-sep">·</span>
          <span id="ghSyncMeta">Secret Gist</span>
        </span>
      </button>
      <button class="logout-btn" id="btnGithubSyncLogout" style="display:none;" title="Disconnect GitHub Sync">logout</button>
    `;
    list.appendChild(ghRow);
    list.appendChild(googleRow);

    const claudeRow = document.createElement("div");
    claudeRow.className = "auth-row";
    claudeRow.id = "claudeAuthRow";
    claudeRow.innerHTML = `
      <button class="footer-btn auth-card" id="btnClaudeLogin" title="Connect Claude account">
        <span class="auth-card-top">
          <span class="dot warn" id="claudeAuthDot"></span>
          <span class="auth-prov-tag cld">Claude</span>
          <span class="auth-name" id="claudeAuthLabel">checking...</span>
        </span>
        <span class="auth-card-sub" id="claudeQuotaSub">
          <span class="auth-plan" id="claudeQuotaPlan">...</span>
          <span class="q-sep">·</span>
          <span id="claudeQuotaRem">--</span>
        </span>
      </button>
      <button class="logout-btn" id="btnClaudeLogout" style="display:none;" title="Sign out of Claude">logout</button>
    `;
    list.appendChild(claudeRow);

    $("btnClaudeLogin")?.addEventListener("click", () => void handleClaudeLoginClick());
    $("btnClaudeLogout")?.addEventListener("click", () => void handleClaudeLogoutClick());
    $("btnGithubSyncLogin")?.addEventListener("click", () => void openGithubSyncModal());
    $("btnGithubSyncLogout")?.addEventListener("click", () => void handleGithubSyncLogout());
    void refreshGithubSyncStatus();

    accBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggleAccountsPopover();
    });

    $("btnAccOpenQuotaSync")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggleAccountsPopover(false);
      const ws = (window as unknown as { pidevWorkspace?: { openQuotaPopover?: () => void } }).pidevWorkspace;
      ws?.openQuotaPopover?.();
    });

    document.addEventListener("click", (ev) => {
      if (!S.accountsPopOpen) return;
      const target = ev.target as Node;
      if (!pop.contains(target) && !accBtn.contains(target)) {
        toggleAccountsPopover(false);
      }
    });
    window.addEventListener("resize", () => {
      if (S.accountsPopOpen) positionSidebarPopover(pop, accBtn, 410);
    });

    const authDot = $("authDot");
    if (authDot) {
      const obs = new MutationObserver(() => updateAccountsButtonSummary());
      obs.observe(authDot, { attributes: true, attributeFilter: ["class"] });
    }
  }

  applyEngine();
  renderClaudeAuthRow();
  updateAccountsButtonSummary();
}

function renderClaudeAuthRow(): void {
  const dot = $("claudeAuthDot");
  const label = $("claudeAuthLabel");
  const btn = $("btnClaudeLogin");
  const logoutBtn = $("btnClaudeLogout");
  const planEl = $("claudeQuotaPlan");
  const remEl = $("claudeQuotaRem");
  if (!dot || !label || !btn || !logoutBtn) return;

  const auth = S.claudeAuth;
  const usage = S.claudeUsage;
  if (!S.claudeInstalled) {
    dot.className = "dot warn";
    label.textContent = "Not installed";
    if (planEl) planEl.textContent = "No CLI";
    if (remEl) remEl.textContent = "--";
    btn.title = "Click to install & sign in to Claude Code CLI";
    logoutBtn.style.display = "none";
    updateAccountsButtonSummary();
    return;
  }
  if (auth?.loggedIn) {
    dot.className = "dot ok";
    const display =
      auth.email ||
      auth.orgName ||
      (auth.subscriptionType ? `Claude (${auth.subscriptionType})` : "Connected");
    label.textContent = display;
    const planShort = formatClaudePlan(auth.subscriptionType);
    if (planEl) planEl.textContent = planShort;
    const totalTok = usage ? usage.inputTokens + usage.outputTokens : 0;
    if (remEl) {
      remEl.textContent =
        usage && usage.requests > 0
          ? `${formatCompactTokens(totalTok)} tok · ${usage.requests} reqs`
          : "Connected";
    }
    const tipLines = [
      `요금제: Claude ${planShort}`,
      `계정: ${display}`,
      usage && usage.requests > 0
        ? `이번 세션 사용량: ${formatCompactTokens(totalTok)} tok (in ${formatCompactTokens(usage.inputTokens)} · out ${formatCompactTokens(usage.outputTokens)} · ${usage.requests}회)`
        : "이번 세션 사용량: 0 tok",
      "※ Claude CLI는 공식적으로 남은 쿼터(%) 조회 API를 제공하지 않습니다.",
      "클릭하여 상태를 새로고침합니다.",
    ];
    btn.title = tipLines.join("\n");
    logoutBtn.style.display = "inline-flex";
  } else {
    dot.className = "dot warn";
    label.textContent = "Sign in";
    if (planEl) planEl.textContent = "Not signed in";
    if (remEl) remEl.textContent = "--";
    btn.title = "Sign in with Claude CLI (claude auth login)";
    logoutBtn.style.display = "none";
  }
  updateAccountsButtonSummary();
}

async function refreshGithubSyncStatus(): Promise<void> {
  try {
    const r = await api<{
      ok: boolean;
      config?: { provider: string; hasGistToken: boolean; ghCliTokenAvailable: boolean; gistId?: string };
      machines?: Array<{ machineId: string }>;
    }>("/api/sync/status");
    S.ghSyncConnected = Boolean(r.config?.provider === "gist" && r.config?.hasGistToken);
    S.ghCliAvailable = Boolean(r.config?.ghCliTokenAvailable);
    S.ghSyncMachineCount = Array.isArray(r.machines) ? r.machines.length : 0;
  } catch {
    S.ghSyncConnected = false;
  }
  renderGithubSyncRow();
}

function renderGithubSyncRow(): void {
  const dot = $("ghSyncDot");
  const label = $("ghSyncLabel");
  const plan = $("ghSyncPlan");
  const meta = $("ghSyncMeta");
  const logoutBtn = $("btnGithubSyncLogout");
  if (!dot || !label || !logoutBtn) return;

  if (S.ghSyncConnected) {
    dot.className = "dot ok";
    label.textContent = "Connected";
    if (plan) plan.textContent = "PC Sync";
    if (meta) meta.textContent = S.ghSyncMachineCount > 0 ? `${S.ghSyncMachineCount} PC(s) · Secret Gist` : "Secret Gist";
    logoutBtn.style.display = "inline-flex";
  } else {
    dot.className = "dot warn";
    label.textContent = "Sign in";
    if (plan) plan.textContent = "PC Sync";
    if (meta) meta.textContent = S.ghCliAvailable ? "gh CLI ready" : "Secret Gist";
    logoutBtn.style.display = "none";
  }
  updateAccountsButtonSummary();
}

async function handleGithubSyncLogout(): Promise<void> {
  try {
    await api("/api/sync/config", { provider: "none", gistToken: "" });
    await refreshGithubSyncStatus();
    toast("GitHub PC Sync disconnected.");
  } catch (e) {
    toast((e as Error).message, true);
  }
}

async function openGithubSyncModal(): Promise<void> {
  toggleAccountsPopover(false);
  await refreshGithubSyncStatus();
  let modal = $("githubSyncModal");
  if (!modal) {
    modal = document.createElement("div");
    modal.id = "githubSyncModal";
    modal.className = "modal-backdrop";
    modal.innerHTML = `
      <div class="modal" style="width:460px;">
        <div class="modal-hdr">
          <h3>GITHUB PC SYNC</h3>
          <button type="button" class="icon-btn" id="btnCloseGhSyncModal" aria-label="Close">×</button>
        </div>
        <div style="font-size:12px; color:var(--muted); line-height:1.55; margin-bottom:10px;">
          Connect your GitHub account to automatically discover and sync your PCs via a private Secret Gist (independent from your AI model accounts).
        </div>
        <div style="display:flex; gap:6px; margin-bottom:10px; flex-wrap:wrap;">
          <button type="button" class="cli-btn" id="btnGhOpenWeb" style="min-width:116px; justify-content:center;">Open GitHub</button>
          <button type="button" class="cli-btn" id="btnGhSyncUseCli" style="min-width:150px; justify-content:center;">Use gh CLI Auth</button>
        </div>
        <input
          type="password"
          class="modal-input"
          id="ghSyncTokenInput"
          placeholder="Or paste GitHub Personal Access Token (gist scope)"
          autocomplete="off"
          spellcheck="false"
          style="margin-bottom:8px; font-family:var(--mono); font-size:12px;"
        />
        <div id="ghSyncStatusText" class="check-detail" style="height:36px; line-height:18px; overflow:hidden; margin-bottom:10px;"></div>
        <div style="display:flex; justify-content:flex-end; gap:8px;">
          <button type="button" class="cli-btn gh-modal-btn" id="btnCancelGhSync">Cancel</button>
          <button type="button" class="send-btn gh-modal-btn" id="btnSubmitGhSync">Connect</button>
        </div>
      </div>`;
    document.body.appendChild(modal);

    const close = () => modal?.classList.remove("open");
    modal.addEventListener("click", (e) => {
      if (e.target === modal) close();
    });
    $("btnCloseGhSyncModal")?.addEventListener("click", close);
    $("btnCancelGhSync")?.addEventListener("click", close);
    $("btnGhOpenWeb")?.addEventListener("click", () => {
      const ghTokenUrl = "https://github.com/settings/tokens/new?scopes=gist&description=pidev-pc-sync";
      const desktop = (window as unknown as { pidevDesktop?: { openExternal?: (url: string) => Promise<void> } }).pidevDesktop;
      if (desktop?.openExternal) {
        void desktop.openExternal(ghTokenUrl);
      } else {
        window.open(ghTokenUrl, "_blank", "noopener");
      }
    });

    const doConnect = async (token: string) => {
      const status = $("ghSyncStatusText");
      const subBtn = $("btnSubmitGhSync") as HTMLButtonElement | null;
      const cliBtn = $("btnGhSyncUseCli") as HTMLButtonElement | null;
      if (subBtn) subBtn.disabled = true;
      if (cliBtn) cliBtn.disabled = true;
      if (status) status.textContent = "Connecting to GitHub Secret Gist and discovering your PCs...";
      try {
        await api("/api/sync/config", { provider: "gist", gistToken: token });
        const syncRes = await api<{ ok: boolean; error?: string }>("/api/sync/now", {});
        if (!syncRes.ok) throw new Error(syncRes.error || "GitHub Gist sync failed");
        await refreshGithubSyncStatus();
        if (status) status.textContent = "Connected! Your PCs will auto-sync via Secret Gist.";
        toast("GitHub PC Sync connected.");
        close();
      } catch (e) {
        if (status) status.textContent = `Failed: ${(e as Error).message}`;
      } finally {
        if (subBtn) subBtn.disabled = false;
        if (cliBtn) cliBtn.disabled = !S.ghCliAvailable;
      }
    };

    $("btnGhSyncUseCli")?.addEventListener("click", () => void doConnect(""));
    $("btnSubmitGhSync")?.addEventListener("click", () => {
      const tok = (($("ghSyncTokenInput") as HTMLInputElement | null)?.value || "").trim();
      if (!tok && !S.ghCliAvailable) {
        const st = $("ghSyncStatusText");
        if (st) st.textContent = "Enter a GitHub token with 'gist' scope or sign in with gh CLI.";
        return;
      }
      void doConnect(tok);
    });
  }

  const cliBtn = $("btnGhSyncUseCli") as HTMLButtonElement | null;
  const tokInp = $("ghSyncTokenInput") as HTMLInputElement | null;
  const status = $("ghSyncStatusText");
  if (tokInp) tokInp.value = "";
  if (cliBtn) {
    cliBtn.disabled = !S.ghCliAvailable;
    cliBtn.textContent = S.ghCliAvailable ? "Use gh CLI Auth" : "gh CLI Not Signed In";
  }
  if (status) {
    status.textContent = S.ghSyncConnected
      ? "GitHub Secret Gist sync is active. You can update your token or re-sync."
      : S.ghCliAvailable
        ? "gh CLI login detected. Click Use gh CLI Auth for 1-click setup."
        : "Paste a GitHub Personal Access Token (gist scope) to link your PCs.";
  }
  modal.classList.add("open");
}

function openClaudeInstallModal(): void {
  toggleAccountsPopover(false);
  let modal = $("claudeInstallModal");
  if (!modal) {
    modal = document.createElement("div");
    modal.id = "claudeInstallModal";
    modal.className = "modal-backdrop";
    modal.innerHTML = `
      <div class="modal" style="width:460px;">
        <div class="modal-hdr">
          <h3>CLAUDE CODE LOGIN</h3>
          <button type="button" class="icon-btn" id="btnCloseClaudeInstallModal" aria-label="Close">×</button>
        </div>
        <div style="font-size:12px; color:var(--muted); line-height:1.55; margin-bottom:12px;">
          Claude Code CLI (<code>@anthropic-ai/claude-code</code>) is required to sign in and run Claude sessions.
        </div>
        <div style="display:flex; gap:6px; margin-bottom:10px; flex-wrap:wrap;">
          <button type="button" class="cli-btn" id="btnModalInstallClaude" style="min-width:152px; justify-content:center;">Install Claude Code</button>
        </div>
        <div id="claudeInstallStatus" class="check-detail" style="height:36px; line-height:18px; overflow:hidden; margin-bottom:10px;">
          Claude Code CLI is not installed. Click Install Claude Code to set it up automatically.
        </div>
        <div style="display:flex; justify-content:flex-end; gap:8px;">
          <button type="button" class="cli-btn" id="btnCancelClaudeInstall">Cancel</button>
        </div>
      </div>`;
    document.body.appendChild(modal);

    const close = () => modal?.classList.remove("open");
    modal.addEventListener("click", (e) => {
      if (e.target === modal) close();
    });
    $("btnCloseClaudeInstallModal")?.addEventListener("click", close);
    $("btnCancelClaudeInstall")?.addEventListener("click", close);
    $("btnModalInstallClaude")?.addEventListener("click", async () => {
      const btn = $("btnModalInstallClaude") as HTMLButtonElement | null;
      const status = $("claudeInstallStatus");
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Installing...";
      }
      if (status) status.textContent = "Installing Claude Code CLI... Please wait.";
      try {
        const r = await api<{ ok: boolean; installed?: boolean; error?: string }>(
          "/api/setup/install-cli",
          { tool: "claude" }
        );
        if (!r.ok || !r.installed) {
          throw new Error(r.error || "Claude CLI installation failed");
        }
        await refreshState();
        if (status) status.textContent = "Installed! Opening Claude sign-in...";
        close();
        await api("/api/auditor/claude-auth/login", {});
        toast("Complete Claude sign-in in your browser.");
      } catch (e) {
        if (status) status.textContent = `Install failed: ${(e as Error).message}`;
        if (btn) {
          btn.disabled = false;
          btn.textContent = "Install Claude Code";
        }
      }
    });
  }

  const btn = $("btnModalInstallClaude") as HTMLButtonElement | null;
  const status = $("claudeInstallStatus");
  if (btn) {
    btn.disabled = false;
    btn.textContent = "Install Claude Code";
  }
  if (status) {
    status.textContent = "Claude Code CLI is not installed. Click Install Claude Code to set it up automatically.";
  }
  modal.classList.add("open");
}

async function handleClaudeLoginClick(): Promise<void> {
  if (!S.claudeInstalled) {
    openClaudeInstallModal();
    return;
  }
  if (S.claudeAuth?.loggedIn) {
    try {
      const r = await api<{ auth: ClaudeAuthInfo }>("/api/auditor/claude-auth/status");
      S.claudeAuth = r.auth;
      renderClaudeAuthRow();
      toast(`Claude 계정 확인됨: ${r.auth.email || r.auth.orgName || "연동됨"}`);
    } catch (e) {
      toast((e as Error).message, true);
    }
    return;
  }
  try {
    await api("/api/auditor/claude-auth/login", {});
    toast("브라우저에서 Claude 계정 로그인을 완료하면 자동으로 반영됩니다.");
  } catch (e) {
    toast((e as Error).message, true);
  }
}

async function handleClaudeLogoutClick(): Promise<void> {
  if (!confirm("Claude 계정에서 로그아웃할까요?")) return;
  try {
    const r = await api<{ auth: ClaudeAuthInfo }>("/api/auditor/claude-auth/logout", {});
    S.claudeAuth = r.auth;
    renderClaudeAuthRow();
    toast("Claude 계정에서 로그아웃되었습니다.");
  } catch (e) {
    toast((e as Error).message, true);
  }
}

function injectSettingsToggle(): void {
  const list = $("modalDoctorList");
  if (!list || $("chkAutoAudit")) return;
  const row = document.createElement("label");
  row.className = "aud-setting";
  row.innerHTML = `<input type="checkbox" id="chkAutoAudit" /> 구현 완료 후 자동 분석 실행 (패치·검증 직후 독립 분석 자동 호출)`;
  list.after(row);
  const chk = $("chkAutoAudit") as HTMLInputElement;
  chk.checked = S.autoAudit;
  chk.addEventListener("change", async () => {
    try {
      await api("/api/settings", { autoAuditAfterImplement: chk.checked });
      S.autoAudit = chk.checked;
      toast(chk.checked ? "자동 분석 ON" : "자동 분석 OFF");
    } catch (e) {
      chk.checked = !chk.checked;
      toast((e as Error).message, true);
    }
  });
}

// ---------------------------------------------------------------------------
// State sync & SSE events
// ---------------------------------------------------------------------------

async function refreshState(): Promise<void> {
  try {
    const url = `/api/auditor/state${S.convId ? `?conversationId=${encodeURIComponent(S.convId)}` : ""}`;
    const r = await api<{
      claude: { installed: boolean; version: string | null; auth?: ClaudeAuthInfo; usage?: ClaudeUsageInfo };
      autoAudit: boolean;
      changedFiles?: Array<{ path: string; status: string }>;
      scopeDir?: string | null;
      scopeRelPrefix?: string;
      claudeTabs?: ClaudeTabBucket | null;
      snapshot: PidevStateSnapshot | null;
    }>(url);
    S.claudeInstalled = r.claude.installed;
    S.claudeVersion = r.claude.version || "";
    S.claudeAuth = r.claude.auth || null;
    S.claudeUsage = r.claude.usage || null;
    S.changedFiles = Array.isArray(r.changedFiles) ? r.changedFiles : [];
    S.scopeDir = r.scopeDir || r.snapshot?.workspaceRoot || null;
    S.scopeRelPrefix = r.scopeRelPrefix || "";
    S.autoAudit = r.autoAudit;
    S.snapshot = r.snapshot;
    if (S.convId && !S.hydratedConvs.has(S.convId)) {
      S.hydratedConvs.add(S.convId);
      if (r.claudeTabs && Array.isArray(r.claudeTabs.tabs)) {
        const cleaned: ClaudeTabBucket = {
          activeTabId: r.claudeTabs.activeTabId || "",
          tabs: r.claudeTabs.tabs.map((t) => ({
            ...t,
            items: (t.items || []).filter((it) => !(it.kind === "claude" && it.pending)),
          })),
        };
        S.tabBuckets.set(S.convId, cleaned);
      }
    }
    const chk = $("chkAutoAudit") as HTMLInputElement | null;
    if (chk) chk.checked = S.autoAudit;
    applyEngine();
    renderClaudeAuthRow();
    syncHeaderButtons();
    if ((S.activeWf === "claude" || S.activeWf === "hub") && $("wfPanel")?.classList.contains("show")) renderPanel();
  } catch {
    // server restarting; next poll retries
  }
}

function onAuditorEvent(ev: MessageEvent): void {
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(ev.data) as Record<string, unknown>;
  } catch {
    return;
  }
  const type = d.type as string;
  if (type === "claude_auth_done") {
    if (d.auth) S.claudeAuth = d.auth as ClaudeAuthInfo;
    renderClaudeAuthRow();
    if (S.claudeAuth?.loggedIn) {
      toast(`Claude 로그인 완료: ${S.claudeAuth.email || S.claudeAuth.orgName || "연동됨"}`);
    }
    return;
  }
  if (type === "job_done") {
    const jobId = d.jobId as string;
    const result = (d.result as Record<string, unknown>) || { ok: false, error: "결과 없음" };
    const waiter = S.jobs.get(jobId);
    if (waiter) {
      S.jobs.delete(jobId);
      waiter.resolve(result);
    } else {
      S.earlyJobResults.set(jobId, result);
      setTimeout(() => S.earlyJobResults.delete(jobId), 60_000);
    }
    if (d.kind === "audit" && !result.ok) {
      S.auditRunning = false;
      S.auditProgressText = "";
      if (d.conversationId === S.convId) {
        clearPendingAudit(String(result.error || "알 수 없는 오류"));
        toast(`Analyze 실패: ${result.error}`, true);
        renderPanel();
      }
    }
    return;
  }
  if (d.conversationId !== S.convId) return;
  if (type === "audit_started") {
    S.auditRunning = true;
    S.auditAutoFix = Boolean(d.autoFix);
    if (!S.auditStartedAt) S.auditStartedAt = Date.now();
    S.auditProgressText = S.auditAutoFix ? "Auto Fix 시작..." : "로컬 팩트 수집 및 분석 실행 중...";
    if (!S.auditSteps.length) S.auditSteps = [S.auditProgressText];
    showPendingAudit();
    renderPanel();
  } else if (type === "audit_progress") {
    if (typeof d.detail === "string") {
      S.auditProgressText = d.detail;
      if (S.auditSteps[S.auditSteps.length - 1] !== d.detail) {
        S.auditSteps.push(d.detail);
      }
      const pending = document.querySelector("#chatLog .aud-live .aud-pending");
      if (pending) pending.textContent = d.detail;
      if (S.activeWf === "claude") {
        renderClaudePane();
      }
    }
  } else if (type === "audit_done") {
    S.auditRunning = false;
    S.auditProgressText = "";
    S.auditSteps = [];
    S.auditStartedAt = 0;
    clearPendingAudit();
    const report = d.report as AuditReport;
    const speaker = (d.speaker as string) || "claude";
    S.host?.appendMsg("assistant", `<!--pidev:speaker=${speaker};audit=${report.id}-->\n${String(d.summaryMarkdown || "")}`, true);
    S.host?.scrollChatToBottom(false);
    S.selected = new Set(report.parsed.findings.filter((f) => f.severity !== "NIT").map((f) => f.id));
    attachReportToActiveTab(report);
    void refreshState().then(() => {
      openWf("claude");
      const log = $("audChatLog");
      if (log) log.scrollTop = log.scrollHeight;
    });
  } else if (type === "autofix_done") {
    S.auditRunning = false;
    S.auditProgressText = "";
    S.auditSteps = [];
    S.auditStartedAt = 0;
    clearPendingAudit();
    const report = d.report as AuditReport;
    const summaryText = String(d.summaryText || "");
    const detailMarkdown = String(d.detailMarkdown || `### Auto Fix\n\n${summaryText}`);
    const cpId = typeof d.checkpointId === "string" ? d.checkpointId : null;
    const cpFiles = Array.isArray(d.checkpointFiles) ? (d.checkpointFiles as string[]) : [];
    S.host?.appendMsg(
      "assistant",
      `<!--pidev:speaker=gemini;audit=${report.id}-->\n### Auto Fix\n\n${summaryText}`,
      true
    );
    S.host?.scrollChatToBottom(false);
    const tab = activeClaudeTab();
    tab.items.push({
      kind: "claude",
      id: uuid(),
      text: detailMarkdown,
      meta: `Auto Fix · 상세 수정 내역${cpId ? " · 백업 저장됨" : ""}`,
      hideForward: true,
      checkpointId: cpId,
      checkpointFiles: cpFiles,
    });
    saveBuckets();
    void refreshState().then(() => {
      openWf("claude");
      const log = $("audChatLog");
      if (log) log.scrollTop = log.scrollHeight;
    });
  } else if (type === "rolled_back") {
    void refreshState();
  }
}

function attachHost(host: PidevHost): void {
  if (S.host) return;
  S.host = host;
  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.appendChild(style);
  injectComposer();
  injectWorkflowPane();
  injectAccountRows();
  injectSettingsToggle();
  host.es.addEventListener("auditor", onAuditorEvent as EventListener);
  S.convId = host.getState().activeConversationId;
  void refreshState();
  window.setInterval(() => {
    if (S.auditRunning && S.auditStartedAt) {
      const el = $("audLiveElapsed");
      if (el) el.textContent = `${Math.max(0, Math.floor((Date.now() - S.auditStartedAt) / 1000))}s`;
    }
    const cur = host.getState().activeConversationId;
    if (cur !== S.convId) {
      S.convId = cur;
      S.selected.clear();
      S.auditRunning = false;
      S.auditProgressText = "";
      S.auditSteps = [];
      S.auditStartedAt = 0;
      S.renamingTabId = null;
      void refreshState();
    }
  }, 700);
}

function onFileViewerOpen(): void {
  if (S.activeWf !== "file" && $("wfTabs")) openWf("file");
}

function onViewerClosed(): void {
  S.activeWf = "file";
  $("wfTabs")?.classList.remove("show");
  $("wfPanel")?.classList.remove("show");
  setFileViewVisible(true);
}

(window as unknown as { pidevAuditor: unknown }).pidevAuditor = {
  attachHost,
  extractSpeaker,
  decorateMessage,
  shouldHandleComposer,
  sendFromComposer,
  onFileViewerOpen,
  onViewerClosed,
  openWf,
  openChat,
};
