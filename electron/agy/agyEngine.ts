import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { enrichProcessPath, findExecutable, getPaths } from "../shared/paths.ts";

export interface AgyTurnUsage {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
}

export interface AgyToolStepEvent {
  stepIndex: number;
  toolName: string;
  parameters: Record<string, unknown>;
  output?: string;
  isError?: boolean;
  durationMs?: number;
}

export interface AgyTurnCallbacks {
  onProseDelta?: (delta: string) => void;
  onPatchBuffering?: () => void;
  onAgentToolStart?: (ev: AgyToolStepEvent) => void;
  onAgentToolEnd?: (ev: AgyToolStepEvent) => void;
}

export interface AgyTurnResult {
  agyConversationId: string;
  status: string;
  rawResponse: string;
  cleanStreamedProse: string;
  usage: AgyTurnUsage;
  durationMs: number;
  error?: string;
  wasWarmTurn: boolean;
}

export type MockAgyTurnHandler = (
  params: {
    conversationId: string;
    gear: "eco" | "agent";
    modelSlug: string;
    cwd: string;
    prompt: string;
    turnNumberInProcess: number;
  },
  callbacks: AgyTurnCallbacks
) => Promise<{
  rawResponse: string;
  usage?: Partial<AgyTurnUsage>;
}>;

/**
 * Real-time streaming filter that emits normal Markdown prose immediately chunk-by-chunk,
 * while holding back `[PIDEV-PATCH-V1]...[/PIDEV-PATCH-V1]` diff blocks and `[NEED_FILES: ...]`
 * directives so raw patch markup never clutters the user's chat bubble.
 */
export class StreamingProseFilter {
  private pending = "";
  private insidePatch = false;
  private insideNeedFiles = false;
  private emittedProse = "";
  private patchNotified = false;
  private readonly onProseDelta?: (delta: string) => void;
  private readonly onPatchBuffering?: () => void;

  constructor(
    onProseDelta?: (delta: string) => void,
    onPatchBuffering?: () => void
  ) {
    this.onProseDelta = onProseDelta;
    this.onPatchBuffering = onPatchBuffering;
  }

  push(chunk: string): void {
    if (!chunk) return;
    this.pending += chunk;
    this.drain(false);
  }

  flush(): string {
    this.drain(true);
    return this.emittedProse;
  }

  private emit(text: string): void {
    if (!text) return;
    this.emittedProse += text;
    this.onProseDelta?.(text);
  }

  private drain(final: boolean): void {
    const OPEN_PATCH = "[PIDEV-PATCH-V1]";
    const CLOSE_PATCH = "[/PIDEV-PATCH-V1]";
    const OPEN_NEED = "[NEED_FILES:";

    while (this.pending.length > 0) {
      if (this.insidePatch) {
        const closeIdx = this.pending.indexOf(CLOSE_PATCH);
        if (closeIdx !== -1) {
          this.pending = this.pending.slice(closeIdx + CLOSE_PATCH.length);
          this.insidePatch = false;
          continue;
        }
        if (final) {
          this.pending = "";
        } else if (this.pending.length > CLOSE_PATCH.length) {
          this.pending = this.pending.slice(-(CLOSE_PATCH.length - 1));
        }
        return;
      }

      if (this.insideNeedFiles) {
        const closeBracket = this.pending.indexOf("]");
        if (closeBracket !== -1) {
          this.pending = this.pending.slice(closeBracket + 1);
          this.insideNeedFiles = false;
          continue;
        }
        if (final) {
          this.pending = "";
        }
        return;
      }

      const patchIdx = this.pending.indexOf(OPEN_PATCH);
      const needIdx = this.pending.indexOf(OPEN_NEED);

      let firstTagIdx = -1;
      let tagKind: "patch" | "need" | null = null;
      if (patchIdx !== -1 && (needIdx === -1 || patchIdx < needIdx)) {
        firstTagIdx = patchIdx;
        tagKind = "patch";
      } else if (needIdx !== -1) {
        firstTagIdx = needIdx;
        tagKind = "need";
      }

      if (firstTagIdx !== -1) {
        if (firstTagIdx > 0) {
          this.emit(this.pending.slice(0, firstTagIdx));
        }
        if (tagKind === "patch") {
          this.pending = this.pending.slice(firstTagIdx + OPEN_PATCH.length);
          this.insidePatch = true;
          if (!this.patchNotified) {
            this.patchNotified = true;
            this.onPatchBuffering?.();
          }
        } else {
          this.pending = this.pending.slice(firstTagIdx + OPEN_NEED.length);
          this.insideNeedFiles = true;
        }
        continue;
      }

      if (final) {
        this.emit(this.pending);
        this.pending = "";
        return;
      }

      // Check if tail of `this.pending` starts with `[` that might become `[PIDEV-PATCH-V1]` or `[NEED_FILES:`
      const lastBracket = this.pending.lastIndexOf("[");
      if (lastBracket !== -1 && this.pending.length - lastBracket < 20) {
        const tail = this.pending.slice(lastBracket);
        if (OPEN_PATCH.startsWith(tail) || OPEN_NEED.startsWith(tail) || "[/PIDEV-PATCH-V1]".startsWith(tail)) {
          if (lastBracket > 0) {
            this.emit(this.pending.slice(0, lastBracket));
            this.pending = tail;
          }
          return;
        }
      }

      this.emit(this.pending);
      this.pending = "";
    }
  }
}

export interface NeedFileRequest {
  relPath: string;
  startLine?: number;
  endLine?: number;
}

export function parseNeedFilesRequests(rawResponse: string): NeedFileRequest[] {
  if (!rawResponse) return [];
  if (rawResponse.includes("[PIDEV-PATCH-V1]")) return [];
  const m = rawResponse.match(/\[NEED_FILES:\s*([^\]]+)\]/i);
  if (!m) return [];

  const results: NeedFileRequest[] = [];
  for (const rawItem of m[1].split(/[,;\n]+/)) {
    let token = rawItem.trim().replace(/^[`'"]+|[`'"]+$/g, "").replace(/^\.\//, "");
    if (!token || token.startsWith("/") || token.includes("..")) continue;
    const rangeMatch = token.match(/^(.+?):L?(\d{1,5})(?:[-~]L?(\d{1,5}))?$/i);
    if (rangeMatch) {
      const relPath = rangeMatch[1].trim();
      const s = Number(rangeMatch[2]);
      const e = rangeMatch[3] ? Number(rangeMatch[3]) : s + 80;
      if (relPath && !relPath.includes("..") && s >= 1 && e >= s) {
        results.push({ relPath, startLine: s, endLine: e });
      }
    } else {
      results.push({ relPath: token });
    }
    if (results.length >= 6) break;
  }
  return results;
}

export function parseNeedFilesDirective(rawResponse: string): string[] {
  return parseNeedFilesRequests(rawResponse).map((r) => r.relPath);
}

interface ActiveTurnExecution {
  filter: StreamingProseFilter;
  callbacks: AgyTurnCallbacks;
  startedAt: number;
  streamedRawText: string;
  activeToolSteps: Set<number>;
  resolve: (res: AgyTurnResult) => void;
  reject: (err: Error) => void;
}

interface WarmAgyProcess {
  child: ChildProcessWithoutNullStreams;
  gear: "eco" | "agent";
  modelSlug: string;
  cwd: string;
  extraDirs: string[];
  agyConversationId: string;
  turnsCompleted: number;
  lastTurnContextTokens: number;
  cumulativeUsage: AgyTurnUsage;
  sentFileHashes: Map<string, string>;
  stdoutBuf: string;
  stderrBuf: string;
  currentTurn: ActiveTurnExecution | null;
  closed: boolean;
}

const MAX_WARM_TURNS_BEFORE_MASK_ROTATION = 6;
const MAX_ACTIVE_CONTEXT_BEFORE_ROTATION = 75_000;

function writeIsolatedSettingsFiles(): { ecoSettingsPath: string; agentSettingsPath: string } {
  const paths = getPaths();
  fs.mkdirSync(paths.openHarnessCache, { recursive: true });
  fs.mkdirSync(paths.emptyWorkspace, { recursive: true });

  const ecoSettingsPath = path.join(paths.openHarnessCache, "pidev-agy-eco-settings.json");
  const agentSettingsPath = path.join(paths.openHarnessCache, "pidev-agy-agent-settings.json");

  const ecoConfig = {
    agentMode: "",
    toolPermission: "strict",
    disableSlashCommands: true,
    showFeedbackSurvey: false,
    showTips: false,
    notifications: false,
    permissions: {
      deny: [
        "read_file(*)",
        "write_file(*)",
        "command(*)",
        "mcp(*)",
        "read_url(*)",
        "execute_url(*)",
        "download_url(*)",
      ],
    },
  };

  const agentConfig = {
    agentMode: "auto",
    disableSlashCommands: true,
    showFeedbackSurvey: false,
    showTips: false,
    notifications: false,
    permissions: {
      deny: [],
    },
  };

  const writeAtomically = (filePath: string, text: string) => {
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
    fs.writeFileSync(tmp, text, "utf8");
    fs.renameSync(tmp, filePath);
  };

  writeAtomically(ecoSettingsPath, JSON.stringify(ecoConfig, null, 2));
  writeAtomically(agentSettingsPath, JSON.stringify(agentConfig, null, 2));

  return { ecoSettingsPath, agentSettingsPath };
}

export class AgySessionManager {
  private warmProcesses = new Map<string, WarmAgyProcess>();
  private turnLocks = new Map<string, Promise<unknown>>();
  private mockSentHashes = new Map<string, Map<string, string>>();
  private mockTurnCounts = new Map<string, number>();
  private readonly mockTurnHandler?: MockAgyTurnHandler;

  constructor(opts: { mockTurnHandler?: MockAgyTurnHandler } = {}) {
    this.mockTurnHandler = opts.mockTurnHandler;
  }

  getWarmSentHashes(
    conversationId: string,
    gear: "eco" | "agent",
    modelSlug: string,
    cwd: string
  ): { isWarmContinuation: boolean; sentHashes: Map<string, string> } {
    if (this.mockTurnHandler) {
      const count = this.mockTurnCounts.get(conversationId) || 0;
      if (count > 0 && count < MAX_WARM_TURNS_BEFORE_MASK_ROTATION) {
        return {
          isWarmContinuation: true,
          sentHashes: new Map(this.mockSentHashes.get(conversationId) || []),
        };
      }
      return { isWarmContinuation: false, sentHashes: new Map() };
    }

    const proc = this.warmProcesses.get(conversationId);
    if (!proc || proc.closed) {
      return { isWarmContinuation: false, sentHashes: new Map() };
    }
    const needsRotation =
      proc.gear !== gear ||
      proc.modelSlug !== modelSlug ||
      proc.cwd !== cwd ||
      proc.turnsCompleted >= MAX_WARM_TURNS_BEFORE_MASK_ROTATION ||
      (proc.turnsCompleted >= 2 && proc.lastTurnContextTokens >= MAX_ACTIVE_CONTEXT_BEFORE_ROTATION);

    if (needsRotation) {
      return { isWarmContinuation: false, sentHashes: new Map() };
    }
    return {
      isWarmContinuation: proc.turnsCompleted > 0,
      sentHashes: new Map(proc.sentFileHashes),
    };
  }

  commitWarmSentHashes(conversationId: string, updated: Map<string, string>): void {
    if (this.mockTurnHandler) {
      this.mockSentHashes.set(conversationId, new Map(updated));
      return;
    }
    const proc = this.warmProcesses.get(conversationId);
    if (proc && !proc.closed) {
      proc.sentFileHashes = new Map(updated);
    }
  }

  /**
   * Evicts cached `sentFileHashes` for externally edited, rolled-back, or synced files
   * so follow-up warm turns re-transmit fresh disk contents without rotating the whole warm stream.
   */
  evictWarmFileHashes(conversationId: string | null, relPaths?: string[]): void {
    const cleanRels = relPaths?.map((r) => r.replace(/\\/g, "/").replace(/^\.\//, ""));
    const evictFromMap = (m: Map<string, string>) => {
      if (!cleanRels || cleanRels.length === 0) {
        m.clear();
      } else {
        for (const r of cleanRels) m.delete(r);
      }
    };
    if (conversationId) {
      const mockM = this.mockSentHashes.get(conversationId);
      if (mockM) evictFromMap(mockM);
      const proc = this.warmProcesses.get(conversationId);
      if (proc && !proc.closed) evictFromMap(proc.sentFileHashes);
      return;
    }
    for (const m of this.mockSentHashes.values()) evictFromMap(m);
    for (const proc of this.warmProcesses.values()) {
      if (!proc.closed) evictFromMap(proc.sentFileHashes);
    }
  }

  invalidateConversation(conversationId: string): void {
    this.mockSentHashes.delete(conversationId);
    this.mockTurnCounts.delete(conversationId);
    const proc = this.warmProcesses.get(conversationId);
    if (!proc) return;
    this.warmProcesses.delete(conversationId);
    proc.closed = true;
    if (proc.currentTurn) {
      const active = proc.currentTurn;
      proc.currentTurn = null;
      active.reject(new Error("ABORTED"));
    }
    try {
      proc.child.stdin.end();
      proc.child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }

  shutdownAll(): void {
    for (const convId of Array.from(this.warmProcesses.keys())) {
      this.invalidateConversation(convId);
    }
  }

  async runTurn(
    params: {
      conversationId: string;
      gear: "eco" | "agent";
      modelSlug: string;
      workspaceCwd: string;
      prompt: string;
      extraDirs?: string[];
    },
    callbacks: AgyTurnCallbacks = {}
  ): Promise<AgyTurnResult> {
    const prevLock = this.turnLocks.get(params.conversationId) || Promise.resolve();
    const runPromise = prevLock
      .catch(() => undefined)
      .then(() => this.executeTurnUnlocked(params, callbacks));
    this.turnLocks.set(
      params.conversationId,
      runPromise.finally(() => {
        if (this.turnLocks.get(params.conversationId) === runPromise) {
          this.turnLocks.delete(params.conversationId);
        }
      })
    );
    return runPromise;
  }

  private async executeTurnUnlocked(
    params: {
      conversationId: string;
      gear: "eco" | "agent";
      modelSlug: string;
      workspaceCwd: string;
      prompt: string;
      extraDirs?: string[];
    },
    callbacks: AgyTurnCallbacks = {}
  ): Promise<AgyTurnResult> {
    const paths = getPaths();
    fs.mkdirSync(paths.emptyWorkspace, { recursive: true });
    const targetCwd = params.gear === "eco" ? paths.emptyWorkspace : params.workspaceCwd;

    if (this.mockTurnHandler) {
      const prevTurns = this.mockTurnCounts.get(params.conversationId) || 0;
      const rotated = prevTurns >= MAX_WARM_TURNS_BEFORE_MASK_ROTATION;
      const turnInProc = rotated ? 1 : prevTurns + 1;
      if (rotated) {
        this.mockSentHashes.delete(params.conversationId);
      }
      this.mockTurnCounts.set(params.conversationId, turnInProc);

      const t0 = Date.now();
      const filter = new StreamingProseFilter(callbacks.onProseDelta, callbacks.onPatchBuffering);
      const mockOut = await this.mockTurnHandler(
        {
          conversationId: params.conversationId,
          gear: params.gear,
          modelSlug: params.modelSlug,
          cwd: targetCwd,
          prompt: params.prompt,
          turnNumberInProcess: turnInProc,
        },
        {
          ...callbacks,
          onProseDelta: (d) => filter.push(d),
        }
      );
      // Push full response through filter if mock didn't stream chunks itself
      if (!filter.flush() && mockOut.rawResponse) {
        const f2 = new StreamingProseFilter(callbacks.onProseDelta, callbacks.onPatchBuffering);
        f2.push(mockOut.rawResponse);
        const clean = f2.flush();
        return {
          agyConversationId: `mock-${params.conversationId}`,
          status: "SUCCESS",
          rawResponse: mockOut.rawResponse,
          cleanStreamedProse: clean,
          usage: {
            inputTokens: mockOut.usage?.inputTokens ?? 900,
            outputTokens: mockOut.usage?.outputTokens ?? 180,
            thinkingTokens: mockOut.usage?.thinkingTokens ?? 40,
            cacheReadTokens: mockOut.usage?.cacheReadTokens ?? (turnInProc > 1 ? 10500 : 0),
            totalTokens: mockOut.usage?.totalTokens ?? 1080,
          },
          durationMs: Date.now() - t0,
          wasWarmTurn: turnInProc > 1,
        };
      }
      return {
        agyConversationId: `mock-${params.conversationId}`,
        status: "SUCCESS",
        rawResponse: mockOut.rawResponse,
        cleanStreamedProse: filter.flush(),
        usage: {
          inputTokens: mockOut.usage?.inputTokens ?? 900,
          outputTokens: mockOut.usage?.outputTokens ?? 180,
          thinkingTokens: mockOut.usage?.thinkingTokens ?? 40,
          cacheReadTokens: mockOut.usage?.cacheReadTokens ?? (turnInProc > 1 ? 10500 : 0),
          totalTokens: mockOut.usage?.totalTokens ?? 1080,
        },
        durationMs: Date.now() - t0,
        wasWarmTurn: turnInProc > 1,
      };
    }

    const proc = this.ensureWarmProcess(
      params.conversationId,
      params.gear,
      params.modelSlug,
      targetCwd,
      params.extraDirs || []
    );

    const wasWarmTurn = proc.turnsCompleted > 0;

    return new Promise<AgyTurnResult>((resolve, reject) => {
      const filter = new StreamingProseFilter(
        callbacks.onProseDelta,
        callbacks.onPatchBuffering
      );
      proc.currentTurn = {
        filter,
        callbacks,
        startedAt: Date.now(),
        streamedRawText: "",
        activeToolSteps: new Set(),
        resolve,
        reject,
      };

      const msgLine =
        JSON.stringify({
          event: "user",
          message: {
            content: params.prompt,
          },
        }) + "\n";

      try {
        proc.child.stdin.write(msgLine, "utf8");
      } catch (err) {
        proc.currentTurn = null;
        this.invalidateConversation(params.conversationId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private ensureWarmProcess(
    conversationId: string,
    gear: "eco" | "agent",
    modelSlug: string,
    cwd: string,
    requestedExtraDirs: string[] = []
  ): WarmAgyProcess {
    const existing = this.warmProcesses.get(conversationId);
    const mergedExtraDirs = Array.from(
      new Set([...(existing?.extraDirs || []), ...requestedExtraDirs])
    ).slice(0, 8);

    if (existing && !existing.closed) {
      const hasAllRequestedDirs = requestedExtraDirs.every((d) =>
        existing.extraDirs.includes(d)
      );
      const shouldKeep =
        existing.gear === gear &&
        existing.modelSlug === modelSlug &&
        existing.cwd === cwd &&
        hasAllRequestedDirs &&
        existing.turnsCompleted < MAX_WARM_TURNS_BEFORE_MASK_ROTATION &&
        !(existing.turnsCompleted >= 2 && existing.lastTurnContextTokens >= MAX_ACTIVE_CONTEXT_BEFORE_ROTATION);

      if (shouldKeep) {
        return existing;
      }
      this.invalidateConversation(conversationId);
    }

    enrichProcessPath();
    const agyBin = findExecutable("agy");
    if (!agyBin) {
      throw new Error("agy CLI를 찾을 수 없습니다 (~/.gemini/bin/agy). Antigravity CLI 설치 여부를 확인하세요.");
    }

    const { ecoSettingsPath, agentSettingsPath } = writeIsolatedSettingsFiles();
    const settingsFile = gear === "eco" ? ecoSettingsPath : agentSettingsPath;

    const addDirArgs: string[] = [];
    if (gear === "agent") {
      for (const dir of mergedExtraDirs) {
        addDirArgs.push("--add-dir", dir);
      }
    }

    // IMPORTANT: Never pass `--agent` so we never trigger the 4.00x custom agent quota multiplier!
    // In `agent` gear (`stream-json` has no interactive Y/N terminal prompt), pass `--dangerously-skip-permissions`
    // and `--add-dir` for any external paths so git, build, test, and file tools execute without deny blocks.
    const args = [
      "--model",
      modelSlug,
      "--settings",
      settingsFile,
      "--disable-slash-commands",
      ...(gear === "agent" ? ["--dangerously-skip-permissions", ...addDirArgs] : []),
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ];

    const child = spawn(agyBin, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
      windowsHide: true,
      shell: process.platform === "win32" && /\.(?:cmd|bat)$/i.test(agyBin),
    });

    const proc: WarmAgyProcess = {
      child,
      gear,
      modelSlug,
      cwd,
      extraDirs: gear === "agent" ? mergedExtraDirs : [],
      agyConversationId: "",
      turnsCompleted: 0,
      lastTurnContextTokens: 0,
      cumulativeUsage: {
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
      },
      sentFileHashes: new Map(),
      stdoutBuf: "",
      stderrBuf: "",
      currentTurn: null,
      closed: false,
    };

    child.stdout.on("data", (chunk: Buffer) => {
      proc.stdoutBuf += chunk.toString("utf8");
      let nl: number;
      while ((nl = proc.stdoutBuf.indexOf("\n")) !== -1) {
        const line = proc.stdoutBuf.slice(0, nl).trim();
        proc.stdoutBuf = proc.stdoutBuf.slice(nl + 1);
        if (!line) continue;
        this.handleNdjsonLine(conversationId, proc, line);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      proc.stderrBuf += chunk.toString("utf8");
      if (proc.stderrBuf.length > 8000) {
        proc.stderrBuf = proc.stderrBuf.slice(-4000);
      }
    });

    child.on("error", (err) => {
      proc.closed = true;
      this.warmProcesses.delete(conversationId);
      if (proc.currentTurn) {
        const active = proc.currentTurn;
        proc.currentTurn = null;
        active.reject(err);
      }
    });

    child.on("close", (code) => {
      const wasClosed = proc.closed;
      proc.closed = true;
      this.warmProcesses.delete(conversationId);
      if (proc.currentTurn && !wasClosed) {
        const active = proc.currentTurn;
        proc.currentTurn = null;
        const errHint = proc.stderrBuf.trim() || `agy 프로세스가 비정상 종료되었습니다 (code ${code ?? "unknown"})`;
        active.reject(new Error(errHint));
      }
    });

    this.warmProcesses.set(conversationId, proc);
    return proc;
  }

  private handleNdjsonLine(
    conversationId: string,
    proc: WarmAgyProcess,
    line: string
  ): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const eventType = String(parsed.event || "");
    if (eventType === "init") {
      if (typeof parsed.conversation_id === "string") {
        proc.agyConversationId = parsed.conversation_id;
      }
      return;
    }

    const turn = proc.currentTurn;
    if (!turn) return;

    if (eventType === "step_update") {
      const su = (parsed.step_update || {}) as Record<string, unknown>;
      if (typeof su.conversation_id === "string" && !proc.agyConversationId) {
        proc.agyConversationId = su.conversation_id;
      }

      const stepType = String(su.step_type || "");
      const state = String(su.state || "");
      const stepIndex = Number(su.step_index ?? 0);

      if (stepType === "agent_response" && typeof su.text_delta === "string" && su.text_delta.length > 0) {
        turn.streamedRawText += su.text_delta;
        turn.filter.push(su.text_delta);
      } else if (stepType === "tool") {
        const toolInfo = (su.tool_info || {}) as Record<string, unknown>;
        const toolName = String(su.tool_name || toolInfo.name || "tool");
        const parameters =
          toolInfo.parameters && typeof toolInfo.parameters === "object"
            ? (toolInfo.parameters as Record<string, unknown>)
            : {};

        if (!turn.activeToolSteps.has(stepIndex)) {
          turn.activeToolSteps.add(stepIndex);
          turn.callbacks.onAgentToolStart?.({
            stepIndex,
            toolName,
            parameters,
          });
        }
        if (state === "DONE") {
          const errObj = toolInfo.error as { message?: string } | undefined;
          const outputStr =
            typeof toolInfo.output === "string"
              ? toolInfo.output
              : errObj?.message || "";
          turn.callbacks.onAgentToolEnd?.({
            stepIndex,
            toolName,
            parameters,
            output: outputStr,
            isError: Boolean(errObj),
            durationMs:
              typeof su.duration_seconds === "number"
                ? Math.round(su.duration_seconds * 1000)
                : undefined,
          });
        }
      }
      return;
    }

    if (eventType === "result") {
      const resObj = (parsed.result || {}) as Record<string, unknown>;
      if (typeof resObj.conversation_id === "string") {
        proc.agyConversationId = resObj.conversation_id;
      }

      const status = String(resObj.status || "SUCCESS");
      const finalResponse =
        typeof resObj.response === "string" && resObj.response.length > 0
          ? resObj.response
          : turn.streamedRawText;

      // If `resObj.response` arrived without incremental `text_delta`, push it through the filter now
      if (!turn.streamedRawText && finalResponse) {
        turn.filter.push(finalResponse);
      }
      const cleanProse = turn.filter.flush();

      const rawUsage = (resObj.usage || {}) as Record<string, number>;
      const cumIn = Number(rawUsage.input_tokens || 0);
      const cumOut = Number(rawUsage.output_tokens || 0);
      const cumThink = Number(rawUsage.thinking_tokens || 0);
      const cumCache = Number(rawUsage.cache_read_tokens || 0);
      const cumTotal = Number(rawUsage.total_tokens || 0);

      // Compute exact per-turn delta (`result.usage` in stream-json is cumulative over the session!)
      const deltaUsage: AgyTurnUsage = {
        inputTokens: Math.max(0, cumIn - proc.cumulativeUsage.inputTokens),
        outputTokens: Math.max(0, cumOut - proc.cumulativeUsage.outputTokens),
        thinkingTokens: Math.max(0, cumThink - proc.cumulativeUsage.thinkingTokens),
        cacheReadTokens: Math.max(0, cumCache - proc.cumulativeUsage.cacheReadTokens),
        totalTokens: Math.max(0, cumTotal - proc.cumulativeUsage.totalTokens),
      };

      proc.lastTurnContextTokens = deltaUsage.inputTokens + deltaUsage.cacheReadTokens;
      proc.cumulativeUsage = {
        inputTokens: Math.max(proc.cumulativeUsage.inputTokens, cumIn),
        outputTokens: Math.max(proc.cumulativeUsage.outputTokens, cumOut),
        thinkingTokens: Math.max(proc.cumulativeUsage.thinkingTokens, cumThink),
        cacheReadTokens: Math.max(proc.cumulativeUsage.cacheReadTokens, cumCache),
        totalTokens: Math.max(proc.cumulativeUsage.totalTokens, cumTotal),
      };

      const wasWarm = proc.turnsCompleted > 0;
      if (status === "SUCCESS") {
        proc.turnsCompleted += 1;
      } else {
        // Reset unhealthy session after an error result
        setTimeout(() => this.invalidateConversation(conversationId), 0);
      }

      proc.currentTurn = null;
      turn.resolve({
        agyConversationId: proc.agyConversationId,
        status,
        rawResponse: finalResponse,
        cleanStreamedProse: cleanProse,
        usage: deltaUsage,
        durationMs: Date.now() - turn.startedAt,
        error: typeof resObj.error === "string" ? resObj.error : undefined,
        wasWarmTurn: wasWarm,
      });
    }
  }
}
