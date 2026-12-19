import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import type { ClaudeCliProbe, ClaudeRunMode } from "../../src/types/auditorBridge.ts";
import type { CheckpointManager } from "../patch/checkpointManager.ts";
import { enrichProcessPath, findExecutable } from "../shared/paths.ts";

/** Read-only tool blocklist used when `--tools ""` is unavailable in older Claude Code builds. */
const AUDIT_DISALLOWED_TOOLS = "Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch";
/** Non-interactive edit toolset (no shell) for the emergency `Edit` mode. */
const EDIT_TOOLS = "Read,Edit,Write,Glob,Grep";

const probeCache = new Map<string, ClaudeCliProbe>();
let cachedDefaultBin: { value: string | null; expiresAt: number } | null = null;
const authStatusCache = new Map<string, { status: ClaudeAuthStatus; expiresAt: number }>();

function resolveClaudeBin(binOverride?: string | null): string | null {
  if (binOverride !== undefined && binOverride !== null) {
    return binOverride && fs.existsSync(binOverride) ? binOverride : null;
  }
  const envBin = process.env.PIDEV_CLAUDE_BIN;
  if (envBin !== undefined) {
    return envBin && fs.existsSync(envBin) ? envBin : null;
  }
  const now = Date.now();
  if (cachedDefaultBin && cachedDefaultBin.expiresAt > now) {
    return cachedDefaultBin.value;
  }
  enrichProcessPath();
  const found = findExecutable("claude");
  cachedDefaultBin = { value: found, expiresAt: now + 30_000 };
  return found;
}

/**
 * Detects the local `claude` CLI and the exact flag set it supports (`claude --help`),
 * so the runner only ever composes flags that this installed version accepts.
 */
export function probeClaudeCli(binOverride?: string | null, force = false): ClaudeCliProbe {
  const bin = resolveClaudeBin(binOverride);
  const cacheKey = bin || "<none>";
  if (!force && probeCache.has(cacheKey)) return probeCache.get(cacheKey)!;

  if (!bin) {
    const miss: ClaudeCliProbe = {
      installed: false,
      binPath: null,
      version: null,
      supportedFlags: [],
      error: "claude CLI를 찾을 수 없습니다.",
    };
    probeCache.set(cacheKey, miss);
    return miss;
  }

  const spawnOpts = {
    encoding: "utf8" as const,
    timeout: 10_000,
    windowsHide: true,
    shell: process.platform === "win32" && /\.(?:cmd|bat)$/i.test(bin),
  };
  const ver = spawnSync(bin, ["--version"], spawnOpts);
  const help = spawnSync(bin, ["--help"], spawnOpts);
  const helpText = `${help.stdout || ""}\n${help.stderr || ""}`;
  const flags = new Set<string>();
  for (const m of helpText.matchAll(/(?:^|[\s,(])(--[a-zA-Z][\w-]*|-[a-zA-Z])(?=[\s,=<\[)]|$)/gm)) {
    flags.add(m[1]);
  }
  const versionLine = `${ver.stdout || ""}`.trim().split(/\r?\n/)[0] || null;
  const ok = (ver.status === 0 || help.status === 0) && (flags.has("--print") || flags.has("-p"));
  const probe: ClaudeCliProbe = ok
    ? { installed: true, binPath: bin, version: versionLine, supportedFlags: Array.from(flags).sort() }
    : {
        installed: false,
        binPath: bin,
        version: versionLine,
        supportedFlags: Array.from(flags).sort(),
        error: (help.stderr || ver.stderr || "claude --help 실행 실패").toString().trim().slice(0, 300),
      };
  probeCache.set(cacheKey, probe);
  return probe;
}

export function clearClaudeProbeCache(): void {
  probeCache.clear();
  cachedDefaultBin = null;
  authStatusCache.clear();
}

export interface ClaudeAuthStatus {
  installed: boolean;
  loggedIn: boolean;
  email: string | null;
  orgName: string | null;
  subscriptionType: string | null;
  authMethod: string | null;
  error?: string;
}

/**
 * Checks Claude Code CLI authentication status at 0 tokens via `claude auth status --json`.
 */
export function getClaudeAuthStatus(binOverride?: string | null, force = false): ClaudeAuthStatus {
  const cacheKey = binOverride ?? "<default>";
  const now = Date.now();
  if (!force) {
    const hit = authStatusCache.get(cacheKey);
    if (hit && hit.expiresAt > now) return hit.status;
  }
  const probe = probeClaudeCli(binOverride, false);
  if (!probe.installed || !probe.binPath) {
    const miss: ClaudeAuthStatus = {
      installed: false,
      loggedIn: false,
      email: null,
      orgName: null,
      subscriptionType: null,
      authMethod: null,
      error: probe.error || "claude CLI 미설치",
    };
    authStatusCache.set(cacheKey, { status: miss, expiresAt: now + 30_000 });
    return miss;
  }
  const res = spawnSync(probe.binPath, ["auth", "status", "--json"], {
    encoding: "utf8",
    timeout: 6_000,
    windowsHide: true,
    shell: process.platform === "win32" && /\.(?:cmd|bat)$/i.test(probe.binPath),
  });
  const raw = `${res.stdout || ""}`.trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
      const email =
        typeof parsed.email === "string" && parsed.email.trim()
          ? parsed.email.trim()
          : typeof parsed.accountEmail === "string" && parsed.accountEmail.trim()
            ? parsed.accountEmail.trim()
            : null;
      const orgName =
        typeof parsed.orgName === "string" && parsed.orgName.trim()
          ? parsed.orgName.trim()
          : typeof parsed.organizationName === "string" && parsed.organizationName.trim()
            ? parsed.organizationName.trim()
            : null;
      const subscriptionType =
        typeof parsed.subscriptionType === "string" && parsed.subscriptionType.trim()
          ? parsed.subscriptionType.trim()
          : typeof parsed.plan === "string" && parsed.plan.trim()
            ? parsed.plan.trim()
            : null;
      const authMethod =
        typeof parsed.authMethod === "string" && parsed.authMethod.trim()
          ? parsed.authMethod.trim()
          : null;
      const okStatus: ClaudeAuthStatus = {
        installed: true,
        loggedIn: Boolean(parsed.loggedIn),
        email,
        orgName,
        subscriptionType,
        authMethod,
      };
      authStatusCache.set(cacheKey, { status: okStatus, expiresAt: now + 60_000 });
      return okStatus;
    } catch {
      // fall through
    }
  }
  const failStatus: ClaudeAuthStatus = {
    installed: true,
    loggedIn: false,
    email: null,
    orgName: null,
    subscriptionType: null,
    authMethod: null,
    error: (res.stderr || raw || "Claude 인증 상태 확인 실패").trim().slice(0, 200),
  };
  authStatusCache.set(cacheKey, { status: failStatus, expiresAt: now + 20_000 });
  return failStatus;
}

/**
 * Triggers official `claude auth login --claudeai` interactive browser login.
 */
export function startClaudeAuthLogin(
  binOverride?: string | null,
  onComplete?: () => void
): { ok: boolean; error?: string } {
  const probe = probeClaudeCli(binOverride, false);
  if (!probe.installed || !probe.binPath) {
    return { ok: false, error: "claude CLI가 설치되어 있지 않습니다." };
  }
  const child = spawn(probe.binPath, ["auth", "login", "--claudeai"], {
    stdio: "ignore",
    env: process.env,
    windowsHide: true,
    shell: process.platform === "win32" && /\.(?:cmd|bat)$/i.test(probe.binPath),
  });
  child.on("close", () => onComplete?.());
  child.on("error", () => onComplete?.());
  return { ok: true };
}

/**
 * Signs out of the official Claude Code CLI session via `claude auth logout`.
 */
export function runClaudeAuthLogout(binOverride?: string | null): { ok: boolean; output: string } {
  const probe = probeClaudeCli(binOverride, false);
  if (!probe.installed || !probe.binPath) {
    return { ok: false, output: "claude CLI 미설치" };
  }
  const res = spawnSync(probe.binPath, ["auth", "logout"], {
    encoding: "utf8",
    timeout: 8_000,
    windowsHide: true,
    shell: process.platform === "win32" && /\.(?:cmd|bat)$/i.test(probe.binPath),
  });
  return {
    ok: res.status === 0,
    output: `${res.stdout || ""}\n${res.stderr || ""}`.trim(),
  };
}

export interface ClaudeRunRequest {
  mode: ClaudeRunMode;
  cwd: string;
  prompt: string;
  systemPrompt?: string;
  model?: "sonnet" | "opus" | "haiku" | null;
  effort?: "low" | "medium" | "high" | null;
  /** Claude session continuity for the 1:1 `[Claude 대화]` panel. */
  sessionId?: string | null;
  resumeSession?: boolean;
  timeoutMs?: number;
  /** Required for `edit` mode: snapshot BEFORE Claude may touch files. */
  checkpoint?: {
    manager: CheckpointManager;
    workspaceRoot: string;
    targetRelPaths: string[];
    shotId?: string;
  };
}

export interface ClaudeSessionUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

const sessionUsage: ClaudeSessionUsage = {
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
};

export function getClaudeSessionUsage(): ClaudeSessionUsage {
  return { ...sessionUsage };
}

export interface ClaudeRunResult {
  ok: boolean;
  text: string;
  exitCode: number | null;
  args: string[];
  limited: boolean;
  durationMs: number;
  checkpointId?: string;
  costUsd?: number;
  error?: string;
}

const LIMIT_RE = /usage limit|rate[\s_-]?limit|limit reached|quota exceeded|credit balance|overloaded|429/i;

export class ClaudeCliRunner {
  private readonly binOverride: string | null | undefined;

  constructor(opts: { binPath?: string | null } = {}) {
    this.binOverride = opts.binPath;
  }

  probe(force = false): ClaudeCliProbe {
    return probeClaudeCli(this.binOverride, force);
  }

  isAvailable(): boolean {
    return this.probe().installed;
  }

  /** Composes ONLY flags supported by the installed CLI (unsupported extras are dropped, never guessed). */
  buildArgs(req: ClaudeRunRequest, probe: ClaudeCliProbe): { args: string[]; promptPrefix: string } {
    const has = (f: string): boolean => probe.supportedFlags.includes(f);
    const args: string[] = [];
    let promptPrefix = "";

    args.push(has("-p") ? "-p" : "--print");
    if (has("--output-format")) args.push("--output-format", "json");
    if (req.model && has("--model")) args.push("--model", req.model);
    if (req.effort && has("--effort")) args.push("--effort", req.effort);

    if (req.systemPrompt) {
      if (has("--append-system-prompt")) {
        args.push("--append-system-prompt", req.systemPrompt);
      } else {
        promptPrefix = `${req.systemPrompt}\n\n---\n\n`;
      }
    }

    if (req.mode === "audit") {
      if (has("--tools")) {
        args.push("--tools", "");
      } else if (has("--disallowedTools")) {
        args.push("--disallowedTools", AUDIT_DISALLOWED_TOOLS);
      } else if (has("--disallowed-tools")) {
        args.push("--disallowed-tools", AUDIT_DISALLOWED_TOOLS);
      }
      if (!has("--tools") && has("--permission-mode")) args.push("--permission-mode", "plan");
    } else {
      if (has("--tools")) args.push("--tools", EDIT_TOOLS);
      if (has("--allowedTools")) args.push("--allowedTools", EDIT_TOOLS);
      else if (has("--allowed-tools")) args.push("--allowed-tools", EDIT_TOOLS);
      if (has("--permission-mode")) args.push("--permission-mode", "acceptEdits");
      else if (has("--dangerously-skip-permissions")) args.push("--dangerously-skip-permissions");
    }

    if (req.sessionId) {
      if (req.resumeSession && has("--resume")) args.push("--resume", req.sessionId);
      else if (!req.resumeSession && has("--session-id")) args.push("--session-id", req.sessionId);
    } else if (has("--no-session-persistence")) {
      args.push("--no-session-persistence");
    }
    return { args, promptPrefix };
  }

  async run(req: ClaudeRunRequest): Promise<ClaudeRunResult> {
    const started = Date.now();
    const probe = this.probe();
    if (!probe.installed || !probe.binPath) {
      return {
        ok: false,
        text: "",
        exitCode: null,
        args: [],
        limited: false,
        durationMs: 0,
        error: probe.error || "claude CLI 미설치",
      };
    }

    let checkpointId: string | undefined;
    if (req.mode === "edit") {
      if (!req.checkpoint) {
        return {
          ok: false,
          text: "",
          exitCode: null,
          args: [],
          limited: false,
          durationMs: 0,
          error: "Edit 모드는 실행 전 체크포인트가 필수입니다.",
        };
      }
      checkpointId = req.checkpoint.shotId || `claude-edit-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
      req.checkpoint.manager.createCheckpoint(
        req.checkpoint.workspaceRoot,
        checkpointId,
        req.checkpoint.targetRelPaths
      );
    }

    const { args, promptPrefix } = this.buildArgs(req, probe);
    const bin = probe.binPath;
    const timeoutMs = req.timeoutMs ?? (req.mode === "edit" ? 10 * 60_000 : 6 * 60_000);

    return new Promise<ClaudeRunResult>((resolve) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      const child = spawn(bin, args, {
        cwd: req.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
        windowsHide: true,
        shell: process.platform === "win32" && /\.(?:cmd|bat)$/i.test(bin),
      });

      const finish = (exitCode: number | null, extraErr?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        let text = stdout.trim();
        let isError = exitCode !== 0;
        let costUsd: number | undefined;
        const jsonLine = text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.startsWith("{") && l.endsWith("}"))
          .pop();
        if (jsonLine) {
          try {
            const parsed = JSON.parse(jsonLine) as {
              result?: unknown;
              is_error?: boolean;
              total_cost_usd?: number;
              subtype?: string;
              usage?: {
                input_tokens?: number;
                output_tokens?: number;
                cache_read_input_tokens?: number;
                cache_creation_input_tokens?: number;
              };
            };
            if (typeof parsed.result === "string") text = parsed.result;
            if (parsed.is_error === true) isError = true;
            if (typeof parsed.total_cost_usd === "number") costUsd = parsed.total_cost_usd;
            if (parsed.usage && typeof parsed.usage === "object") {
              sessionUsage.requests += 1;
              sessionUsage.inputTokens +=
                Number(parsed.usage.input_tokens || 0) +
                Number(parsed.usage.cache_read_input_tokens || 0) +
                Number(parsed.usage.cache_creation_input_tokens || 0);
              sessionUsage.outputTokens += Number(parsed.usage.output_tokens || 0);
              if (typeof costUsd === "number") sessionUsage.costUsd += costUsd;
            } else if (!isError && text.length > 0) {
              sessionUsage.requests += 1;
            }
          } catch {
            // keep raw stdout text (text-format fallback)
          }
        }
        const errText = [extraErr, stderr.trim()].filter(Boolean).join("\n");
        const limited = isError && LIMIT_RE.test(`${text}\n${errText}`);
        resolve({
          ok: !isError && text.length > 0,
          text,
          exitCode,
          args,
          limited,
          durationMs: Date.now() - started,
          checkpointId,
          costUsd,
          error: isError ? (errText || text || `claude 종료 코드 ${exitCode}`).slice(0, 2000) : undefined,
        });
      };

      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // already exited
        }
        finish(124, `claude 응답 시간 초과 (${Math.round(timeoutMs / 1000)}s)`);
      }, timeoutMs);

      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
      });
      child.stderr.on("data", (d: Buffer) => {
        stderr += d.toString("utf8");
      });
      child.on("error", (err) => finish(1, err.message));
      child.on("close", (code) => finish(code));
      child.stdin.on("error", () => {
        // process may exit before reading stdin; surfaced via close code
      });
      child.stdin.end(promptPrefix + req.prompt);
    });
  }
}
