import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getPaths } from "../shared/paths.ts";

export interface ExternalSecretCipher {
  isAvailable: () => boolean;
  encrypt: (plainText: string) => Buffer;
  decrypt: (encrypted: Buffer) => string;
}

let externalCipher: ExternalSecretCipher | null = null;

/**
 * Registers Electron `safeStorage` when running inside the Desktop main process.
 * Falls back cleanly to a `0o600` local AES-256-GCM key file when running headless (`pidevd` / CLI / tests).
 */
export function configureSecretCipher(cipher: ExternalSecretCipher | null): void {
  externalCipher = cipher;
}

function getSecretBaseDir(): string {
  if (process.env.PIDEV_TEST_CONFIG_DIR) {
    const dir = path.join(process.env.PIDEV_TEST_CONFIG_DIR, "secrets");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  const dir = path.join(getPaths().openHarnessCfg, "secrets");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function getOrCreateLocalMasterKey(): Buffer {
  const keyPath = path.join(getSecretBaseDir(), "master.key");
  if (fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath, "utf8").trim();
    const buf = Buffer.from(raw, "hex");
    if (buf.length === 32) return buf;
  }
  const fresh = crypto.randomBytes(32);
  const tmp = `${keyPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, fresh.toString("hex") + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // ignore on Windows
  }
  fs.renameSync(tmp, keyPath);
  return fresh;
}

export function encryptSecretString(plainText: string): string {
  if (!plainText) return "";
  if (externalCipher) {
    try {
      if (externalCipher.isAvailable()) {
        const enc = externalCipher.encrypt(plainText);
        return `safe:${enc.toString("base64")}`;
      }
    } catch {
      // fall back to local AES-256-GCM
    }
  }
  const key = getOrCreateLocalMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `aes256:${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
}

export function decryptSecretString(encoded: string): string {
  if (!encoded) return "";
  if (encoded.startsWith("safe:")) {
    if (!externalCipher || !externalCipher.isAvailable()) {
      return "";
    }
    try {
      const buf = Buffer.from(encoded.slice("safe:".length), "base64");
      return externalCipher.decrypt(buf);
    } catch {
      return "";
    }
  }
  if (encoded.startsWith("aes256:")) {
    try {
      const parts = encoded.split(":");
      if (parts.length !== 4) return "";
      const iv = Buffer.from(parts[1], "base64");
      const tag = Buffer.from(parts[2], "base64");
      const ct = Buffer.from(parts[3], "base64");
      const key = getOrCreateLocalMasterKey();
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
    } catch {
      return "";
    }
  }
  return "";
}

export function generatePairingToken(): string {
  return `pidev_${crypto.randomBytes(24).toString("base64url")}`;
}

export function verifyBearerTokenConstantTime(expected: string, candidate: string): boolean {
  if (!expected || !candidate) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
