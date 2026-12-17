import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { findExecutable } from "../shared/paths.ts";
import {
  type NormalizedFilePatch,
  serializePatchForMpatch,
  toLf,
} from "./patchNormalizer.ts";

const execFileAsync = promisify(execFile);

export function findMpatchBinary(): string | null {
  return findExecutable("mpatch");
}

export async function runMpatchOnFile(
  patch: NormalizedFilePatch
): Promise<{ ok: boolean; contentLf?: string; error?: string }> {
  if (patch.operation !== "modify") {
    return { ok: false, error: "mpatch only used for modify operations" };
  }
  if (patch.format === "full-file") {
    return { ok: false, error: "full-file handled directly" };
  }
  // If unified-diff contains explicit wildcard `...` ellipsis lines, hand directly to builtinFuzzyPatcher
  if (
    patch.format === "unified-diff" &&
    patch.hunks.some((h) => h.lines.some((l) => l.kind === "ellipsis"))
  ) {
    return { ok: false, error: "unified-diff contains wildcard ellipsis; routing to builtinFuzzyPatcher" };
  }

  const mpatchBin = findMpatchBinary();
  if (!mpatchBin) {
    return { ok: false, error: "mpatch binary not installed" };
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-mpatch-"));
  try {
    const stagedTarget = path.join(tmpRoot, "stage", patch.relPath);
    fs.mkdirSync(path.dirname(stagedTarget), { recursive: true });
    fs.writeFileSync(stagedTarget, patch.originalContentLf, "utf8");

    const patchFilePath = path.join(tmpRoot, "input.patch");
    const serialized = serializePatchForMpatch(patch);
    fs.writeFileSync(patchFilePath, serialized, "utf8");

    await execFileAsync(mpatchBin, ["--atomic", patchFilePath, path.join(tmpRoot, "stage")], {
      timeout: 15_000,
      windowsHide: true,
    });

    if (!fs.existsSync(stagedTarget)) {
      return { ok: false, error: "staged target missing after mpatch" };
    }

    const updatedLf = toLf(fs.readFileSync(stagedTarget, "utf8"));
    return { ok: true, contentLf: updatedLf };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}
