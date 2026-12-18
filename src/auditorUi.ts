/**
 * pidev Auditor UI (browser IIFE bundle → public/bundle/auditor-ui.js)
 *
 * Additive layer on top of public/index.html:
 *  - Composer: [engine: Gemini | Claude] + Claude-specific [model · mode · think] slots
 *  - Timeline: speaker badges, audit banner + summary card with @claude / To: Claude / [감사 리포트 보기]
 *  - Right pane workflow tabs: [파일] [도면] [감사 리포트] [Claude 대화]
 *  - Settings: "구현 완료 후 자동 감사 실행" switch
 * The host page exposes `window.pidevHost`; this module never re-implements existing viewers.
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
}

type WfTab = "file" | "blueprint" | "picker" | "report" | "chat";
type Engine = "gemini" | "claude";

interface ChatMsg {
  role: "user" | "claude";
  text: string;
  meta?: string;
  pending?: boolean;
}

interface ChatState {
  sessionId: string;
  resumed: boolean;
  messages: ChatMsg[];
  contexts: { decisions: boolean; task: boolean; audit: boolean; diff: boolean; openFile: boolean };
  focusFindingId: string | null;
}

const SPEAKER_RE = /^<!--pidev:speaker=([\w-]+)(?:;audit=([\w.-]+))?-->\s*\n?/;

interface ClaudeAuthInfo {
  installed: boolean;
  loggedIn: boolean;
  email: string | null;
  orgName: string | null;
  subscriptionType: string | null;
  authMethod: string | null;
  error?: string;
}

const S = {
  host: null as PidevHost | null,
  convId: null as string | null,
  snapshot: null as PidevStateSnapshot | null,
  claudeInstalled: false,
  claudeVersion: "" as string,
  claudeAuth: null as ClaudeAuthInfo | null,
  changedFiles: [] as Array<{ path: string; status: string }>,
  scopeDir: null as string | null,
  scopeRelPrefix: "" as string,
  autoAudit: false,
  activeWf: "file" as WfTab,
  docTab: "task" as "task" | "decisions",
  drafts: { task: null as string | null, decisions: null as string | null },
  selected: new Set<string>(),
  engine: (localStorage.getItem("pidev.engine") === "claude" ? "claude" : "gemini") as Engine,
  chats: new Map<string, ChatState>(),
  jobs: new Map<string, { resolve: (v: Record<string, unknown>) => void }>(),
  earlyJobResults: new Map<string, Record<string, unknown>>(),
  busy: new Set<string>(),
  auditRunning: false,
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

function chatState(): ChatState {
  const key = S.convId || "_";
  let st = S.chats.get(key);
  if (!st) {
    st = {
      sessionId: uuid(),
      resumed: false,
      messages: [],
      contexts: { decisions: true, task: true, audit: false, diff: false, openFile: false },
      focusFindingId: null,
    };
    S.chats.set(key, st);
  }
  return st;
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
// Styles
// ---------------------------------------------------------------------------

const CSS = `
.spk-badge{display:inline-flex;align-items:center;gap:4px;font-family:var(--sans);font-size:10.5px;font-weight:700;letter-spacing:.02em;padding:1px 8px;border-radius:999px;margin-bottom:6px;border:1px solid}
.spk-gemini{color:#3730a3;background:#eef2ff;border-color:#c7d2fe}
.spk-claude{color:#9a3412;background:#fff7ed;border-color:#fdba74}
.spk-auditor{color:#115e59;background:#f0fdfa;border-color:#99f6e4}
.msg.assistant.speaker-claude{border-left:3px solid #fb923c;padding-left:12px}
.msg.assistant.speaker-auditor{border-left:3px solid #2dd4bf;padding-left:12px}
.aud-banner{max-width:1040px;width:100%;margin:6px auto 2px;display:flex;align-items:center;gap:10px;font-family:var(--sans);font-size:11px;color:var(--muted)}
.aud-banner:before,.aud-banner:after{content:"";flex:1;border-top:1px dashed var(--border-strong)}
.aud-banner b{color:#9a3412;font-weight:700}
.aud-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.aud-btn{height:26px;padding:0 10px;border-radius:7px;border:1px solid var(--border-strong);background:var(--bg-panel);color:var(--text-strong);font-family:var(--sans);font-size:11.5px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:4px;transition:background .12s,border-color .12s}
.aud-btn:hover:not(:disabled){border-color:var(--accent);background:var(--accent-soft)}
.aud-btn:disabled{opacity:.45;cursor:not-allowed}
.aud-btn.primary{background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff;border-color:transparent}
.aud-btn.claude{color:#9a3412;border-color:#fdba74;background:#fff7ed}
.aud-btn.danger{color:#be123c;border-color:#fda4af;background:#fff1f2}
.aud-btn.ok{color:#047857;border-color:#6ee7b7;background:#ecfdf5}
.aud-pending{font-size:12.5px;color:var(--muted);padding:6px 2px}
.wf-tabs{display:flex;gap:6px;padding:6px 10px;border-bottom:1px solid var(--border);background:#fff;flex-shrink:0}
.wf-tab{height:26px;padding:0 11px;border-radius:999px;border:1px solid var(--border-strong);background:var(--bg-panel);color:var(--muted);font-family:var(--sans);font-size:11.5px;font-weight:600;cursor:pointer;line-height:1.4}
.wf-tab.active{color:#3730a3;border-color:#818cf8;background:var(--accent-soft)}
.wf-tab .dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:#f97316;margin-left:5px;vertical-align:middle}
.wf-panel{flex:1;min-height:0;display:none;flex-direction:column;overflow:hidden;background:var(--bg-elev,#fff)}
.wf-panel.show{display:flex}
.wf-scroll{flex:1;min-height:0;overflow-y:auto;padding:12px 14px 16px;display:flex;flex-direction:column;gap:12px}
.wf-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 14px;border-bottom:1px solid var(--border);flex-shrink:0;flex-wrap:wrap}
.wf-title{font-family:var(--sans);font-size:13px;font-weight:700;color:var(--text-strong)}
.wf-sub{font-size:10.5px;color:var(--muted);font-weight:500;margin-left:6px}
.wf-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.wf-subtabs{display:flex;gap:6px;padding:8px 14px 0;flex-shrink:0}
.wf-editor{flex:1;min-height:0;margin:8px 14px;border:1px solid var(--border-strong);border-radius:10px;padding:10px 12px;font-family:var(--mono);font-size:12.5px;line-height:1.6;resize:none;outline:none;background:var(--bg-panel);color:var(--text-strong)}
.wf-editor:focus{border-color:var(--accent)}
.wf-foot{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:0 14px 10px;flex-shrink:0}
.wf-status{font-size:11px;color:var(--muted)}
.wf-empty{padding:28px 18px;text-align:center;color:var(--muted);font-size:12.5px;line-height:1.7}
.aud-card{border:1px solid var(--border);border-radius:12px;background:#fff;box-shadow:var(--shadow-xs);overflow:hidden}
.aud-card-h{padding:9px 12px;border-bottom:1px solid var(--border);font-family:var(--sans);font-size:12px;font-weight:700;color:var(--text-strong);display:flex;justify-content:space-between;align-items:center;gap:6px;background:#f8fafd}
.aud-card-b{padding:10px 12px;font-size:12.5px;line-height:1.6;color:var(--text)}
.aud-verdict{font-size:13.5px;font-weight:600;color:var(--text-strong);line-height:1.55}
.aud-pill{display:inline-flex;align-items:center;gap:4px;padding:1px 8px;border-radius:999px;font-size:10.5px;font-weight:700;border:1px solid;font-family:var(--sans);line-height:1.5;white-space:nowrap}
.p-ok{color:#047857;background:#ecfdf5;border-color:#6ee7b7}
.p-warn{color:#b45309;background:#fffbeb;border-color:#fcd34d}
.p-err{color:#be123c;background:#fff1f2;border-color:#fda4af}
.p-mute{color:var(--muted);background:var(--bg-panel);border-color:var(--border-strong)}
.p-crit{color:#fff;background:#e11d48;border-color:#e11d48}
.p-nit{color:#475569;background:#f1f5f9;border-color:#cbd5e1}
.aud-badges{display:flex;flex-wrap:wrap;gap:6px}
.aud-list{margin:6px 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:4px}
.aud-list li{font-size:12px}
.aud-ptr{font-family:var(--mono);font-size:11px;color:#0369a1;background:#e0f2fe;border:1px solid #7dd3fc;border-radius:6px;padding:0 6px;cursor:pointer;line-height:1.6;display:inline-block}
.aud-ptr:hover{background:#bae6fd}
.aud-flow{display:flex;flex-direction:column;gap:4px;margin:4px 0 0;padding:0;list-style:none;counter-reset:fl}
.aud-flow li{counter-increment:fl;padding:5px 8px 5px 30px;border-radius:8px;background:var(--bg-panel);position:relative;font-size:12px}
.aud-flow li:before{content:counter(fl);position:absolute;left:8px;top:5px;font-weight:700;color:var(--muted);font-size:11px}
.aud-flow li.dev{background:#fff7ed;border:1px solid #fdba74}
.aud-flow li .note{display:block;color:#9a3412;font-size:11px;margin-top:2px}
.aud-agreed{font-size:11.5px;color:var(--muted);margin:2px 0 8px;white-space:pre-wrap}
.aud-struct{font-family:var(--mono);font-size:11px;line-height:1.6;margin-top:6px}
.aud-struct .add{color:#047857}.aud-struct .rem{color:#be123c}.aud-struct .chg{color:#b45309}
.aud-find{border:1px solid var(--border);border-radius:10px;padding:8px 10px;display:flex;gap:8px;align-items:flex-start;background:#fff}
.aud-find.CRITICAL{border-color:#fda4af;background:#fff8f9}
.aud-find.WARN{border-color:#fcd34d;background:#fffdf5}
.aud-find input{margin-top:3px}
.aud-find-body{flex:1;min-width:0}
.aud-find-title{font-weight:600;color:var(--text-strong);font-size:12.5px}
.aud-find-meta{font-size:11.5px;color:var(--muted);margin-top:3px;line-height:1.55}
.aud-find-tools{display:flex;gap:6px;align-items:center;margin-top:5px;flex-wrap:wrap}
.aud-decide{display:flex;gap:6px;justify-content:flex-end;flex-wrap:wrap;padding:9px 14px;border-top:1px solid var(--border);background:#fff;flex-shrink:0}
.aud-quick-chat{display:flex;gap:6px;align-items:center;padding:8px 14px;border-top:1px solid #fed7aa;background:#fffaf5;flex-shrink:0}
.aud-quick-chat input{flex:1;min-width:0;height:30px;border:1px solid #fdba74;border-radius:8px;padding:0 10px;font-family:var(--sans);font-size:13px;background:#fff;color:var(--text-strong);outline:none}
.aud-quick-chat input:focus{border-color:#ea580c;box-shadow:0 0 0 2px rgba(251,146,60,.2)}
.aud-pre{white-space:pre-wrap;font-family:var(--mono);font-size:11px;background:var(--bg-panel);border-radius:8px;padding:8px;max-height:220px;overflow:auto;margin-top:6px}
.aud-chips{display:flex;gap:6px;flex-wrap:wrap;padding:8px 14px;border-bottom:1px solid var(--border);flex-shrink:0}
.aud-chip{height:24px;padding:0 9px;border-radius:999px;border:1px dashed var(--border-strong);background:#fff;color:var(--muted);font-size:11px;font-weight:600;cursor:pointer;font-family:var(--sans)}
.aud-chip.on{border-style:solid;border-color:#fdba74;background:#fff7ed;color:#9a3412}
.aud-focus{margin:8px 14px 0;padding:6px 10px;border-radius:8px;background:#fff7ed;border:1px solid #fdba74;font-size:11.5px;color:#9a3412;display:flex;justify-content:space-between;gap:8px;flex-shrink:0}
.aud-chat-msg{max-width:100%;border-radius:10px;padding:8px 11px;font-size:13px;line-height:1.65}
.aud-chat-msg.user{align-self:flex-end;background:linear-gradient(135deg,#eef2ff,#f5f3ff);border:1px solid #c7d2fe;white-space:pre-wrap;max-width:88%}
.aud-chat-msg.claude{background:#fff;border:1px solid #fed7aa}
.aud-chat-meta{font-size:10.5px;color:var(--muted);margin-top:4px}
.aud-composer{border-top:1px solid var(--border);padding:8px 12px 10px;display:flex;flex-direction:column;gap:6px;flex-shrink:0;background:#fff}
.aud-composer textarea{width:100%;min-height:58px;max-height:30vh;border:1px solid var(--border-strong);border-radius:10px;padding:8px 10px;font-family:var(--sans);font-size:14.5px;line-height:1.6;resize:vertical;outline:none;box-sizing:border-box}
.aud-composer textarea:focus{border-color:#fb923c}
.aud-hdr-btns{margin-left:auto;display:flex;gap:6px}
.aud-toast{position:fixed;right:18px;bottom:18px;z-index:9999;background:#111827;color:#fff;padding:9px 14px;border-radius:10px;font-size:12.5px;opacity:0;transform:translateY(8px);transition:all .18s;pointer-events:none;max-width:420px}
.aud-toast.show{opacity:1;transform:none}
.aud-toast.err{background:#be123c}
.aud-setting{display:flex;align-items:center;gap:8px;font-size:11.5px;color:var(--muted);margin:0 0 12px}
.auth-prov-tag{font-size:9.5px;font-weight:700;padding:1px 5px;border-radius:4px;flex-shrink:0;line-height:1.35;letter-spacing:.01em}
.auth-prov-tag.gem{color:#3730a3;background:#eef2ff;border:1px solid #c7d2fe}
.auth-prov-tag.cld{color:#9a3412;background:#fff7ed;border:1px solid #fdba74}
@keyframes audSlideIn{from{opacity:0;transform:translateX(22px)}to{opacity:1;transform:translateX(0)}}
#viewerPane.aud-slide-in{animation:audSlideIn .2s cubic-bezier(.16,1,.3,1)}
.aud-pick-pane{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden;font-family:var(--sans)}
.aud-pick-bar{padding:9px 14px;border-bottom:1px solid var(--border);display:flex;gap:6px;align-items:center;flex-wrap:wrap;flex-shrink:0;background:#fff}
.aud-pick-search{flex:1;min-width:140px;height:28px;border:1px solid var(--border-strong);border-radius:8px;padding:0 10px;font-size:12px;outline:none}
.aud-pick-search:focus{border-color:var(--accent)}
.aud-pick-tree{flex:1;min-height:0;overflow-y:auto;padding:6px 8px;display:flex;flex-direction:column;gap:1px}
.aud-pick-dir{font-size:12px;font-weight:600;color:var(--text-strong);padding:4px 8px;display:flex;align-items:center;gap:5px;border-radius:7px;cursor:pointer;user-select:none}
.aud-pick-dir:hover{background:#eef2ff}
.aud-pick-chev{width:14px;display:inline-flex;align-items:center;justify-content:center;color:var(--muted);font-size:11px;flex-shrink:0}
.aud-pick-ico{width:14px;height:14px;display:inline-flex;align-items:center;justify-content:center;color:var(--muted);flex-shrink:0}
.aud-pick-dir .aud-pick-ico{color:#6366f1}
.aud-pick-cnt{margin-left:auto;font-size:10.5px;font-weight:500;color:var(--subtle)}
.aud-pick-file{display:flex;align-items:center;gap:6px;padding:4px 8px;border-radius:7px;font-size:12px;color:var(--text-strong);cursor:pointer;user-select:none}
.aud-pick-file:hover{background:#f1f5f9}
.aud-pick-file .fpath{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--sans);font-size:12px}
.aud-pick-preview{opacity:0;border:none;background:transparent;color:var(--muted);cursor:pointer;font-size:11px;padding:1px 5px;border-radius:5px;flex-shrink:0;transition:opacity .12s,background .12s,color .12s}
.aud-pick-file:hover .aud-pick-preview{opacity:1}
.aud-pick-preview:hover{background:#e0e7ff;color:#3730a3}
.aud-pick-mod{font-size:10px;font-weight:700;padding:0 6px;border-radius:999px;background:#fff7ed;color:#9a3412;border:1px solid #fdba74;flex-shrink:0}
.aud-pick-focus{padding:8px 14px;border-top:1px solid var(--border);display:flex;flex-direction:column;gap:5px;background:#fafbff;flex-shrink:0}
.aud-pick-focus input{height:30px;border:1px solid var(--border-strong);border-radius:8px;padding:0 10px;font-size:12px;outline:none}
.aud-pick-focus input:focus{border-color:#fb923c}
.aud-pick-hint{font-size:11px;color:var(--muted);line-height:1.45}
.aud-pick-foot{padding:10px 14px;border-top:1px solid var(--border);display:flex;justify-content:space-between;align-items:center;gap:8px;background:#fff;flex-shrink:0;flex-wrap:wrap}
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
  b.innerHTML = `<span><b>Claude 감사 실행</b> (수신: decisions.md, task.md, git diff, 검증 결과)</span>`;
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
    bar.innerHTML = `
      <button type="button" class="aud-btn claude" data-aud="chat">@claude</button>
      <button type="button" class="aud-btn claude" data-aud="to">To: Claude</button>
      <button type="button" class="aud-btn primary" data-aud="report">Analysis Report</button>`;
    bar.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest("button");
      if (!btn) return;
      e.stopPropagation();
      const act = btn.getAttribute("data-aud");
      if (act === "report") openWf("report");
      else openChat({ withAudit: true, prefill: act === "to" ? "감사 결과에 대해: " : "" });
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
  if (!left || !modelSel || $("engineSelect")) return;
  const geminiModelField = modelSel.closest(".sel-field");
  const engineField = makeField("engine", "engineSelect", [["gemini", "Gemini"], ["claude", "Claude"]], "실행 엔진 (Gemini: 설계·구현 / Claude: 독립 감사·질의)");
  left.insertBefore(engineField, geminiModelField);

  const thinkField = $("thinkingSelect")?.closest(".sel-field");
  const cModel = makeField("model", "claudeModelSelect", [["auto", "Auto"], ["sonnet", "Sonnet"], ["opus", "Opus"], ["haiku", "Haiku"]], "Claude 모델 (Auto: 질의·일반 감사 Sonnet / 고난도 Opus)");
  const cMode = makeField("mode", "claudeModeSelect", [["auto", "Auto"], ["audit", "Audit"], ["edit", "Edit"]], "Claude 모드 (Auto: 질의·감사는 읽기 전용 Audit / 명시적 수정 지시만 체크포인트 후 Edit)");
  const cThink = makeField("think", "claudeThinkSelect", [["auto", "Auto"], ["off", "Off"], ["low", "Low"], ["medium", "Medium"], ["high", "High"]], "Claude 생각 깊이");
  for (const f of [cModel, cMode, cThink]) {
    f.classList.add("claude-slot");
    f.style.display = "none";
  }
  // Claude slots sit right after the Gemini think slot: model → mode → think
  thinkField?.after(cModel);
  cModel.after(cMode);
  cMode.after(cThink);

  for (const id of ["claudeModelSelect", "claudeModeSelect", "claudeThinkSelect"]) {
    const sel = $(id) as HTMLSelectElement;
    sel.value = localStorage.getItem(`pidev.${id}`) || "auto";
    sel.addEventListener("change", () => localStorage.setItem(`pidev.${id}`, sel.value));
  }
  const engineSel = $("engineSelect") as HTMLSelectElement;
  engineSel.addEventListener("change", () => {
    S.engine = engineSel.value === "claude" ? "claude" : "gemini";
    localStorage.setItem("pidev.engine", S.engine);
    applyEngine();
  });
  applyEngine();
}

function applyEngine(): void {
  const engineSel = $("engineSelect") as HTMLSelectElement | null;
  if (!engineSel) return;
  const claudeOpt = engineSel.querySelector('option[value="claude"]') as HTMLOptionElement;
  claudeOpt.disabled = !S.claudeInstalled;
  const field = engineSel.closest(".sel-field") as HTMLElement;
  field.title = S.claudeInstalled
    ? `실행 엔진 (Claude ${S.claudeVersion})`
    : "Claude Code CLI 미설치 — `npm i -g @anthropic-ai/claude-code` 설치 후 로그인하면 활성화됩니다 (현재 Gemini 단독 모드)";
  if (!S.claudeInstalled && S.engine === "claude") S.engine = "gemini";
  engineSel.value = S.engine;
  const isClaude = S.engine === "claude";
  for (const id of ["modelSelect", "gearSelect", "thinkingSelect"]) {
    const f = $(id)?.closest(".sel-field") as HTMLElement | null;
    if (f) f.style.display = isClaude ? "none" : "";
  }
  document.querySelectorAll<HTMLElement>(".claude-slot").forEach((f) => (f.style.display = isClaude ? "" : "none"));
  const quota = $("composerQuotaBadge");
  if (quota) quota.style.display = isClaude ? "none" : "";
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
    if (r.checkpointId) toast("Claude Edit 완료 — 수정 전 체크포인트 저장됨 ([롤백]으로 복구 가능)");
    host.scrollChatToBottom(false);
    void refreshState();
  } catch (e) {
    if (body) body.innerHTML = `<div class="aud-pending" style="color:var(--err)">오류: ${esc((e as Error).message)}</div>`;
  }
}

// ---------------------------------------------------------------------------
// Right pane workflow tabs
// ---------------------------------------------------------------------------

function injectWorkflowPane(): void {
  const pane = $("viewerPane");
  if (!pane || $("wfTabs")) return;
  const tabs = document.createElement("div");
  tabs.className = "wf-tabs";
  tabs.id = "wfTabs";
  tabs.innerHTML = `
    <button type="button" class="wf-tab" data-wf="report">Report</button>
    <button type="button" class="wf-tab" data-wf="chat">Claude</button>
    <button type="button" class="icon-btn" id="btnWfClose" title="패널 닫기" style="margin-left:auto; display:none;">×</button>`;
  tabs.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest("[data-wf]");
    if (b) openWf(b.getAttribute("data-wf") as WfTab);
  });
  pane.insertBefore(tabs, pane.firstChild);
  $("btnWfClose")?.addEventListener("click", () => {
    const host = S.host;
    if (host && host.getState().viewerTabs.length > 0) {
      openWf("file");
    } else {
      $("btnVpClose")?.click();
    }
  });
  const panel = document.createElement("div");
  panel.className = "wf-panel";
  panel.id = "wfPanel";
  pane.appendChild(panel);

  const hdr = document.querySelector(".center-hdr");
  if (hdr && !$("audHdrBtns")) {
    const g = document.createElement("div");
    g.className = "aud-hdr-btns";
    g.id = "audHdrBtns";
    g.innerHTML = `
      <button type="button" class="aud-btn" id="btnHdrReport" style="display:none;" title="최근 Analysis Report 다시 열기">Report</button>
      <button type="button" class="aud-btn claude" id="btnHdrAudit" title="현재 대화 폴더의 파일을 선택해 연결 파일(1-hop)까지 Claude가 정밀 분석합니다">Analyze</button>`;
    hdr.appendChild(g);
    $("btnHdrAudit")?.addEventListener("click", () => void openAuditPickerModal());
    $("btnHdrReport")?.addEventListener("click", () => openWf("report"));
  }
  syncHeaderButtons();
}

function syncHeaderButtons(): void {
  const btnAudit = $("btnHdrAudit") as HTMLButtonElement | null;
  if (btnAudit) {
    btnAudit.disabled = S.auditRunning || !S.convId;
    btnAudit.textContent = S.auditRunning ? "Analyzing..." : "Analyze";
  }
  const btnRep = $("btnHdrReport") as HTMLButtonElement | null;
  if (btnRep) {
    btnRep.style.display = S.snapshot?.latestAudit ? "inline-flex" : "none";
  }
}

function setFileViewVisible(visible: boolean): void {
  for (const sel of ["#viewerTabs", "#viewerPane > .vp-hdr", "#vpBody"]) {
    const el = document.querySelector<HTMLElement>(sel);
    if (el) el.style.display = visible ? "" : "none";
  }
}

function openWf(tab: WfTab): void {
  S.activeWf = tab;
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
  document.querySelectorAll<HTMLElement>("#wfTabs .wf-tab").forEach((b) =>
    b.classList.toggle("active", b.getAttribute("data-wf") === tab)
  );
  const panel = $("wfPanel")!;
  const closeBtn = $("btnWfClose");
  if (tab === "file") {
    panel.classList.remove("show");
    if (closeBtn) closeBtn.style.display = "none";
    setFileViewVisible(true);
    return;
  }
  if (closeBtn) closeBtn.style.display = "inline-grid";
  setFileViewVisible(false);
  panel.classList.add("show");
  if (tab !== "picker") renderPanel();
  else syncHeaderButtons();
}

function renderPanel(): void {
  syncHeaderButtons();
  if (S.activeWf === "blueprint") renderBlueprint();
  else if (S.activeWf === "report") renderReport();
  else if (S.activeWf === "chat") renderChat();
  const reportTab = document.querySelector('#wfTabs [data-wf="report"]');
  if (reportTab) reportTab.innerHTML = `Report${S.snapshot?.latestAudit ? '<span class="dot"></span>' : ""}`;
}

function noWorkspaceHtml(): string {
  return `<div class="wf-empty">이 대화는 프로젝트 폴더에 연결되어 있지 않습니다.<br/>좌측 탐색기에서 프로젝트 폴더(또는 하위 폴더)를 선택한 대화에서 사용할 수 있습니다.</div>`;
}

// ---- [도면]
function renderBlueprint(): void {
  const panel = $("wfPanel")!;
  if (!S.snapshot) {
    panel.innerHTML = noWorkspaceHtml();
    return;
  }
  const kind = S.docTab;
  const value = S.drafts[kind] ?? (kind === "task" ? S.snapshot.task : S.snapshot.decisions);
  panel.innerHTML = `
    <div class="wf-head">
      <div class="wf-title">도면<span class="wf-sub">${esc(S.snapshot.workspaceRoot)}/.pidev${S.snapshot.isGitRepo ? " · .git/info/exclude 등록됨" : ""}</span></div>
      <div class="wf-row">
        <button type="button" class="aud-btn" data-act="distill" ${S.busy.has("distill") ? "disabled" : ""}>${S.busy.has("distill") ? "도면 추출 중..." : "대화 결과 → 도면 반영"}</button>
        <button type="button" class="aud-btn primary" data-act="audit" ${S.auditRunning ? "disabled" : ""}>${S.auditRunning ? "감사 실행 중..." : "클로드 감사"}</button>
      </div>
    </div>
    <div class="wf-subtabs">
      <button type="button" class="wf-tab ${kind === "task" ? "active" : ""}" data-doc="task">task.md${S.drafts.task !== null ? " •" : ""}</button>
      <button type="button" class="wf-tab ${kind === "decisions" ? "active" : ""}" data-doc="decisions">decisions.md${S.drafts.decisions !== null ? " •" : ""}</button>
    </div>
    <textarea class="wf-editor" id="wfEditor" spellcheck="false"></textarea>
    <div class="wf-foot"><span class="wf-status" id="wfStatus">${S.drafts[kind] !== null ? "저장되지 않은 변경사항" : "Ctrl+S 저장"}</span><button type="button" class="aud-btn ok" data-act="save">저장</button></div>`;
  const ed = $("wfEditor") as HTMLTextAreaElement;
  ed.value = value;
  ed.addEventListener("input", () => {
    S.drafts[kind] = ed.value;
    const st = $("wfStatus");
    if (st) st.textContent = "저장되지 않은 변경사항";
  });
  ed.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void saveDoc();
    }
  });
  panel.querySelectorAll<HTMLElement>("[data-doc]").forEach((b) =>
    b.addEventListener("click", () => {
      S.docTab = b.getAttribute("data-doc") as "task" | "decisions";
      renderBlueprint();
    })
  );
  panel.querySelector('[data-act="save"]')?.addEventListener("click", () => void saveDoc());
  panel.querySelector('[data-act="distill"]')?.addEventListener("click", () => void distill());
  panel.querySelector('[data-act="audit"]')?.addEventListener("click", () => void openAuditPickerModal());
}

async function saveDoc(): Promise<void> {
  const kind = S.docTab;
  const ed = $("wfEditor") as HTMLTextAreaElement | null;
  if (!ed || !S.convId) return;
  try {
    const r = await api<{ snapshot: PidevStateSnapshot }>("/api/auditor/doc", { conversationId: S.convId, kind, content: ed.value });
    S.snapshot = r.snapshot;
    S.drafts[kind] = null;
    const st = $("wfStatus");
    if (st) st.textContent = `저장됨 (${new Date().toLocaleTimeString()})`;
    renderBlueprint();
  } catch (e) {
    toast(`저장 실패: ${(e as Error).message}`, true);
  }
}

async function distill(extraText = ""): Promise<void> {
  if (!S.convId) return;
  if ((S.drafts.task !== null || S.drafts.decisions !== null) && !confirm("저장하지 않은 도면 편집 내용이 있습니다. 대화 결과로 덮어쓸까요?")) return;
  S.busy.add("distill");
  renderPanel();
  try {
    const r = await runJob("/api/auditor/distill", { conversationId: S.convId, extraText });
    if (!r.ok) throw new Error(String(r.error || "도면 추출 실패"));
    S.snapshot = r.snapshot as PidevStateSnapshot;
    S.drafts = { task: null, decisions: null };
    toast(r.decisionsUpdated ? "task.md · decisions.md 갱신 완료" : "task.md 갱신 완료");
  } catch (e) {
    toast((e as Error).message, true);
  } finally {
    S.busy.delete("distill");
    renderPanel();
  }
}

// ---- Slide-in Right-Pane File Tree Picker for `[Analyze]` (scoped to current conversation's folder & subfolders)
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

  // Pre-check git-modified files inside this conversation's folder (or open file if inside this folder)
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
        <div class="wf-title">Analyze<span class="wf-sub">${esc(scopeFolderName)}/ 하위 대상 선택</span></div>
      </div>
      <div class="aud-pick-bar">
        <input type="text" class="aud-pick-search" id="audPickSearch" placeholder="현재 폴더 하위 파일 검색..." />
        <button type="button" class="aud-btn" id="btnPickChanged">변경 (${changedMap.size})</button>
        <button type="button" class="aud-btn" id="btnPickClear">해제</button>
      </div>
      <div class="aud-pick-tree" id="audPickTree"></div>
      <div class="aud-pick-focus">
        <input type="text" id="audPickFocus" placeholder="분석 초점 (선택) — 예: 이 파일 역할이나 연결성에서 특히 볼 부분" />
        <div class="aud-pick-hint">선택 파일 원문 + import·호출 1-hop 연결 파일 시그니처까지 함께 분석합니다.</div>
      </div>
      <div class="aud-pick-foot">
        <span class="wf-status" id="audPickCount"></span>
        <div class="wf-row">
          <button type="button" class="aud-btn" id="btnPickCancel">닫기</button>
          <button type="button" class="aud-btn claude" id="btnPickStart">Analyze 시작</button>
        </div>
      </div>
    </div>`;

  const closePicker = (): void => {
    const host = S.host;
    if (host && host.getState().viewerTabs.length > 0) openWf("file");
    else $("btnVpClose")?.click();
  };
  $("btnPickCancel")?.addEventListener("click", closePicker);

  interface PickerTreeNode {
    name: string;
    relPath: string;
    isDir: boolean;
    children: PickerTreeNode[];
    descendantFiles: string[];
  }

  const FOLDER_SVG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M1.5 3.5h4.3l1.4 1.5h7.3v7.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-9Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/></svg>`;
  const FILE_SVG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M4 2h5.2L12.5 5.3V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M9 2v3.5h3.5" stroke="currentColor" stroke-width="1.2"/></svg>`;

  // Expand root + any ancestor folders of pre-checked files by default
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
      for (const ch of node.children) {
        all.push(...finalize(ch));
      }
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

    // Apply indeterminate state to partially-checked folder checkboxes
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
      cnt.textContent =
        chosen.size > 0
          ? `선택된 파일 ${chosen.size}개 (+ 1-hop 연결 파일 자동 포함)`
          : "파일 미선택 시 전체 git 변경분(diff) 기준으로 분석합니다";
    }
    if (btn) {
      btn.textContent = chosen.size > 0 ? `Analyze 시작 (${chosen.size}개)` : "전체 diff Analyze";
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
    const focusNote = ($("audPickFocus") as HTMLInputElement | null)?.value.trim() || "";
    openWf("report");
    void startAudit({ selectedFiles, focusNote });
  });

  renderTree("");
  setTimeout(() => searchInp.focus(), 40);
}

// ---- Audit start/finish
async function startAudit(opts: { selectedFiles?: string[]; focusNote?: string } = {}): Promise<void> {
  const host = S.host;
  if (!host || !S.convId) return;
  if (S.drafts.task !== null || S.drafts.decisions !== null) {
    if (!confirm("저장하지 않은 도면 편집 내용이 있습니다. 저장된 도면 기준으로 감수할까요?")) return;
  }
  try {
    S.auditRunning = true;
    renderPanel();
    const slots = S.engine === "claude" ? claudeSlots() : { model: "auto", thinking: "auto" };
    await api("/api/auditor/audit", {
      conversationId: S.convId,
      engine: "auto",
      model: slots.model,
      thinking: slots.thinking,
      selectedFiles: opts.selectedFiles,
      focusNote: opts.focusNote,
    });
  } catch (e) {
    S.auditRunning = false;
    renderPanel();
    toast(`감수 시작 실패: ${(e as Error).message}`, true);
  }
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
  card.innerHTML = `<div class="spk-badge spk-claude">Claude</div><div class="aud-pending">독립 감사 실행 중... (로컬 정적 팩트 수집 → 감사 호출)</div>`;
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
      p.textContent = `감사 실패: ${errorText}`;
      (p as HTMLElement).style.color = "var(--err)";
    }
    live.classList.remove("aud-live");
  } else {
    live.remove();
  }
}

// ---- [감사 리포트]
function severityPill(sev: string): string {
  const cls = sev === "CRITICAL" ? "p-crit" : sev === "WARN" ? "p-warn" : "p-nit";
  return `<span class="aud-pill ${cls}">${esc(sev)}</span>`;
}

function ptrHtml(file: string | null, line: number | null): string {
  if (!file) return "";
  return `<span class="aud-ptr" data-file="${esc(file)}" data-line="${line ?? ""}">${esc(file)}${line ? `:${line}` : ""}</span>`;
}

function locList(items: FactLocation[]): string {
  if (!items.length) return "";
  return `<ul class="aud-list">${items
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

function renderReport(): void {
  const panel = $("wfPanel")!;
  if (!S.snapshot) {
    panel.innerHTML = noWorkspaceHtml();
    return;
  }
  const rep = S.snapshot.latestAudit as AuditReport | null;
  if (!rep) {
    panel.innerHTML = `<div class="wf-empty">아직 Analysis Report가 없습니다.<br/>상단의 <b>Analyze</b> 버튼으로 대상 파일을 선택해 분석을 시작하세요.<br/><br/><button type="button" class="aud-btn claude" data-act="audit" ${S.auditRunning ? "disabled" : ""}>${S.auditRunning ? "Analyzing..." : "Analyze"}</button></div>`;
    panel.querySelector('[data-act="audit"]')?.addEventListener("click", () => void openAuditPickerModal());
    return;
  }
  const p = rep.parsed;
  const f = rep.localFacts;
  const t = f.tricks;
  const compCls = p.planCompliance === "MATCH" ? "p-ok" : p.planCompliance === "PARTIAL" ? "p-warn" : p.planCompliance === "DEVIATED" ? "p-err" : "p-mute";
  const compTxt = { MATCH: "도면 준수", PARTIAL: "부분 이탈", DEVIATED: "도면 이탈", UNKNOWN: "판정 불가" }[p.planCompliance];
  const v = f.verify;
  const verifyPill = !v.ran
    ? `<span class="aud-pill p-mute">검증 ${esc(v.status)}</span>`
    : v.passed
      ? `<span class="aud-pill p-ok">검증 PASS</span>`
      : `<span class="aud-pill p-err">검증 FAIL · ${v.errorCount}</span>`;
  const trick = (n: number, label: string): string => `<span class="aud-pill ${n > 0 ? "p-warn" : "p-ok"}">${label} ${n}</span>`;
  const counts = { CRITICAL: 0, WARN: 0, NIT: 0 } as Record<string, number>;
  p.findings.forEach((x) => counts[x.severity]++);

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
    : `<div style="color:var(--muted);font-size:12px">공개 시그니처·의존성 변화 없음</div>`;

  const agreed = agreedFlowLines(S.snapshot.task);
  const findingsHtml = p.findings.length
    ? p.findings
        .map(
          (x: AuditFinding) => `<div class="aud-find ${x.severity}">
          <input type="checkbox" data-fid="${esc(x.id)}" ${S.selected.has(x.id) ? "checked" : ""}/>
          <div class="aud-find-body">
            <div class="aud-find-title">${severityPill(x.severity)} ${esc(x.title)}</div>
            ${x.condition ? `<div class="aud-find-meta">발생 조건: ${esc(x.condition)}</div>` : ""}
            ${x.fix ? `<div class="aud-find-meta">수정 방향: ${esc(x.fix)}</div>` : ""}
            <div class="aud-find-tools">${ptrHtml(x.file, x.line)}<button type="button" class="aud-btn claude" data-ask="${esc(x.id)}">@claude</button></div>
          </div></div>`
        )
        .join("")
    : `<div style="color:var(--muted);font-size:12px">지적 항목 없음</div>`;

  const roles = p.fileRoles || [];
  const selFiles = rep.inputs.selectedFiles || [];
  const connFiles = rep.inputs.connectedFiles || [];
  const roleCardHtml =
    roles.length || selFiles.length || connFiles.length
      ? `<div class="aud-card"><div class="aud-card-h">감수 대상 역할 & 1-hop 연결성 <span class="wf-sub">대상 ${selFiles.length || roles.length}개 · 연결 ${connFiles.length}개</span></div><div class="aud-card-b">
          ${roles.length ? `<ul class="aud-list" style="margin-top:0">${roles.map((r) => `<li>${ptrHtml(r.file, null)} <span style="color:var(--text)">${esc(r.role)}</span></li>`).join("")}</ul>` : ""}
          ${connFiles.length ? `<div style="margin-top:8px;font-size:11px;font-weight:700;color:var(--muted)">교차 검증된 1-hop 연결 파일</div><div class="aud-badges" style="margin-top:4px">${connFiles.map((cf) => ptrHtml(cf, null)).join("")}</div>` : ""}
        </div></div>`
      : "";

  panel.innerHTML = `
    <div class="wf-head">
      <div class="wf-title">Analysis Report<span class="wf-sub">${esc(rep.engineUsed === "claude" ? rep.modelUsed : `Gemini 분리 스트림 · ${rep.modelUsed}`)} · ${new Date(rep.createdAt).toLocaleString()}</span></div>
      <div class="wf-row"><button type="button" class="aud-btn" data-act="audit" ${S.auditRunning ? "disabled" : ""}>${S.auditRunning ? "Analyzing..." : "Re-analyze"}</button></div>
    </div>
    <div class="wf-scroll">
      <div class="aud-card"><div class="aud-card-b">
        <div class="aud-verdict">${esc(p.verdict)}</div>
        <div class="aud-badges" style="margin-top:6px"><span class="aud-pill ${compCls}">${compTxt}</span><span class="aud-pill p-crit">CRITICAL ${counts.CRITICAL}</span><span class="aud-pill p-warn">WARN ${counts.WARN}</span><span class="aud-pill p-nit">NIT ${counts.NIT}</span></div>
        ${p.complianceNote ? `<div class="aud-find-meta" style="margin-top:6px">${esc(p.complianceNote)}</div>` : ""}
        ${rep.fallbackReason ? `<div class="aud-find-meta">${esc(rep.fallbackReason)}</div>` : ""}
      </div></div>

      ${roleCardHtml}

      <div class="aud-card"><div class="aud-card-h">검증 & 꼼수 스캔 <span class="wf-sub">0토큰 로컬 팩트</span></div><div class="aud-card-b">
        <div class="aud-badges">${verifyPill}${trick(t.scopeViolations.length, "범위 이탈")}${trick(t.emptyCatches.length, "빈 catch")}${trick(t.typeSuppressions.length, "타입 무시")}${trick(t.anyUsages.length, "any")}${trick(t.testSkips.length, "테스트 스킵")}${trick(t.newTodos.length, "신규 TODO")}</div>
        ${v.summary && v.ran ? `<details><summary style="cursor:pointer;font-size:11.5px;margin-top:6px">검증 로그 요약 (RTK)</summary><div class="aud-pre">${esc(v.summary)}</div></details>` : ""}
        ${locList([...t.scopeViolations, ...t.emptyCatches, ...t.typeSuppressions, ...t.testSkips, ...t.newTodos, ...t.anyUsages])}
      </div></div>

      <div class="aud-card"><div class="aud-card-h">실제 실행 흐름 & 구조 변화</div><div class="aud-card-b">
        ${agreed ? `<div style="font-size:11px;font-weight:700;color:var(--muted)">합의 흐름 (task.md)</div><div class="aud-agreed">${esc(agreed)}</div>` : ""}
        <div style="font-size:11px;font-weight:700;color:var(--muted)">코드에서 역산한 흐름</div>
        ${p.executionFlow.length ? `<ol class="aud-flow">${p.executionFlow.map((s) => `<li class="${s.deviation ? "dev" : ""}">${esc(s.step)}${s.note ? `<span class="note">${esc(s.note)}</span>` : ""}</li>`).join("")}</ol>` : `<div style="color:var(--muted);font-size:12px">역산 흐름 정보 없음</div>`}
        <div style="font-size:11px;font-weight:700;color:var(--muted);margin-top:10px">의존성 · 시그니처 변화</div>
        ${structHtml}
      </div></div>

      <div class="aud-card"><div class="aud-card-h">결함 및 지적 항목<button type="button" class="aud-btn primary" data-act="gemfix">선택 항목 제미나이 수정</button></div><div class="aud-card-b" style="display:flex;flex-direction:column;gap:6px">${findingsHtml}</div></div>

      ${!p.parsedAsJson ? `<div class="aud-card"><div class="aud-card-h">원문 응답 (비정형)</div><div class="aud-card-b msg-body">${S.host ? S.host.renderMarkdown(p.rawMarkdown) : esc(p.rawMarkdown)}</div></div>` : ""}
    </div>
    <div class="aud-quick-chat">
      <input type="text" id="audReportChatInput" placeholder="이 검토 결과를 바탕으로 Claude에게 바로 지시하기 (Enter 전송)" />
      <button type="button" class="aud-btn claude" data-act="quickchat">Claude에 전송</button>
    </div>
    <div class="aud-decide">
      <button type="button" class="aud-btn ok" data-act="approve">최종 승인</button>
      <button type="button" class="aud-btn danger" data-act="rollback">롤백</button>
      <button type="button" class="aud-btn claude" data-act="claudeedit" ${S.claudeInstalled ? "" : 'disabled title="claude CLI 미설치"'}>비상: Claude 직접 수정</button>
    </div>`;

  const submitQuickChat = (): void => {
    const inp = $("audReportChatInput") as HTMLInputElement | null;
    const msg = inp?.value.trim() || "";
    if (!msg) return;
    const st = chatState();
    st.contexts.audit = true;
    st.contexts.diff = true;
    openWf("chat");
    const ta = $("audChatInput") as HTMLTextAreaElement | null;
    if (ta) {
      ta.value = msg;
      void sendChat();
    }
  };
  ($("audReportChatInput") as HTMLInputElement | null)?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      submitQuickChat();
    }
  });
  panel.querySelector('[data-act="quickchat"]')?.addEventListener("click", submitQuickChat);

  panel.querySelectorAll<HTMLInputElement>("input[data-fid]").forEach((cb) =>
    cb.addEventListener("change", () => {
      const id = cb.getAttribute("data-fid")!;
      if (cb.checked) S.selected.add(id);
      else S.selected.delete(id);
    })
  );
  panel.querySelectorAll<HTMLElement>(".aud-ptr").forEach((el) => el.addEventListener("click", () => openPointer(el.dataset.file || "", Number(el.dataset.line) || null)));
  panel.querySelectorAll<HTMLElement>("[data-ask]").forEach((el) =>
    el.addEventListener("click", () => {
      const fnd = p.findings.find((x) => x.id === el.getAttribute("data-ask"));
      openChat({ withAudit: true, findingId: fnd?.id || null, prefill: fnd ? `[${fnd.severity}] ${fnd.title} — ` : "" });
    })
  );
  panel.querySelector('[data-act="audit"]')?.addEventListener("click", () => void openAuditPickerModal());
  panel.querySelector('[data-act="gemfix"]')?.addEventListener("click", () => void geminiFix());
  panel.querySelector('[data-act="approve"]')?.addEventListener("click", () => void approve());
  panel.querySelector('[data-act="rollback"]')?.addEventListener("click", () => void rollback());
  panel.querySelector('[data-act="claudeedit"]')?.addEventListener("click", () => void claudeEdit());
}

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
    const r = await api<{ prompt: string }>("/api/auditor/fix-prompt", { conversationId: S.convId, findingIds: ids, auditId: S.snapshot?.latestAudit?.id });
    S.host?.sendGeminiMessage(r.prompt);
    S.selected.clear();
    toast("선택 항목을 Gemini 세션에 1회 수정 요청했습니다. 완료 후 결과를 확인하세요.");
  } catch (e) {
    toast((e as Error).message, true);
  }
}

async function approve(): Promise<void> {
  if (!confirm("현재 task.md를 아카이브하고 다음 작업용 빈 도면으로 초기화할까요? (decisions.md는 유지)")) return;
  try {
    const r = await api<{ snapshot: PidevStateSnapshot; archivedPath: string }>("/api/auditor/approve", { conversationId: S.convId });
    S.snapshot = r.snapshot;
    S.selected.clear();
    toast(`최종 승인 완료 — ${r.archivedPath.split("/").slice(-2).join("/")}`);
    renderPanel();
  } catch (e) {
    toast((e as Error).message, true);
  }
}

async function rollback(): Promise<void> {
  const hasEditCp = Boolean(S.snapshot?.lastEditCheckpointId);
  const msg = hasEditCp
    ? "직전 Claude 직접 수정 이전 체크포인트로 바이트 단위 복구할까요?"
    : "현재 작업의 변경 파일들을 Git HEAD 기준선으로 되돌릴까요? (되돌리기 전 안전 체크포인트를 저장합니다)";
  if (!confirm(msg)) return;
  try {
    const r = await api<{ method: string; restored: string[]; deleted: string[]; snapshot: PidevStateSnapshot }>("/api/auditor/rollback", { conversationId: S.convId });
    S.snapshot = r.snapshot;
    toast(`롤백 완료 (${r.method === "claude-edit-checkpoint" ? "Claude 수정 체크포인트" : "Git 기준선"}) · 복구 ${r.restored.length} · 삭제 ${r.deleted.length}`);
    renderPanel();
  } catch (e) {
    toast((e as Error).message, true);
  }
}

async function claudeEdit(): Promise<void> {
  const ids = selectedIds();
  if (!ids.length) return toast("Claude가 직접 수정할 지적 항목을 체크하세요.", true);
  if (!confirm(`선택한 ${ids.length}개 항목을 Claude Edit 모드로 직접 수정합니다. 실행 전 체크포인트를 저장합니다. 진행할까요?`)) return;
  const host = S.host;
  host?.appendMsg("sys", `[Claude 직접 수정] 체크포인트 저장 후 ${ids.length}개 지적 항목 수정 중...`);
  try {
    const slots = claudeSlots();
    const r = await runJob("/api/auditor/claude-edit", { conversationId: S.convId, findingIds: ids, auditId: S.snapshot?.latestAudit?.id, model: slots.model, thinking: slots.thinking });
    if (!r.ok) throw new Error(String(r.error || "Claude 직접 수정 실패"));
    const div = host?.appendMsg("assistant", `<!--pidev:speaker=claude-->\n${String(r.text || "")}`, true);
    if (div) host?.scrollChatToBottom(false);
    S.selected.clear();
    toast("Claude 직접 수정 완료 — 재감사 또는 [롤백]을 선택하세요.");
    await refreshState();
  } catch (e) {
    toast((e as Error).message, true);
  }
}

// ---- [Claude 대화]
function openChat(opts: { withAudit?: boolean; findingId?: string | null; prefill?: string } = {}): void {
  const st = chatState();
  if (opts.withAudit) st.contexts.audit = true;
  if (opts.findingId !== undefined) st.focusFindingId = opts.findingId;
  openWf("chat");
  const ta = $("audChatInput") as HTMLTextAreaElement | null;
  if (ta && opts.prefill) {
    ta.value = opts.prefill;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  } else ta?.focus();
}

function renderChat(): void {
  const panel = $("wfPanel")!;
  const st = chatState();
  const slots = claudeSlots();
  const focus = st.focusFindingId ? S.snapshot?.latestAudit?.parsed.findings.find((f) => f.id === st.focusFindingId) : null;
  const chip = (key: keyof ChatState["contexts"], label: string): string =>
    `<button type="button" class="aud-chip ${st.contexts[key] ? "on" : ""}" data-chip="${key}">${label}</button>`;
  const msgs = st.messages
    .map((m, idx) =>
      m.role === "user"
        ? `<div class="aud-chat-msg user">${esc(m.text)}</div>`
        : `<div class="aud-chat-msg claude">${m.pending ? `<div class="aud-pending">${esc(m.text)}</div>` : `<div class="msg-body">${S.host ? S.host.renderMarkdown(m.text) : esc(m.text)}</div>`}
           ${m.meta ? `<div class="aud-chat-meta">${esc(m.meta)}</div>` : ""}
           ${m.pending ? "" : `<div class="aud-actions"><button type="button" class="aud-btn primary" data-fwd="${idx}">결론 → 제미나이 수정 전달</button><button type="button" class="aud-btn" data-bp="${idx}">도면 반영</button></div>`}</div>`
    )
    .join("");
  panel.innerHTML = `
    <div class="wf-head"><div class="wf-title">Claude 대화<span class="wf-sub">${S.claudeInstalled ? `1:1 · ${esc(S.claudeVersion)}` : "claude 미설치 — Gemini 분리 스트림이 대신 응답"}</span></div>
      <div class="wf-row"><button type="button" class="aud-btn" data-act="reset">새 대화</button></div></div>
    <div class="aud-chips">${chip("decisions", "decisions.md")}${chip("task", "task.md")}${chip("audit", "+감사요약")}${chip("diff", "+현재 diff")}${chip("openFile", "+열린 파일")}</div>
    ${focus ? `<div class="aud-focus"><span>연결된 지적: [${esc(focus.severity)}] ${esc(focus.title)}</span><button type="button" class="aud-btn" data-act="unfocus" style="height:20px">×</button></div>` : ""}
    <div class="wf-scroll" id="audChatLog">${msgs || `<div class="wf-empty">감사관 Claude에게 직접 질문하거나 수정을 지시하세요.<br/>상단 칩으로 실제 전송될 컨텍스트 범위를 조절합니다.</div>`}</div>
    <div class="aud-composer">
      <textarea id="audChatInput" placeholder="Claude에게 질문 (Enter 전송 · Shift+Enter 줄바꿈)"></textarea>
      <div class="wf-row">
        <label class="sel-field"><span class="sel-k">model</span><select class="sel" id="audChatModel"><option value="auto">Auto</option><option value="sonnet">Sonnet</option><option value="opus">Opus</option><option value="haiku">Haiku</option></select></label>
        <label class="sel-field"><span class="sel-k">mode</span><select class="sel" id="audChatMode"><option value="auto">Auto</option><option value="audit">Audit</option><option value="edit">Edit</option></select></label>
        <label class="sel-field"><span class="sel-k">think</span><select class="sel" id="audChatThink"><option value="auto">Auto</option><option value="off">Off</option><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label>
        <button type="button" class="aud-btn claude" data-act="send" style="margin-left:auto">전송</button>
      </div>
    </div>`;
  ($("audChatModel") as HTMLSelectElement).value = localStorage.getItem("pidev.audChatModel") || slots.model;
  ($("audChatMode") as HTMLSelectElement).value = localStorage.getItem("pidev.audChatMode") || slots.mode;
  ($("audChatThink") as HTMLSelectElement).value = localStorage.getItem("pidev.audChatThink") || slots.thinking;
  for (const id of ["audChatModel", "audChatMode", "audChatThink"]) {
    const sel = $(id) as HTMLSelectElement;
    sel.addEventListener("change", () => localStorage.setItem(`pidev.${id}`, sel.value));
  }
  panel.querySelectorAll<HTMLElement>("[data-chip]").forEach((b) =>
    b.addEventListener("click", () => {
      const k = b.getAttribute("data-chip") as keyof ChatState["contexts"];
      st.contexts[k] = !st.contexts[k];
      b.classList.toggle("on", st.contexts[k]);
    })
  );
  panel.querySelector('[data-act="unfocus"]')?.addEventListener("click", () => {
    st.focusFindingId = null;
    renderChat();
  });
  panel.querySelector('[data-act="reset"]')?.addEventListener("click", () => {
    S.chats.delete(S.convId || "_");
    renderChat();
  });
  const ta = $("audChatInput") as HTMLTextAreaElement;
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void sendChat();
    }
  });
  panel.querySelector('[data-act="send"]')?.addEventListener("click", () => void sendChat());
  panel.querySelectorAll<HTMLElement>("[data-fwd]").forEach((b) =>
    b.addEventListener("click", () => {
      const m = st.messages[Number(b.getAttribute("data-fwd"))];
      if (!m) return;
      S.host?.sendGeminiMessage(
        `[Claude 1:1 논의 결론 반영 요청 — 1회 수정 후 사용자 확인 대기]\n.pidev/task.md 범위와 '하지 않을 것'을 지키며 아래 결론만 반영하세요.\n\n${m.text}`
      );
      toast("결론을 Gemini 세션에 전달했습니다.");
    })
  );
  panel.querySelectorAll<HTMLElement>("[data-bp]").forEach((b) =>
    b.addEventListener("click", () => {
      const m = st.messages[Number(b.getAttribute("data-bp"))];
      if (m) void distill(m.text);
    })
  );
  const log = $("audChatLog");
  if (log) log.scrollTop = log.scrollHeight;
}

async function sendChat(): Promise<void> {
  const ta = $("audChatInput") as HTMLTextAreaElement | null;
  const text = ta?.value.trim() || "";
  if (!text || !S.convId) return;
  const st = chatState();
  st.messages.push({ role: "user", text });
  const pending: ChatMsg = { role: "claude", text: "Claude 응답 생성 중...", pending: true };
  st.messages.push(pending);
  renderChat();
  const host = S.host;
  const openFile = host?.getState().viewerState?.type === "file" ? host.getState().viewerState?.fullPath || "" : "";
  try {
    const r = await runJob("/api/auditor/claude-chat", {
      conversationId: S.convId,
      message: text,
      target: "panel",
      contexts: st.contexts,
      openFilePath: openFile,
      findingId: st.focusFindingId,
      model: ($("audChatModel") as HTMLSelectElement | null)?.value || "auto",
      mode: ($("audChatMode") as HTMLSelectElement | null)?.value || "auto",
      thinking: ($("audChatThink") as HTMLSelectElement | null)?.value || "auto",
      sessionId: st.sessionId,
      resume: st.resumed,
    });
    if (!r.ok) throw new Error(String(r.error || "Claude 호출 실패"));
    pending.pending = false;
    pending.text = String(r.text || "");
    pending.meta = `${r.engine === "claude" ? `Claude ${r.model}` : "Gemini 분리 스트림"} · ${r.mode === "edit" ? "Edit (체크포인트 저장됨)" : "Audit (읽기 전용)"}`;
    if (r.sessionUsed) st.resumed = true;
    if (r.checkpointId) void refreshState();
  } catch (e) {
    pending.pending = false;
    pending.text = `오류: ${(e as Error).message}`;
  }
  if (S.activeWf === "chat") renderChat();
}

// ---------------------------------------------------------------------------
// Settings toggle + state sync
// ---------------------------------------------------------------------------

function injectAccountRows(): void {
  const googleBtn = $("btnGoogleLogin");
  if (!googleBtn) return;
  const googleRow = googleBtn.closest(".auth-row");
  if (!googleRow) return;

  // Add compact "Gemini" provider tag to existing Google row
  if (!googleBtn.querySelector(".auth-prov-tag")) {
    const tag = document.createElement("span");
    tag.className = "auth-prov-tag gem";
    tag.textContent = "Gemini";
    const lbl = $("authLabel");
    googleBtn.insertBefore(tag, lbl || null);
  }

  // Add symmetric "Claude" account row right beneath Gemini
  if (!$("claudeAuthRow")) {
    const claudeRow = document.createElement("div");
    claudeRow.className = "auth-row";
    claudeRow.id = "claudeAuthRow";
    claudeRow.innerHTML = `
      <button class="footer-btn" id="btnClaudeLogin" title="클릭하여 Claude 계정 연동">
        <span class="dot warn" id="claudeAuthDot"></span>
        <span class="auth-prov-tag cld">Claude</span>
        <span class="auth-name" id="claudeAuthLabel">checking...</span>
      </button>
      <button class="logout-btn" id="btnClaudeLogout" style="display:none;" title="Claude 계정 로그아웃">logout</button>
    `;
    googleRow.after(claudeRow);

    $("btnClaudeLogin")?.addEventListener("click", () => void handleClaudeLoginClick());
    $("btnClaudeLogout")?.addEventListener("click", () => void handleClaudeLogoutClick());
  }
  renderClaudeAuthRow();
}

function renderClaudeAuthRow(): void {
  const dot = $("claudeAuthDot");
  const label = $("claudeAuthLabel");
  const btn = $("btnClaudeLogin");
  const logoutBtn = $("btnClaudeLogout");
  if (!dot || !label || !btn || !logoutBtn) return;

  const auth = S.claudeAuth;
  if (!S.claudeInstalled) {
    dot.className = "dot warn";
    label.textContent = "미설치";
    btn.title = "Claude Code CLI 미설치 — npm i -g @anthropic-ai/claude-code";
    logoutBtn.style.display = "none";
    return;
  }
  if (auth?.loggedIn) {
    dot.className = "dot ok";
    const display =
      auth.email ||
      auth.orgName ||
      (auth.subscriptionType ? `Claude (${auth.subscriptionType})` : "Claude 연동됨");
    label.textContent = display;
    const planText = [auth.subscriptionType, auth.orgName, auth.authMethod].filter(Boolean).join(" · ");
    btn.title = `Claude 연동됨: ${display}${planText ? ` (${planText})` : ""} — 클릭하여 상태 새로고침`;
    logoutBtn.style.display = "inline-flex";
  } else {
    dot.className = "dot warn";
    label.textContent = "Claude 로그인";
    btn.title = "클릭하여 공식 Claude 구독 계정 로그인 실행 (claude auth login)";
    logoutBtn.style.display = "none";
  }
}

async function handleClaudeLoginClick(): Promise<void> {
  if (!S.claudeInstalled) {
    toast("Claude CLI가 설치되어 있지 않습니다 (npm i -g @anthropic-ai/claude-code)", true);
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
  row.innerHTML = `<input type="checkbox" id="chkAutoAudit" /> 구현 완료 후 자동 감사 실행 (패치·검증 직후 독립 감사 자동 호출)`;
  list.after(row);
  const chk = $("chkAutoAudit") as HTMLInputElement;
  chk.checked = S.autoAudit;
  chk.addEventListener("change", async () => {
    try {
      await api("/api/settings", { autoAuditAfterImplement: chk.checked });
      S.autoAudit = chk.checked;
      toast(chk.checked ? "자동 감사 ON" : "자동 감사 OFF");
    } catch (e) {
      chk.checked = !chk.checked;
      toast((e as Error).message, true);
    }
  });
}

async function refreshState(): Promise<void> {
  try {
    const url = `/api/auditor/state${S.convId ? `?conversationId=${encodeURIComponent(S.convId)}` : ""}`;
    const r = await api<{
      claude: { installed: boolean; version: string | null; auth?: ClaudeAuthInfo };
      autoAudit: boolean;
      changedFiles?: Array<{ path: string; status: string }>;
      scopeDir?: string | null;
      scopeRelPrefix?: string;
      snapshot: PidevStateSnapshot | null;
    }>(url);
    S.claudeInstalled = r.claude.installed;
    S.claudeVersion = r.claude.version || "";
    S.claudeAuth = r.claude.auth || null;
    S.changedFiles = Array.isArray(r.changedFiles) ? r.changedFiles : [];
    S.scopeDir = r.scopeDir || r.snapshot?.workspaceRoot || null;
    S.scopeRelPrefix = r.scopeRelPrefix || "";
    S.autoAudit = r.autoAudit;
    S.snapshot = r.snapshot;
    const chk = $("chkAutoAudit") as HTMLInputElement | null;
    if (chk) chk.checked = S.autoAudit;
    applyEngine();
    renderClaudeAuthRow();
    syncHeaderButtons();
    if (S.activeWf !== "file" && $("wfPanel")?.classList.contains("show")) renderPanel();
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
      if (d.conversationId === S.convId) {
        clearPendingAudit(String(result.error || "알 수 없는 오류"));
        toast(`감사 실패: ${result.error}`, true);
        renderPanel();
      }
    }
    return;
  }
  if (d.conversationId !== S.convId) return;
  if (type === "audit_started") {
    S.auditRunning = true;
    showPendingAudit();
    renderPanel();
  } else if (type === "audit_progress") {
    const pending = document.querySelector("#chatLog .aud-live .aud-pending");
    if (pending && typeof d.detail === "string") {
      pending.textContent = d.detail;
    }
  } else if (type === "audit_done") {
    S.auditRunning = false;
    clearPendingAudit();
    const report = d.report as AuditReport;
    const speaker = (d.speaker as string) || "claude";
    S.host?.appendMsg("assistant", `<!--pidev:speaker=${speaker};audit=${report.id}-->\n${String(d.summaryMarkdown || "")}`, true);
    S.host?.scrollChatToBottom(false);
    S.selected = new Set(report.parsed.findings.filter((f) => f.severity !== "NIT").map((f) => f.id));
    void refreshState().then(() => openWf("report"));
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
    const cur = host.getState().activeConversationId;
    if (cur !== S.convId) {
      S.convId = cur;
      S.drafts = { task: null, decisions: null };
      S.selected.clear();
      S.auditRunning = false;
      void refreshState();
    }
  }, 700);
  document.addEventListener("keydown", (e) => {
    if (S.activeWf !== "file" && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && document.activeElement?.id === "wfEditor") {
      e.preventDefault();
    }
  });
}

function onFileViewerOpen(): void {
  if (S.activeWf !== "file" && $("wfTabs")) openWf("file");
}

function onViewerClosed(): void {
  S.activeWf = "file";
  $("wfPanel")?.classList.remove("show");
  setFileViewVisible(true);
  document.querySelectorAll<HTMLElement>("#wfTabs .wf-tab").forEach((b) => b.classList.toggle("active", b.getAttribute("data-wf") === "file"));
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
