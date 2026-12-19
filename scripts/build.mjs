import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distElectron = path.join(rootDir, "dist-electron");
const publicBundle = path.join(rootDir, "public", "bundle");

fs.rmSync(distElectron, { recursive: true, force: true });
fs.rmSync(publicBundle, { recursive: true, force: true });
fs.mkdirSync(distElectron, { recursive: true });
fs.mkdirSync(publicBundle, { recursive: true });

await Promise.all([
  esbuild.build({
    entryPoints: [path.join(rootDir, "electron", "main.ts")],
    outfile: path.join(distElectron, "main.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    external: ["electron", "ws", "node-pty"],
    sourcemap: false,
  }),
  esbuild.build({
    entryPoints: [path.join(rootDir, "electron", "preload.ts")],
    outfile: path.join(distElectron, "preload.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    external: ["electron"],
    sourcemap: false,
  }),
  esbuild.build({
    entryPoints: [path.join(rootDir, "src", "cli.ts")],
    outfile: path.join(distElectron, "cli.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    external: ["electron", "ws", "node-pty"],
    banner: { js: "#!/usr/bin/env node" },
    sourcemap: false,
  }),
  esbuild.build({
    entryPoints: [path.join(rootDir, "src", "serena-safe.ts")],
    outfile: path.join(distElectron, "serena-safe.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    banner: { js: "#!/usr/bin/env node" },
    sourcemap: false,
  }),
  esbuild.build({
    entryPoints: [path.join(rootDir, "src", "ptyViewerClient.ts")],
    outfile: path.join(publicBundle, "pty-client.js"),
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2022",
    sourcemap: false,
  }),
  esbuild.build({
    entryPoints: [path.join(rootDir, "src", "auditorUi.ts")],
    outfile: path.join(publicBundle, "auditor-ui.js"),
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2022",
    sourcemap: false,
  }),
  esbuild.build({
    entryPoints: [path.join(rootDir, "src", "workspaceUi.ts")],
    outfile: path.join(publicBundle, "workspace-ui.js"),
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2022",
    sourcemap: false,
  }),
]);

fs.chmodSync(path.join(distElectron, "cli.mjs"), 0o755);
fs.chmodSync(path.join(distElectron, "serena-safe.mjs"), 0o755);

const xtermCssPath = path.join(rootDir, "node_modules", "@xterm", "xterm", "css", "xterm.css");
if (fs.existsSync(xtermCssPath)) {
  fs.copyFileSync(xtermCssPath, path.join(publicBundle, "xterm.css"));
}

console.log("[build] Built dist-electron/* and public/bundle/*");
