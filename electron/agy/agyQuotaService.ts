import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { enrichProcessPath, findExecutable, getPaths } from "../shared/paths.ts";

export interface AgyQuotaBucket {
  id: string;
  name: string;
  window: "5h" | "weekly" | string;
  remainingPercent: number;
  resetTime?: string;
}

export interface AgyQuotaSnapshot {
  agyInstalled: boolean;
  agyBinPath: string | null;
  loggedIn: boolean;
  accountEmail: string | null;
  planName: string;
  gemini5hPercent: number | null;
  geminiWeeklyPercent: number | null;
  gemini5hResetTime: string | null;
  geminiWeeklyResetTime: string | null;
  claude5hPercent: number | null;
  claudeWeeklyPercent: number | null;
  buckets: AgyQuotaBucket[];
  summaryLabel: string;
  error?: string;
  fetchedAt: number;
}

export interface UIModelOption {
  provider: "antigravity-auto" | "antigravity-eco" | "antigravity-agent";
  id: string;
  name: string;
  gear: "auto" | "eco" | "agent";
  family: string;
}

export const DEFAULT_UI_MODELS: UIModelOption[] = [
  {
    provider: "antigravity-auto",
    id: "auto:auto",
    name: "Auto",
    gear: "auto",
    family: "auto",
  },
  {
    provider: "antigravity-auto",
    id: "auto:gemini-4-hydrogen",
    name: "Hydrogen",
    gear: "auto",
    family: "gemini-4-hydrogen",
  },
  {
    provider: "antigravity-auto",
    id: "auto:gemini-4-neon",
    name: "Neon",
    gear: "auto",
    family: "gemini-4-neon",
  },
  {
    provider: "antigravity-auto",
    id: "auto:gemini-4-carbon",
    name: "Carbon",
    gear: "auto",
    family: "gemini-4-carbon",
  },
  {
    provider: "antigravity-eco",
    id: "eco:auto",
    name: "Auto",
    gear: "eco",
    family: "auto",
  },
  {
    provider: "antigravity-eco",
    id: "eco:gemini-4-hydrogen",
    name: "Hydrogen",
    gear: "eco",
    family: "gemini-4-hydrogen",
  },
  {
    provider: "antigravity-eco",
    id: "eco:gemini-4-neon",
    name: "Neon",
    gear: "eco",
    family: "gemini-4-neon",
  },
  {
    provider: "antigravity-eco",
    id: "eco:gemini-4-carbon",
    name: "Carbon",
    gear: "eco",
    family: "gemini-4-carbon",
  },
  {
    provider: "antigravity-agent",
    id: "agent:auto",
    name: "Auto",
    gear: "agent",
    family: "auto",
  },
  {
    provider: "antigravity-agent",
    id: "agent:gemini-4-hydrogen",
    name: "Hydrogen",
    gear: "agent",
    family: "gemini-4-hydrogen",
  },
  {
    provider: "antigravity-agent",
    id: "agent:gemini-4-neon",
    name: "Neon",
    gear: "agent",
    family: "gemini-4-neon",
  },
  {
    provider: "antigravity-agent",
    id: "agent:gemini-4-carbon",
    name: "Carbon",
    gear: "agent",
    family: "gemini-4-carbon",
  },
];

function execAgyJson(agyBin: string, args: string[], timeoutMs = 12_000): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve) => {
    const child = spawn(agyBin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
      windowsHide: true,
      shell: process.platform === "win32" && /\.(?:cmd|bat)$/i.test(agyBin),
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

interface CachedPlanTier {
  email: string;
  planTier: string;
  updatedAt: number;
}

const PLAN_TIER_CACHE_TTL_MS = 30 * 60 * 1000;

function getPlanTierCachePath(): string {
  const dir = path.dirname(getPaths().workspaceStoreFile);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "agy-plan-tier.json");
}

function readCachedPlanTier(email: string | null): CachedPlanTier | null {
  if (!email) return null;
  try {
    const p = getPlanTierCachePath();
    if (!fs.existsSync(p)) return null;
    const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<CachedPlanTier>;
    if (
      typeof raw.email === "string" &&
      raw.email.toLowerCase() === email.toLowerCase() &&
      typeof raw.planTier === "string" &&
      raw.planTier.trim().length > 0 &&
      typeof raw.updatedAt === "number"
    ) {
      return {
        email: raw.email,
        planTier: raw.planTier.trim(),
        updatedAt: raw.updatedAt,
      };
    }
  } catch {
    // ignore corrupt cache
  }
  return null;
}

function writeCachedPlanTier(email: string, planTier: string): void {
  try {
    const p = getPlanTierCachePath();
    fs.writeFileSync(
      p,
      JSON.stringify({ email, planTier, updatedAt: Date.now() }, null, 2) + "\n",
      "utf8"
    );
  } catch {
    // ignore write failures
  }
}

function clearCachedPlanTier(): void {
  try {
    const p = getPlanTierCachePath();
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch {
    // ignore
  }
}

/**
 * Probes the authenticated account's exact `plan_tier` (e.g. "Google AI Ultra", "Google AI Pro")
 * via the documented Antigravity CLI `statusLine` JSON payload at 0 LLM tokens.
 */
function probeOfficialPlanTierViaStatusLine(
  agyBin: string,
  timeoutMs = 7_500
): Promise<{ planTier: string | null; email: string | null }> {
  if (process.platform === "win32") {
    return Promise.resolve({ planTier: null, email: null });
  }
  const pyBin = findExecutable("python3");
  if (!pyBin) {
    return Promise.resolve({ planTier: null, email: null });
  }

  const outFile = path.join(
    os.tmpdir(),
    `pidev-agy-tier-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.json`
  );
  const pyScript = [
    "import json, os, pty, select, subprocess, time",
    "agy_bin = os.environ['PIDEV_AGY_BIN']",
    "out_file = os.environ['PIDEV_SL_OUT']",
    "timeout_s = float(os.environ.get('PIDEV_SL_TIMEOUT', '7.5'))",
    "settings = json.dumps({'statusLine': {'type': 'command', 'command': 'cat > ' + out_file}})",
    "master, slave = pty.openpty()",
    "proc = subprocess.Popen([agy_bin, '--settings', settings], stdin=slave, stdout=slave, stderr=slave, close_fds=True)",
    "os.close(slave)",
    "t0 = time.time()",
    "found = None",
    "try:",
    "    while time.time() - t0 < timeout_s:",
    "        r, _, _ = select.select([master], [], [], 0.12)",
    "        if r:",
    "            try:",
    "                os.read(master, 4096)",
    "            except OSError:",
    "                break",
    "        if os.path.exists(out_file) and os.path.getsize(out_file) > 10:",
    "            try:",
    "                raw = open(out_file, 'r', encoding='utf-8').read()",
    "                obj = json.loads(raw)",
    "                if obj.get('plan_tier'):",
    "                    found = {'planTier': obj.get('plan_tier'), 'email': obj.get('email')}",
    "                    break",
    "            except Exception:",
    "                pass",
    "finally:",
    "    try: proc.terminate()",
    "    except Exception: pass",
    "    try: proc.wait(timeout=1.5)",
    "    except Exception:",
    "        try: proc.kill()",
    "        except Exception: pass",
    "    try: os.close(master)",
    "    except Exception: pass",
    "    try:",
    "        if os.path.exists(out_file): os.remove(out_file)",
    "    except Exception: pass",
    "print(json.dumps(found or {}))",
  ].join("\n");

  return new Promise((resolve) => {
    const child = spawn(pyBin, ["-c", pyScript], {
      stdio: ["ignore", "pipe", "ignore"],
      env: {
        ...process.env,
        PIDEV_AGY_BIN: agyBin,
        PIDEV_SL_OUT: outFile,
        PIDEV_SL_TIMEOUT: String(timeoutMs / 1000),
      },
      windowsHide: true,
    });
    let stdout = "";
    const guard = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      try {
        if (fs.existsSync(outFile)) fs.unlinkSync(outFile);
      } catch {
        // ignore
      }
      resolve({ planTier: null, email: null });
    }, timeoutMs + 2500);

    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.on("error", () => {
      clearTimeout(guard);
      resolve({ planTier: null, email: null });
    });
    child.on("close", () => {
      clearTimeout(guard);
      try {
        if (fs.existsSync(outFile)) fs.unlinkSync(outFile);
      } catch {
        // ignore
      }
      const line = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith("{") && l.endsWith("}"))
        .pop();
      if (!line) {
        resolve({ planTier: null, email: null });
        return;
      }
      try {
        const parsed = JSON.parse(line) as { planTier?: string; email?: string };
        resolve({
          planTier: typeof parsed.planTier === "string" && parsed.planTier.trim() ? parsed.planTier.trim() : null,
          email: typeof parsed.email === "string" && parsed.email.trim() ? parsed.email.trim() : null,
        });
      } catch {
        resolve({ planTier: null, email: null });
      }
    });
  });
}

export class AgyQuotaService {
  private cachedQuota: AgyQuotaSnapshot | null = null;
  private inflightQuota: Promise<AgyQuotaSnapshot> | null = null;
  private inflightPlanTier: Promise<{ planTier: string | null; email: string | null }> | null = null;
  private cachedPlanTier: CachedPlanTier | null = null;
  private activeLoginProc: ChildProcess | null = null;
  private activeLoginTimer: NodeJS.Timeout | null = null;
  private activeLoginOutput = "";
  private activeLoginExitPromise: Promise<{ code: number | null; output: string }> | null = null;
  private installedSlugs = new Set<string>();
  private slugsFetched = false;
  private disabledForMock = false;

  constructor(opts: { mockMode?: boolean } = {}) {
    this.disabledForMock = Boolean(opts.mockMode);
  }

  getAgyExecutable(): string | null {
    enrichProcessPath();
    return findExecutable("agy");
  }

  async ensureAvailableSlugs(): Promise<Set<string>> {
    if (this.slugsFetched || this.disabledForMock) return this.installedSlugs;
    this.slugsFetched = true;
    const agyBin = this.getAgyExecutable();
    if (!agyBin) return this.installedSlugs;

    const res = await execAgyJson(agyBin, ["models"], 8000);
    if (res.code === 0 && res.stdout) {
      for (const rawLine of res.stdout.split(/\r?\n/)) {
        // Strip spinner carriage returns if present
        const cleaned = rawLine.split("\r").pop()?.trim() || "";
        const m = cleaned.match(/^([a-z0-9][a-z0-9._-]+)\s{2,}(.+)$/i);
        if (m) {
          this.installedSlugs.add(m[1]);
        }
      }
    }
    return this.installedSlugs;
  }

  resolveConcreteModelSlug(
    uiModelId: string,
    thinkingLevel: "auto" | "off" | "low" | "medium" | "high"
  ): {
    gear: "eco" | "agent";
    slug: string;
    effort: "low" | "medium" | "high";
  } {
    const isAgent = uiModelId.startsWith("agent:");
    const gear: "eco" | "agent" = isAgent ? "agent" : "eco";
    let family = uiModelId.replace(/^(?:auto|eco|agent):/, "") || "gemini-4-hydrogen";
    if (!/^(?:auto|gemini-)/i.test(family)) {
      family = "auto";
    }
    if (family === "auto") {
      family = isAgent ? "gemini-pro-orchestrator-neon" : "gemini-4-hydrogen";
    }

    const effort: "low" | "medium" | "high" =
      thinkingLevel === "high"
        ? "high"
        : thinkingLevel === "medium" || thinkingLevel === "auto"
          ? "medium"
          : "low";

    // Official Orchestrator slugs do not take `-low/-medium/-high` suffixes
    if (family.startsWith("gemini-pro-orchestrator")) {
      if (this.installedSlugs.size > 0 && !this.installedSlugs.has(family)) {
        if (this.installedSlugs.has("gemini-pro-orchestrator")) {
          return { gear, slug: "gemini-pro-orchestrator", effort };
        }
        return { gear, slug: `gemini-4-neon-${effort}`, effort };
      }
      return { gear, slug: family, effort };
    }

    const candidateOrder = [
      `${family}-${effort}`,
      `${family}-medium`,
      `${family}-low`,
      `${family}-high`,
      family,
    ];

    if (this.installedSlugs.size > 0) {
      for (const cand of candidateOrder) {
        if (this.installedSlugs.has(cand)) {
          return { gear, slug: cand, effort };
        }
      }
    }

    return { gear, slug: `${family}-${effort}`, effort };
  }

  async getQuotaSnapshot(forceRefresh = false): Promise<AgyQuotaSnapshot> {
    if (this.disabledForMock) {
      return {
        agyInstalled: true,
        agyBinPath: "/mock/agy",
        loggedIn: true,
        accountEmail: "dev@gmail.com",
        planName: "Google AI Pro",
        gemini5hPercent: 85,
        geminiWeeklyPercent: 78,
        gemini5hResetTime: null,
        geminiWeeklyResetTime: null,
        claude5hPercent: 100,
        claudeWeeklyPercent: 100,
        buckets: [],
        summaryLabel: "Google AI Pro · 5h 85% · 주간 78%",
        fetchedAt: Date.now(),
      };
    }

    if (
      !forceRefresh &&
      this.cachedQuota &&
      Date.now() - this.cachedQuota.fetchedAt < 45_000
    ) {
      return this.cachedQuota;
    }

    if (this.inflightQuota) {
      return this.inflightQuota;
    }

    this.inflightQuota = this.fetchQuotaInternal(forceRefresh).finally(() => {
      this.inflightQuota = null;
    });
    return this.inflightQuota;
  }

  private async getVerifiedPlanTier(
    agyBin: string,
    accountEmail: string | null,
    forceRefresh: boolean
  ): Promise<string | null> {
    if (!forceRefresh && accountEmail) {
      if (
        this.cachedPlanTier &&
        this.cachedPlanTier.email.toLowerCase() === accountEmail.toLowerCase() &&
        Date.now() - this.cachedPlanTier.updatedAt < PLAN_TIER_CACHE_TTL_MS
      ) {
        return this.cachedPlanTier.planTier;
      }
      const disk = readCachedPlanTier(accountEmail);
      if (disk && Date.now() - disk.updatedAt < PLAN_TIER_CACHE_TTL_MS) {
        this.cachedPlanTier = disk;
        return disk.planTier;
      }
    }

    if (!this.inflightPlanTier) {
      this.inflightPlanTier = probeOfficialPlanTierViaStatusLine(agyBin).finally(() => {
        this.inflightPlanTier = null;
      });
    }
    const probed = await this.inflightPlanTier;
    if (probed.planTier) {
      const emailKey = accountEmail || probed.email || "";
      if (emailKey) {
        this.cachedPlanTier = {
          email: emailKey,
          planTier: probed.planTier,
          updatedAt: Date.now(),
        };
        writeCachedPlanTier(emailKey, probed.planTier);
      }
      return probed.planTier;
    }

    // If live probe returned nothing (e.g. Windows without POSIX PTY), keep last known disk value if same email
    if (accountEmail) {
      const disk = readCachedPlanTier(accountEmail);
      if (disk) return disk.planTier;
    }
    return null;
  }

  private async fetchQuotaInternal(forceRefresh: boolean): Promise<AgyQuotaSnapshot> {
    const agyBin = this.getAgyExecutable();
    if (!agyBin) {
      const snap: AgyQuotaSnapshot = {
        agyInstalled: false,
        agyBinPath: null,
        loggedIn: false,
        accountEmail: null,
        planName: "미설치",
        gemini5hPercent: null,
        geminiWeeklyPercent: null,
        gemini5hResetTime: null,
        geminiWeeklyResetTime: null,
        claude5hPercent: null,
        claudeWeeklyPercent: null,
        buckets: [],
        summaryLabel: "agy 미설치",
        error: "agy CLI를 찾을 수 없습니다 (~/.gemini/bin/agy)",
        fetchedAt: Date.now(),
      };
      this.cachedQuota = snap;
      return snap;
    }

    // Trigger model slug cache warm-up asynchronously
    void this.ensureAvailableSlugs();

    // Run `agy login --status` (for exact Google account email) and `agy usage --json` in parallel (0 tokens!)
    const [loginRes, res] = await Promise.all([
      execAgyJson(agyBin, ["login", "--status"], 5_000),
      execAgyJson(agyBin, ["usage", "--json"], 10_000),
    ]);

    const loginText = ((loginRes.stdout || "") + "\n" + (loginRes.stderr || "")).trim();
    const emailMatch = loginText.match(/Signed in as\s+([^\s()]+@[^\s()]+)/i);
    const accountEmail = emailMatch ? emailMatch[1] : null;

    const trimmedLine = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith("{") && l.endsWith("}"));

    if (res.code !== 0 || !trimmedLine) {
      const errText = (res.stderr || res.stdout || "").trim();
      const cachedTier = readCachedPlanTier(accountEmail)?.planTier || null;
      const snap: AgyQuotaSnapshot = {
        agyInstalled: true,
        agyBinPath: agyBin,
        loggedIn: Boolean(accountEmail),
        accountEmail,
        planName: accountEmail ? cachedTier || "Google AI" : "로그인 필요",
        gemini5hPercent: null,
        geminiWeeklyPercent: null,
        gemini5hResetTime: null,
        geminiWeeklyResetTime: null,
        claude5hPercent: null,
        claudeWeeklyPercent: null,
        buckets: [],
        summaryLabel: accountEmail ? "쿼터 조회 대기 중" : "Google 로그인 필요",
        error: errText || "Antigravity 로그인이 필요합니다",
        fetchedAt: Date.now(),
      };
      this.cachedQuota = snap;
      return snap;
    }

    try {
      const parsed = JSON.parse(trimmedLine) as {
        status?: string;
        error?: string;
        command?: {
          data?: {
            description?: string;
            tier?: string;
            plan?: string;
            groups?: Array<{
              name?: string;
              description?: string;
              buckets?: Array<{
                id?: string;
                name?: string;
                window?: string;
                remaining_fraction?: number;
                reset_time?: string;
              }>;
            }>;
          };
        };
      };

      if (parsed.status !== "SUCCESS") {
        const snap: AgyQuotaSnapshot = {
          agyInstalled: true,
          agyBinPath: agyBin,
          loggedIn: false,
          accountEmail,
          planName: "로그인 필요",
          gemini5hPercent: null,
          geminiWeeklyPercent: null,
          gemini5hResetTime: null,
          geminiWeeklyResetTime: null,
          claude5hPercent: null,
          claudeWeeklyPercent: null,
          buckets: [],
          summaryLabel: "Google 로그인 필요",
          error: parsed.error || "인증 필요",
          fetchedAt: Date.now(),
        };
        this.cachedQuota = snap;
        return snap;
      }

      const dataObj = parsed.command?.data;
      const groups = dataObj?.groups || [];
      const buckets: AgyQuotaBucket[] = [];
      for (const grp of groups) {
        for (const b of grp.buckets || []) {
          const pct =
            typeof b.remaining_fraction === "number"
              ? Math.round(b.remaining_fraction * 100)
              : 100;
          buckets.push({
            id: b.id || b.name || "quota",
            name: b.name || b.id || "Quota",
            window: b.window || "",
            remainingPercent: pct,
            resetTime: b.reset_time || undefined,
          });
        }
      }

      const g5h = buckets.find((b) => b.id === "gemini-5h");
      const gWk = buckets.find((b) => b.id === "gemini-weekly");
      const c5h = buckets.find((b) => b.id === "3p-5h");
      const cWk = buckets.find((b) => b.id === "3p-weekly");

      // Derive exact subscription plan label from official `statusLine` `plan_tier` first (0 LLM tokens),
      // falling back to usage metadata without ever falsely guessing Pro when Ultra/other.
      const verifiedTier = await this.getVerifiedPlanTier(agyBin, accountEmail, forceRefresh);
      const explicitUsageTier = (dataObj?.tier || dataObj?.plan || "").trim();
      const metaBlob = [
        verifiedTier || "",
        explicitUsageTier,
        dataObj?.description || "",
        ...groups.map((g) => `${g.name || ""} ${g.description || ""}`),
      ].join(" ");
      let planName = verifiedTier || explicitUsageTier || "";
      if (!planName) {
        if (/\bultra\b/i.test(metaBlob)) {
          planName = "Google AI Ultra";
        } else if (/\benterprise\b|\bworkspace\b/i.test(metaBlob)) {
          planName = "Gemini Enterprise";
        } else if (process.env.GEMINI_API_KEY && !accountEmail) {
          planName = "Gemini API";
        } else if (!/Neon|Carbon|Claude|Opus|Sonnet/i.test(metaBlob)) {
          planName = "Google AI Free";
        } else {
          planName = "Google AI";
        }
      }

      const parts = [planName];
      if (g5h) parts.push(`5h ${g5h.remainingPercent}%`);
      if (gWk) parts.push(`주간 ${gWk.remainingPercent}%`);

      const snap: AgyQuotaSnapshot = {
        agyInstalled: true,
        agyBinPath: agyBin,
        loggedIn: true,
        accountEmail,
        planName,
        gemini5hPercent: g5h ? g5h.remainingPercent : null,
        geminiWeeklyPercent: gWk ? gWk.remainingPercent : null,
        gemini5hResetTime: g5h?.resetTime || null,
        geminiWeeklyResetTime: gWk?.resetTime || null,
        claude5hPercent: c5h ? c5h.remainingPercent : null,
        claudeWeeklyPercent: cWk ? cWk.remainingPercent : null,
        buckets,
        summaryLabel: parts.join(" · "),
        fetchedAt: Date.now(),
      };
      this.cachedQuota = snap;
      return snap;
    } catch (err) {
      const snap: AgyQuotaSnapshot = {
        agyInstalled: true,
        agyBinPath: agyBin,
        loggedIn: false,
        accountEmail,
        planName: "조회 실패",
        gemini5hPercent: null,
        geminiWeeklyPercent: null,
        gemini5hResetTime: null,
        geminiWeeklyResetTime: null,
        claude5hPercent: null,
        claudeWeeklyPercent: null,
        buckets: [],
        summaryLabel: "쿼터 조회 실패",
        error: err instanceof Error ? err.message : String(err),
        fetchedAt: Date.now(),
      };
      this.cachedQuota = snap;
      return snap;
    }
  }

  cancelOfficialLoginSession(): void {
    if (this.activeLoginTimer) {
      clearTimeout(this.activeLoginTimer);
      this.activeLoginTimer = null;
    }
    if (this.activeLoginProc) {
      const oldProc = this.activeLoginProc;
      this.activeLoginProc = null;
      try {
        oldProc.kill("SIGTERM");
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          if (oldProc.exitCode === null && !oldProc.killed) {
            oldProc.kill("SIGKILL");
          }
        } catch {
          // ignore
        }
      }, 400).unref();
    }
    this.activeLoginExitPromise = null;
    this.activeLoginOutput = "";
  }

  /**
   * Starts an official `agy login --no-browser` session, captures the Google OAuth URL,
   * optionally opens it in the user's default browser, and keeps `stdin` open so the user
   * can paste the authorization code (or callback URL) directly in pidev's login modal.
   */
  async startOfficialLoginSession(
    onComplete?: () => void,
    opts: { openBrowser?: boolean } = {}
  ): Promise<{
    ok: boolean;
    authUrl?: string;
    waitingForCode?: boolean;
    error?: string;
  }> {
    if (this.disabledForMock) {
      return {
        ok: true,
        authUrl: "https://accounts.google.com/o/oauth2/auth?mock=1",
        waitingForCode: true,
      };
    }
    const agyBin = this.getAgyExecutable();
    if (!agyBin) {
      return { ok: false, error: "agy CLI가 설치되어 있지 않습니다." };
    }

    this.cancelOfficialLoginSession();

    const child = spawn(agyBin, ["login", "--no-browser"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
      windowsHide: true,
      shell: process.platform === "win32" && /\.(?:cmd|bat)$/i.test(agyBin),
    });

    this.activeLoginProc = child;
    this.activeLoginOutput = "";

    this.activeLoginExitPromise = new Promise((resolve) => {
      child.on("close", (code) => {
        if (this.activeLoginProc === child) {
          this.activeLoginProc = null;
        }
        if (this.activeLoginTimer) {
          clearTimeout(this.activeLoginTimer);
          this.activeLoginTimer = null;
        }
        if (code === 0) {
          this.cachedQuota = null;
          this.cachedPlanTier = null;
          clearCachedPlanTier();
          onComplete?.();
        }
        resolve({ code, output: this.activeLoginOutput.trim() });
      });
      child.on("error", (err) => {
        this.activeLoginOutput += `\n${err.message}`;
        if (this.activeLoginProc === child) {
          this.activeLoginProc = null;
        }
        resolve({ code: 1, output: this.activeLoginOutput.trim() });
      });
    });

    // Auto-expire abandoned login process after 5 minutes
    this.activeLoginTimer = setTimeout(() => {
      if (this.activeLoginProc === child) {
        this.cancelOfficialLoginSession();
      }
    }, 5 * 60 * 1000);

    const urlResult = await new Promise<{ authUrl?: string; error?: string }>((resolve) => {
      let settled = false;
      const finish = (val: { authUrl?: string; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(waitTimer);
        resolve(val);
      };

      const checkChunk = (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        this.activeLoginOutput += text;
        const m = this.activeLoginOutput.match(/https:\/\/accounts\.google\.com\/[^\s]+/i);
        if (m) {
          finish({ authUrl: m[0] });
        }
      };

      child.stdout?.on("data", checkChunk);
      child.stderr?.on("data", checkChunk);
      child.on("close", (code) => {
        finish({
          error:
            this.activeLoginOutput.trim() ||
            `agy login 프로세스가 종료되었습니다 (code ${code ?? -1})`,
        });
      });
      child.on("error", (err) => {
        finish({ error: err.message });
      });

      const waitTimer = setTimeout(() => {
        finish({
          error:
            this.activeLoginOutput.trim() ||
            "Google 로그인 URL을 받는 데 시간이 초과되었습니다.",
        });
      }, 8_000);
    });

    if (!urlResult.authUrl) {
      this.cancelOfficialLoginSession();
      return { ok: false, error: urlResult.error || "로그인 URL 추출 실패" };
    }

    // Open the official Google OAuth URL in the user's system browser when requested
    if (opts.openBrowser !== false) {
      try {
        if (process.platform === "win32") {
          spawn("cmd", ["/c", "start", "", urlResult.authUrl], {
            detached: true,
            stdio: "ignore",
            windowsHide: true,
          }).unref();
        } else if (process.platform === "darwin") {
          spawn("open", [urlResult.authUrl], { detached: true, stdio: "ignore" }).unref();
        } else {
          spawn("xdg-open", [urlResult.authUrl], { detached: true, stdio: "ignore" }).unref();
        }
      } catch {
        // User can still open or copy the URL from the login modal
      }
    }

    return {
      ok: true,
      authUrl: urlResult.authUrl,
      waitingForCode: true,
    };
  }

  async submitOfficialLoginCode(
    rawCode: string
  ): Promise<{ ok: boolean; output: string; error?: string }> {
    const code = (rawCode || "").trim();
    if (!code) {
      return { ok: false, output: "", error: "인증번호를 입력해 주세요." };
    }
    if (this.disabledForMock) {
      return { ok: true, output: "Signed in (mock)" };
    }
    const child = this.activeLoginProc;
    const exitPromise = this.activeLoginExitPromise;
    if (!child || !child.stdin || !exitPromise) {
      return {
        ok: false,
        output: "",
        error: "진행 중인 로그인 세션이 없습니다. 다시 로그인을 시작해 주세요.",
      };
    }

    try {
      child.stdin.write(code + "\n");
      child.stdin.end();
    } catch (err) {
      return {
        ok: false,
        output: this.activeLoginOutput.trim(),
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const result = await Promise.race([
      exitPromise,
      new Promise<{ code: number | null; output: string }>((resolve) =>
        setTimeout(
          () => resolve({ code: 1, output: "인증 응답 시간이 초과되었습니다." }),
          15_000
        )
      ),
    ]);

    if (result.code === 0) {
      this.cachedQuota = null;
      this.cachedPlanTier = null;
      clearCachedPlanTier();
      return { ok: true, output: result.output || "로그인 완료" };
    }

    return {
      ok: false,
      output: result.output,
      error:
        result.output
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .pop() || "인증번호가 올바르지 않거나 만료되었습니다.",
    };
  }

  triggerOfficialLogout(): { ok: boolean; output: string } {
    this.cancelOfficialLoginSession();
    const agyBin = this.getAgyExecutable();
    if (!agyBin) return { ok: false, output: "agy not installed" };
    const res = spawnSync(agyBin, ["logout"], {
      encoding: "utf8",
      timeout: 8000,
      windowsHide: true,
    });
    this.cachedQuota = null;
    this.cachedPlanTier = null;
    clearCachedPlanTier();
    return {
      ok: res.status === 0,
      output: ((res.stdout || "") + "\n" + (res.stderr || "")).trim(),
    };
  }
}
