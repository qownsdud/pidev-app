import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { DiagnosticItem } from "../../src/types/pidevBridge.ts";
import { findExecutable, getPaths, isUnsafeRootOrHome } from "./paths.ts";

interface PendingRpc {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

class SerenaMcpSession {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buf = "";
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private initPromise: Promise<boolean> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly workspaceRoot: string;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = workspaceRoot;
  }

  private bumpIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.close();
    }, 90_000);
    this.idleTimer.unref?.();
  }

  async ensureStarted(timeoutMs = 20_000): Promise<boolean> {
    if (this.proc && this.initPromise) {
      this.bumpIdleTimer();
      return this.initPromise;
    }

    const serenaBin = findExecutable("serena");
    if (!serenaBin) return false;

    const paths = getPaths();
    const realRoot = fs.existsSync(this.workspaceRoot)
      ? fs.realpathSync(this.workspaceRoot)
      : paths.emptyWorkspace;

    const targetDir = isUnsafeRootOrHome(realRoot) ? paths.emptyWorkspace : realRoot;
    if (targetDir === paths.emptyWorkspace) {
      fs.mkdirSync(paths.emptyWorkspace, { recursive: true });
    }

    const args = [
      "start-mcp-server",
      "--context",
      "ide-assistant",
      "--agent-interface",
      "tools",
      "--open-web-dashboard",
      "False",
      "--enable-web-dashboard",
      "False",
      "--enable-gui-log-window",
      "False",
      "--project",
      targetDir,
    ];

    this.proc = spawn(serenaBin, args, {
      cwd: targetDir,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.proc.stdout.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, nl).replace(/\r$/, "").trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as {
            id?: number;
            result?: unknown;
            error?: { message?: string };
          };
          if (typeof msg.id === "number" && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) {
              p.reject(new Error(msg.error.message || "Serena MCP error"));
            } else {
              p.resolve(msg.result);
            }
          }
        } catch {
          // ignore non-JSON log lines
        }
      }
    });

    this.proc.on("error", () => {
      this.rejectAll(new Error("Serena MCP process failed"));
      this.proc = null;
      this.initPromise = null;
    });

    this.proc.on("exit", () => {
      this.rejectAll(new Error("Serena MCP process exited"));
      this.proc = null;
      this.initPromise = null;
    });

    this.initPromise = (async () => {
      try {
        await this.request(
          "initialize",
          {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "pidev-bridge", version: "1.0.0" },
          },
          timeoutMs
        );
        this.notify("notifications/initialized", {});
        this.bumpIdleTimer();
        return true;
      } catch {
        this.close();
        return false;
      }
    })();

    return this.initPromise;
  }

  private rejectAll(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.proc) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (!this.proc) return Promise.reject(new Error("Serena MCP not running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`Serena MCP timeout (${method})`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs = 15_000): Promise<string | null> {
    const ok = await this.ensureStarted(timeoutMs);
    if (!ok) return null;
    this.bumpIdleTimer();
    try {
      const res = (await this.request("tools/call", { name, arguments: args }, timeoutMs)) as {
        content?: Array<{ type?: string; text?: string }>;
        isError?: boolean;
      };
      if (!res || res.isError) return null;
      const texts = (res.content || [])
        .filter((c) => c && typeof c.text === "string")
        .map((c) => c.text!)
        .join("\n");
      return texts || null;
    } catch {
      return null;
    }
  }

  close(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.rejectAll(new Error("Serena MCP session closed"));
    if (this.proc) {
      try {
        this.proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      this.proc = null;
    }
    this.initPromise = null;
  }
}

export class SerenaClientPool {
  private sessions = new Map<string, SerenaMcpSession>();

  private getSession(workspaceRoot: string): SerenaMcpSession {
    const key = path.resolve(workspaceRoot);
    let sess = this.sessions.get(key);
    if (!sess) {
      sess = new SerenaMcpSession(key);
      this.sessions.set(key, sess);
    }
    return sess;
  }

  isAvailable(): boolean {
    return Boolean(findExecutable("serena"));
  }

  async callTool(
    workspaceRoot: string,
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs = 15_000
  ): Promise<string | null> {
    if (!this.isAvailable()) return null;
    return this.getSession(workspaceRoot).callTool(toolName, args, timeoutMs);
  }

  async getFileErrorDiagnostics(
    workspaceRoot: string,
    relPath: string,
    timeoutMs = 15_000
  ): Promise<DiagnosticItem[]> {
    const raw = await this.callTool(
      workspaceRoot,
      "get_diagnostics_for_file",
      {
        relative_path: relPath,
        min_severity: 1, // 1 = Error only
      },
      timeoutMs
    );
    if (!raw) return [];
    return parseSerenaDiagnosticsOutput(relPath, raw);
  }

  async getSymbolsOverview(
    workspaceRoot: string,
    relPath: string,
    timeoutMs = 12_000
  ): Promise<string | null> {
    return this.callTool(workspaceRoot, "get_symbols_overview", { relative_path: relPath }, timeoutMs);
  }

  async findReferencingSymbols(
    workspaceRoot: string,
    relPath: string,
    namePath: string,
    timeoutMs = 12_000
  ): Promise<string | null> {
    return this.callTool(
      workspaceRoot,
      "find_referencing_symbols",
      { relative_path: relPath, name_path: namePath },
      timeoutMs
    );
  }

  async findSymbol(
    workspaceRoot: string,
    namePath: string,
    relPath?: string,
    timeoutMs = 12_000
  ): Promise<string | null> {
    const args: Record<string, unknown> = {
      name_path: namePath,
      include_body: true,
    };
    if (relPath) args.relative_path = relPath;
    return this.callTool(workspaceRoot, "find_symbol", args, timeoutMs);
  }

  shutdownAll(): void {
    for (const [, sess] of this.sessions) {
      sess.close();
    }
    this.sessions.clear();
  }
}

export function parseSerenaDiagnosticsOutput(defaultRelPath: string, raw: string): DiagnosticItem[] {
  const out: DiagnosticItem[] = [];
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "{}" || trimmed === "[]" || /no diagnostics/i.test(trimmed)) {
    return out;
  }

  // Serena returns JSON grouped as: { [relPath]: { [severity]: { [symbol]: [diag, ...] } } } or string lines
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [fileKey, sevMap] of Object.entries(parsed)) {
        if (!sevMap || typeof sevMap !== "object") continue;
        for (const [sevKey, symMap] of Object.entries(sevMap as Record<string, unknown>)) {
          const isErr = /error|^1$/i.test(sevKey);
          if (!isErr) continue;
          if (!symMap || typeof symMap !== "object") continue;
          for (const [symName, list] of Object.entries(symMap as Record<string, unknown>)) {
            const arr = Array.isArray(list) ? list : [list];
            for (const item of arr) {
              if (typeof item === "string") {
                const lineMatch = item.match(/(?:line\s*|:)(\d+)/i);
                out.push({
                  relPath: fileKey || defaultRelPath,
                  line: lineMatch ? Number(lineMatch[1]) : 1,
                  severity: "error",
                  symbol: symName !== "<file>" ? symName : undefined,
                  message: item,
                  source: "serena-lsp",
                });
              } else if (item && typeof item === "object") {
                const obj = item as Record<string, unknown>;
                const range = obj.range as { start?: { line?: number } } | undefined;
                const line =
                  typeof obj.line === "number"
                    ? obj.line
                    : typeof range?.start?.line === "number"
                      ? range.start.line + 1
                      : 1;
                const msg = String(obj.message || obj.text || JSON.stringify(obj));
                out.push({
                  relPath: fileKey || defaultRelPath,
                  line,
                  severity: "error",
                  symbol: symName !== "<file>" ? symName : undefined,
                  message: msg,
                  source: "serena-lsp",
                });
              }
            }
          }
        }
      }
      return out;
    }
  } catch {
    // fallback to line-based parsing if Serena outputs plain text/YAML
  }

  for (const line of trimmed.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || !/error/i.test(s)) continue;
    const m = s.match(/(?:line\s+|:)(\d+)(?::\d+)?\s*[-:]?\s*(.+)/i);
    out.push({
      relPath: defaultRelPath,
      line: m ? Number(m[1]) : 1,
      severity: "error",
      message: m ? m[2].trim() : s,
      source: "serena-lsp",
    });
  }
  return out;
}

export const serenaPool = new SerenaClientPool();
