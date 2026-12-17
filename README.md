# pidev

**Ultra-Low-Quota Antigravity In-App Desktop Console** (`AST Signature Pruning` + `Observation Masking` + `Warm Prefix Cache` + `3-Stage Cascade Patch` + `Serena LSP` + `RTK`).

`pidev` delivers a pure, self-contained desktop coding workspace powered by your official Google AI Pro **Antigravity (`agy`)** runtime — **never opening external web browsers** — while reducing per-task quota consumption by **~8x–15x** through local deterministic pre/post-processing.

---

## Core Architecture (5-Layer Quota Reduction)

1. **2-Gear In-App `agy` Engine (`Eco 1-Shot` + `Deep Agent`)**
   - **Gear 1 — `⚡ Eco 1-Shot` (Default):** Runs `agy` in an isolated zero-tool sandbox (`toolPermission: "strict"`, all file/shell/MCP/browser tools denied, `--disable-slash-commands`, and no `--agent` flag to avoid the `4.00x` custom agent quota penalty). Eliminates $O(K^2)$ multi-turn exploration loops by shifting file discovery, patching, and verification to 0-quota local engines.
   - **1-Bounce Auto-Fetch (`[NEED_FILES]`):** If an outlined file's full implementation is strictly needed, the model emits `[NEED_FILES: path/a.ts]` and `pidev` automatically promotes and re-queries once (`MAX_BOUNCES = 1`).
   - **Gear 2 — `🔍 Deep Agent`:** Full autonomous `agy` workspace agent for open-ended multi-file investigations, streaming live tool calls into `STEPS` cards with pre-edit file rollback checkpoints.

2. **AST Signature Pruning & $k$-Hop Dependency Graph (`TZeroAlgorithm` / `RepoGraph` / `LocAgent`)**
   - Keeps primary target files at 100% full text fidelity while compressing 1-hop imported/referencing files (`Serena LSP` + static AST import graph) into **typed structural signatures** (~85%–94% smaller).

3. **Warm Persistent Stream & JetBrains Observation Masking (`arXiv:2508.21433`)**
   - Maintains a warm `agy --input-format stream-json --output-format stream-json` process per conversation so Turns 2..6 hit server-side `cache_read_tokens` (~80%–98% cache hit) and skip re-sending unchanged files.
   - Rotates automatically after 6 turns (or >75k active context tokens) using zero-LLM **Observation Masking**, replacing bulky old diffs and code dumps with 1-line deterministic placeholders.

4. **0-Quota 3-Stage Cascade Patch Engine + Byte-Exact Turn Rollback**
   - Applies `[PIDEV-PATCH-V1]` unified diffs locally via `Romelium/mpatch` → zero-dependency `builtinFuzzyPatcher` (`CRLF`/`LF` preservation, relative indentation realignment, `...` wildcard anchors) → optional local Ollama `Osmosis-Apply-1.7B`.
   - Every turn records content-addressed pre-images (`turnCheckpoints`), enabling per-turn `✎`/`×` edit/delete with interactive file rollback preview.

5. **0-Quota Auto-Verify Gate (`Serena LSP` + `RTK`) & Live Quota Meter**
   - Verifies patched files locally with `Serena LSP` + project typecheck/test commands, compresses logs via `RTK`, attempts 0-quota local `Ollama` micro-repair first, and displays live `agy usage --json` 5-hour & weekly quota percentages in the top bar.

---

## Standalone Single-File Installers

- **Ubuntu / Linux:** `./release/pidev-install-linux.sh` (or `./install.sh`)
- **Windows:** `release/pidev-install-windows.ps1` (or `Install-pidev.bat`)
- **Uninstall Desktop Entry (Linux):** `./uninstall-desktop.sh`

---

## Development & Packaging Commands

```bash
npm install              # Install dependencies (Node >= 24.15.0)
npm run typecheck        # Strict TypeScript check (tsc --noEmit)
npm test                 # Run automated unit & E2E tests
npm run build            # Bundle Electron main/preload/CLI + PTY viewer client
npm run desktop          # Launch pidev Desktop app in dev mode
npm run doctor           # Run CLI toolchain & Antigravity quota diagnostics
npm run build:linux      # Build Linux unpacked dir, AppImage, and .deb
npm run build:installer  # Regenerate release/ single-file installers
```
