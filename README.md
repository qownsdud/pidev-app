# pidev

Open Harness Desktop App & CLI (`Pi` + `Serena LSP` + `RTK` + `context-mode`).

## Features
- **VS Code-style Explorer Sidebar:** Add multiple project folders, expand/collapse subdirectories, resizable divider.
- **Per-Location Scoped CLI Chat:** Selecting a folder or file binds `pi --mode rpc` to that location; multiple conversations per location.
- **On-Demand File Viewer & Editor:** Images (zoom `-`/`+`/`fit`/wheel), Text/Code/Markdown (`edit` + `Ctrl+S` save, `md`/`raw` toggle), PDF (native viewer).
- **Auth & Usage:** Google AI Ultra OAuth login/logout with account display, local 5H/7D session token usage meter, built-in Doctor & Setup modal.

## Standalone Install (Single File, Zero GitHub Reference)
Download only the installer file for your OS from `release/` and run it:

- **Ubuntu / Linux:** `release/pidev-install-linux.sh`
  - Right-click → **Run as a Program**, or run `./pidev-install-linux.sh` in terminal.
- **Windows:** `release/pidev-install-windows.ps1`
  - Right-click → **Run with PowerShell**.

## Continue Development on Another PC
```bash
git clone https://github.com/qownsdud/pidev-app.git
cd pidev-app
./install.sh          # Sets up Node 24, uv, pi, context-mode, rtk, serena
npm run desktop       # Launch dev Electron window
npm run build:installer  # Regenerate release/ single-file installers
```
