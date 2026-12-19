import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { PtyDataEvent, PtyExitEvent, PtySessionInfo } from "../../src/types/pidevBridge.ts";
import { enrichProcessPath, findExecutable, getPaths } from "../shared/paths.ts";

interface ManagedPty {
  info: PtySessionInfo;
  scrollback: string;
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  kill: () => void;
}

const MAX_PTY_SCROLLBACK_CHARS = 65_536;

const PYTHON_PTY_BRIDGE_SCRIPT = `
import base64
import fcntl
import json
import os
import pty
import signal
import struct
import subprocess
import sys
import termios
import threading

shell_cmd = sys.argv[1]
cols = max(20, int(sys.argv[2]))
rows = max(5, int(sys.argv[3]))

master_fd, slave_fd = pty.openpty()

def set_winsize(fd, r, c):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except Exception:
        pass

set_winsize(slave_fd, rows, cols)

def child_setup():
    os.setsid()
    try:
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)
    except Exception:
        pass

shell_args = [shell_cmd]
base_name = os.path.basename(shell_cmd)
if base_name in ("bash", "zsh", "sh", "fish"):
    shell_args.append("-i")

proc = subprocess.Popen(
    shell_args,
    stdin=slave_fd,
    stdout=slave_fd,
    stderr=slave_fd,
    preexec_fn=child_setup,
    close_fds=True,
)
os.close(slave_fd)

sys.stdout.write(json.dumps({"t": "p", "pid": proc.pid}) + "\\n")
sys.stdout.flush()

def stdin_reader():
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
            t = msg.get("t")
            if t == "d":
                raw = base64.b64decode(msg.get("b", ""))
                if raw:
                    os.write(master_fd, raw)
            elif t == "r":
                c = max(20, int(msg.get("c", 80)))
                r = max(5, int(msg.get("r", 24)))
                set_winsize(master_fd, r, c)
                try:
                    os.killpg(os.getpgid(proc.pid), signal.SIGWINCH)
                except Exception:
                    pass
            elif t == "k":
                try:
                    os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
                except Exception:
                    proc.terminate()
                break
        except Exception:
            pass

reader_thread = threading.Thread(target=stdin_reader, daemon=True)
reader_thread.start()

try:
    while True:
        try:
            chunk = os.read(master_fd, 8192)
            if not chunk:
                break
            b64 = base64.b64encode(chunk).decode("ascii")
            sys.stdout.write(json.dumps({"t": "d", "b": b64}) + "\\n")
            sys.stdout.flush()
        except OSError:
            break
finally:
    try:
        os.close(master_fd)
    except Exception:
        pass
    code = proc.wait()
    sys.stdout.write(json.dumps({"t": "x", "code": code if code is not None else 0}) + "\\n")
    sys.stdout.flush()
`;

function resolveDefaultShell(): string {
  if (process.platform === "win32") {
    return findExecutable("pwsh") || findExecutable("powershell") || process.env.COMSPEC || "cmd.exe";
  }
  const envShell = process.env.SHELL;
  if (envShell && fs.existsSync(envShell)) return envShell;
  for (const candidate of ["/bin/bash", "/usr/bin/bash", "/bin/zsh", "/bin/sh"]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "/bin/sh";
}

export class PtyManager extends EventEmitter {
  private sessions = new Map<string, ManagedPty>();
  private counter = 0;

  private recordAndEmitData(ptyId: string, data: string): void {
    const sess = this.sessions.get(ptyId);
    if (sess && data) {
      sess.scrollback += data;
      if (sess.scrollback.length > MAX_PTY_SCROLLBACK_CHARS) {
        sess.scrollback = sess.scrollback.slice(-MAX_PTY_SCROLLBACK_CHARS);
      }
    }
    this.emit("data", { ptyId, data } satisfies PtyDataEvent);
  }

  async createSession(opts: {
    cwd?: string;
    cols?: number;
    rows?: number;
    title?: string;
    initialCommand?: string;
    preferPythonFallback?: boolean;
  } = {}): Promise<PtySessionInfo> {
    enrichProcessPath();
    const paths = getPaths();
    const targetCwd =
      opts.cwd && fs.existsSync(opts.cwd) && fs.statSync(opts.cwd).isDirectory()
        ? opts.cwd
        : paths.home;

    const cols = Math.max(20, Math.floor(opts.cols || 100));
    const rows = Math.max(5, Math.floor(opts.rows || 28));
    const ptyId = `pty-${++this.counter}-${crypto.randomBytes(3).toString("hex")}`;
    const shell = resolveDefaultShell();
    const title = opts.title || `Shell #${this.counter}`;

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string") env[k] = v;
    }
    env.TERM = "xterm-256color";
    env.COLORTERM = "truecolor";

    // 1. Primary: Try native node-pty
    if (!opts.preferPythonFallback) {
      const nodePtySession = await this.trySpawnNodePty({
        ptyId,
        shell,
        cwd: targetCwd,
        cols,
        rows,
        title,
        env,
      });
      if (nodePtySession) {
        this.sessions.set(ptyId, nodePtySession);
        if (opts.initialCommand?.trim()) {
          setTimeout(() => this.write(ptyId, `${opts.initialCommand!.trim()}\r`), 60);
        }
        return nodePtySession.info;
      }
    }

    // 2. Secondary (POSIX): Python standard-library `pty.openpty()` full TTY bridge
    if (process.platform !== "win32") {
      const pyBin = findExecutable("python3") || findExecutable("python");
      if (pyBin) {
        const pySession = await this.spawnPythonPtyBridge({
          ptyId,
          pyBin,
          shell,
          cwd: targetCwd,
          cols,
          rows,
          title,
          env,
        });
        this.sessions.set(ptyId, pySession);
        if (opts.initialCommand?.trim()) {
          setTimeout(() => this.write(ptyId, `${opts.initialCommand!.trim()}\r`), 60);
        }
        return pySession.info;
      }
    }

    // 3. Tertiary fallback: Standard child_process pipe shell
    const pipeSession = this.spawnPipeFallback({
      ptyId,
      shell,
      cwd: targetCwd,
      title,
      env,
    });
    this.sessions.set(ptyId, pipeSession);
    if (opts.initialCommand?.trim()) {
      setTimeout(() => this.write(ptyId, `${opts.initialCommand!.trim()}\n`), 60);
    }
    return pipeSession.info;
  }

  private async trySpawnNodePty(params: {
    ptyId: string;
    shell: string;
    cwd: string;
    cols: number;
    rows: number;
    title: string;
    env: Record<string, string>;
  }): Promise<ManagedPty | null> {
    try {
      const imported = (await import("node-pty")) as unknown as {
        spawn?: (
          file: string,
          args: string[],
          options: Record<string, unknown>
        ) => {
          pid: number;
          write(data: string): void;
          resize(cols: number, rows: number): void;
          kill(signal?: string): void;
          onData(cb: (data: string) => void): void;
          onExit(cb: (ev: { exitCode: number; signal?: number }) => void): void;
        };
        default?: {
          spawn?: (
            file: string,
            args: string[],
            options: Record<string, unknown>
          ) => {
            pid: number;
            write(data: string): void;
            resize(cols: number, rows: number): void;
            kill(signal?: string): void;
            onData(cb: (data: string) => void): void;
            onExit(cb: (ev: { exitCode: number; signal?: number }) => void): void;
          };
        };
      };

      const spawnFn = imported.spawn || imported.default?.spawn;
      if (typeof spawnFn !== "function") return null;

      const args =
        process.platform === "win32"
          ? []
          : ["bash", "zsh", "sh", "fish"].some((s) => params.shell.endsWith(s))
            ? ["-i"]
            : [];

      const ptyProc = spawnFn(params.shell, args, {
        name: "xterm-256color",
        cols: params.cols,
        rows: params.rows,
        cwd: params.cwd,
        env: params.env,
      });

      const info: PtySessionInfo = {
        ptyId: params.ptyId,
        cwd: params.cwd,
        title: params.title,
        backend: "node-pty",
        pid: ptyProc.pid,
        alive: true,
      };

      ptyProc.onData((data: string) => {
        this.recordAndEmitData(params.ptyId, data);
      });

      ptyProc.onExit(({ exitCode, signal }) => {
        info.alive = false;
        this.sessions.delete(params.ptyId);
        const ev: PtyExitEvent = { ptyId: params.ptyId, exitCode, signal };
        this.emit("exit", ev);
      });

      return {
        info,
        scrollback: "",
        write: (data: string) => ptyProc.write(data),
        resize: (c: number, r: number) => {
          try {
            ptyProc.resize(Math.max(20, c), Math.max(5, r));
          } catch {
            // ignore resize after exit
          }
        },
        kill: () => {
          try {
            ptyProc.kill();
          } catch {
            // ignore
          }
        },
      };
    } catch {
      // Expected if node-pty native addon ABI differs between Node 24 and Electron 41
      return null;
    }
  }

  private async spawnPythonPtyBridge(params: {
    ptyId: string;
    pyBin: string;
    shell: string;
    cwd: string;
    cols: number;
    rows: number;
    title: string;
    env: Record<string, string>;
  }): Promise<ManagedPty> {
    const proc = spawn(
      params.pyBin,
      ["-u", "-c", PYTHON_PTY_BRIDGE_SCRIPT, params.shell, String(params.cols), String(params.rows)],
      {
        cwd: params.cwd,
        env: params.env,
        stdio: ["pipe", "pipe", "pipe"],
      }
    );

    const info: PtySessionInfo = {
      ptyId: params.ptyId,
      cwd: params.cwd,
      title: params.title,
      backend: "python-pty",
      pid: proc.pid || 0,
      alive: true,
    };

    let stdoutBuf = "";
    let exitEmitted = false;

    proc.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      let nl: number;
      while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { t?: string; b?: string; pid?: number; code?: number };
          if (msg.t === "p" && typeof msg.pid === "number") {
            info.pid = msg.pid;
          } else if (msg.t === "d" && typeof msg.b === "string") {
            const decoded = Buffer.from(msg.b, "base64").toString("utf8");
            this.recordAndEmitData(params.ptyId, decoded);
          } else if (msg.t === "x" && !exitEmitted) {
            exitEmitted = true;
            info.alive = false;
            this.sessions.delete(params.ptyId);
            this.emit("exit", {
              ptyId: params.ptyId,
              exitCode: Number(msg.code ?? 0),
            } satisfies PtyExitEvent);
          }
        } catch {
          // ignore malformed line
        }
      }
    });

    proc.on("close", (code) => {
      if (!exitEmitted) {
        exitEmitted = true;
        info.alive = false;
        this.sessions.delete(params.ptyId);
        this.emit("exit", {
          ptyId: params.ptyId,
          exitCode: code ?? 0,
        } satisfies PtyExitEvent);
      }
    });

    const sendFrame = (obj: Record<string, unknown>): void => {
      if (!info.alive || !proc.stdin.writable) return;
      try {
        proc.stdin.write(JSON.stringify(obj) + "\n");
      } catch {
        // ignore
      }
    };

    return {
      info,
      scrollback: "",
      write: (data: string) => {
        const b64 = Buffer.from(data, "utf8").toString("base64");
        sendFrame({ t: "d", b: b64 });
      },
      resize: (cols: number, rows: number) => {
        sendFrame({ t: "r", c: Math.max(20, cols), r: Math.max(5, rows) });
      },
      kill: () => {
        sendFrame({ t: "k" });
        setTimeout(() => {
          try {
            proc.kill("SIGTERM");
          } catch {
            // ignore
          }
        }, 150);
      },
    };
  }

  private spawnPipeFallback(params: {
    ptyId: string;
    shell: string;
    cwd: string;
    title: string;
    env: Record<string, string>;
  }): ManagedPty {
    const proc = spawn(params.shell, [], {
      cwd: params.cwd,
      env: params.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const info: PtySessionInfo = {
      ptyId: params.ptyId,
      cwd: params.cwd,
      title: params.title,
      backend: "pipe-fallback",
      pid: proc.pid || 0,
      alive: true,
    };

    const forward = (chunk: Buffer): void => {
      this.recordAndEmitData(
        params.ptyId,
        chunk.toString("utf8").replace(/\r?\n/g, "\r\n")
      );
    };

    proc.stdout.on("data", forward);
    proc.stderr.on("data", forward);
    proc.on("close", (code) => {
      info.alive = false;
      this.sessions.delete(params.ptyId);
      this.emit("exit", {
        ptyId: params.ptyId,
        exitCode: code ?? 0,
      } satisfies PtyExitEvent);
    });

    return {
      info,
      scrollback: "",
      write: (data: string) => {
        if (proc.stdin.writable) {
          proc.stdin.write(data.replace(/\r/g, "\n"));
        }
      },
      resize: () => {
        // no-op for basic pipe fallback
      },
      kill: () => {
        try {
          proc.kill();
        } catch {
          // ignore
        }
      },
    };
  }

  write(ptyId: string, data: string): boolean {
    const sess = this.sessions.get(ptyId);
    if (!sess || !sess.info.alive) return false;
    sess.write(data);
    return true;
  }

  resize(ptyId: string, cols: number, rows: number): boolean {
    const sess = this.sessions.get(ptyId);
    if (!sess || !sess.info.alive) return false;
    sess.resize(cols, rows);
    return true;
  }

  close(ptyId: string): boolean {
    const sess = this.sessions.get(ptyId);
    if (!sess) return false;
    sess.kill();
    this.sessions.delete(ptyId);
    return true;
  }

  list(): PtySessionInfo[] {
    return Array.from(this.sessions.values()).map((s) => ({ ...s.info }));
  }

  getSession(ptyId: string): PtySessionInfo | null {
    const sess = this.sessions.get(ptyId);
    return sess ? { ...sess.info } : null;
  }

  getScrollback(ptyId: string): string {
    return this.sessions.get(ptyId)?.scrollback || "";
  }

  shutdownAll(): void {
    for (const [id, sess] of this.sessions.entries()) {
      try {
        sess.kill();
      } catch {
        // ignore
      }
      this.sessions.delete(id);
    }
  }
}
