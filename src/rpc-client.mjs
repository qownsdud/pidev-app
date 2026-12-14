import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";

export class PiRpcClient extends EventEmitter {
  constructor({
    cwd,
    provider,
    model,
    sessionDir,
    sessionId,
    noSession = false,
    appendSystemPrompt = "",
  } = {}) {
    super();
    this.cwd = cwd;
    this.provider = provider;
    this.model = model;
    this.sessionDir = sessionDir;
    this.sessionId = sessionId;
    this.noSession = noSession;
    this.appendSystemPrompt = appendSystemPrompt;
    this.proc = null;
    this.buf = "";
    this.reqCounter = 0;
    this.pending = new Map();
  }

  start() {
    if (this.proc) return;
    const args = ["--mode", "rpc"];
    if (this.noSession) {
      args.push("--no-session");
    } else {
      if (this.sessionDir) args.push("--session-dir", this.sessionDir);
      if (this.sessionId) args.push("--session-id", this.sessionId);
    }
    if (this.provider) args.push("--provider", this.provider);
    if (this.model) args.push("--model", this.model);
    if (this.appendSystemPrompt) {
      args.push("--append-system-prompt", this.appendSystemPrompt);
    }

    this.proc = spawn("pi", args, {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      shell: process.platform === "win32",
      windowsHide: true,
    });

    // Strict LF framing (do NOT use node:readline which splits on U+2028/U+2029)
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk.toString("utf8");
      let idx;
      while ((idx = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, idx).replace(/\r$/, "");
        this.buf = this.buf.slice(idx + 1);
        if (!line.trim()) continue;
        let record;
        try {
          record = JSON.parse(line);
        } catch (err) {
          this.emit("stderr", `[rpc parse error] ${err.message}\n`);
          continue;
        }
        if (record.type === "response" && record.id && this.pending.has(record.id)) {
          const { resolve, reject } = this.pending.get(record.id);
          this.pending.delete(record.id);
          if (record.success) resolve(record);
          else reject(new Error(record.error || `RPC command '${record.command}' failed`));
        } else {
          this.emit("event", record);
        }
      }
    });

    this.proc.stderr.on("data", (chunk) => {
      this.emit("stderr", chunk.toString("utf8"));
    });

    this.proc.on("exit", (code, signal) => {
      for (const [, { reject }] of this.pending) {
        reject(new Error(`pi rpc exited (code=${code}, signal=${signal})`));
      }
      this.pending.clear();
      this.proc = null;
      this.emit("exit", { code, signal });
    });
  }

  send(commandObj, timeoutMs = 30000) {
    if (!this.proc) throw new Error("Pi RPC process is not running");
    const id = `req-${++this.reqCounter}`;
    const payload = JSON.stringify({ id, ...commandObj }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`RPC timeout for '${commandObj.type}'`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.proc.stdin.write(payload);
    });
  }

  stop() {
    if (!this.proc) return;
    try {
      this.proc.kill("SIGTERM");
    } catch {}
    this.proc = null;
  }
}
