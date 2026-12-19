import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";

export interface MountedPtyHandle {
  ptyId: string;
  launchAgy: () => Promise<void>;
  clear: () => void;
  fit: () => void;
  dispose: (killRemote?: boolean) => Promise<void>;
}

const activeTerminals = new Map<
  string,
  {
    term: Terminal;
    fitAddon: FitAddon;
    ro: ResizeObserver | null;
  }
>();

export function dispatchPtyDataToTerminal(ptyId: string, data: string): void {
  const entry = activeTerminals.get(ptyId);
  if (entry) {
    entry.term.write(data);
  }
}

export function dispatchPtyExitToTerminal(ptyId: string, exitCode: number): void {
  const entry = activeTerminals.get(ptyId);
  if (entry) {
    entry.term.writeln(`\r\n\x1b[90m[프로세스 종료: exit code ${exitCode}]\x1b[0m`);
  }
}

export async function mountPtyIntoViewer(
  containerEl: HTMLElement,
  cwd: string,
  existingPtyId?: string | null,
  opts: { initialCommand?: string; title?: string } = {}
): Promise<MountedPtyHandle> {
  containerEl.innerHTML = "";
  const host = document.createElement("div");
  host.style.cssText = "flex:1; width:100%; height:100%; background:#0f172a; padding:6px 8px; overflow:hidden;";
  containerEl.appendChild(host);

  const term = new Terminal({
    cursorBlink: true,
    fontFamily: '"PidevMono", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: 13,
    lineHeight: 1.25,
    scrollback: 5000,
    theme: {
      background: "#0f172a",
      foreground: "#e2e8f0",
      cursor: "#818cf8",
      selectionBackground: "rgba(129, 140, 248, 0.3)",
    },
  });
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.open(host);
  try {
    fitAddon.fit();
  } catch {
    // ignore before layout
  }

  let ptyId = existingPtyId || "";
  if (!ptyId) {
    const res = await fetch("/api/pty/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd,
        cols: term.cols || 96,
        rows: term.rows || 28,
        title: opts.title,
        initialCommand: opts.initialCommand,
      }),
    });
    const data = (await res.json()) as { ptyId?: string; error?: string };
    if (!res.ok || !data.ptyId) {
      throw new Error(data.error || "PTY 생성 실패");
    }
    ptyId = data.ptyId;
  } else {
    // Hydrate daemon scrollback ring-buffer when attaching to an existing PTY
    try {
      const sbRes = await fetch(`/api/pty/scrollback?ptyId=${encodeURIComponent(ptyId)}`);
      if (sbRes.ok) {
        const sbData = (await sbRes.json()) as { scrollback?: string };
        if (sbData.scrollback) {
          term.write(sbData.scrollback);
        }
      }
    } catch {
      // ignore hydration failure
    }
  }

  term.onData((input) => {
    void fetch("/api/pty/write", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ptyId, data: input }),
    });
  });

  const fit = () => {
    try {
      fitAddon.fit();
      void fetch("/api/pty/resize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ptyId, cols: term.cols, rows: term.rows }),
      });
    } catch {
      // ignore
    }
  };

  let ro: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(() => fit());
    ro.observe(host);
  }

  activeTerminals.set(ptyId, { term, fitAddon, ro });
  requestAnimationFrame(() => {
    fit();
    term.focus();
  });

  return {
    ptyId,
    launchAgy: async () => {
      await fetch("/api/pty/write", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ptyId, data: "agy\r" }),
      });
      term.focus();
    },
    clear: () => term.clear(),
    fit,
    dispose: async (killRemote = false) => {
      ro?.disconnect();
      activeTerminals.delete(ptyId);
      term.dispose();
      if (killRemote) {
        await fetch("/api/pty/close", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ptyId }),
        }).catch(() => {});
      }
    },
  };
}

(window as unknown as { pidevPtyViewer: unknown }).pidevPtyViewer = {
  mountPtyIntoViewer,
  dispatchPtyDataToTerminal,
  dispatchPtyExitToTerminal,
};
