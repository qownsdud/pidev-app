import { spawn, spawnSync } from "node:child_process";
import { enrichProcessPath, findExecutable } from "../shared/paths.ts";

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
  provider: "antigravity-eco" | "antigravity-agent";
  id: string;
  name: string;
  gear: "eco" | "agent";
  family: string;
}

export const DEFAULT_UI_MODELS: UIModelOption[] = [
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

export class AgyQuotaService {
  private cachedQuota: AgyQuotaSnapshot | null = null;
  private inflightQuota: Promise<AgyQuotaSnapshot> | null = null;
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
    let family = uiModelId.replace(/^(?:eco|agent):/, "") || "gemini-4-hydrogen";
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

    this.inflightQuota = this.fetchQuotaInternal().finally(() => {
      this.inflightQuota = null;
    });
    return this.inflightQuota;
  }

  private async fetchQuotaInternal(): Promise<AgyQuotaSnapshot> {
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
      const snap: AgyQuotaSnapshot = {
        agyInstalled: true,
        agyBinPath: agyBin,
        loggedIn: Boolean(accountEmail),
        accountEmail,
        planName: accountEmail ? "Google AI Pro" : "로그인 필요",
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

      // Derive human-readable plan label from official usage metadata
      const metaBlob = [
        dataObj?.tier || "",
        dataObj?.plan || "",
        dataObj?.description || "",
        ...groups.map((g) => `${g.name || ""} ${g.description || ""}`),
      ].join(" ");
      let planName = "Google AI Pro";
      if (/\bultra\b/i.test(metaBlob)) {
        planName = "Google AI Ultra";
      } else if (/\benterprise\b|\bworkspace\b/i.test(metaBlob)) {
        planName = "Google AI Enterprise";
      } else if (process.env.GEMINI_API_KEY && !accountEmail) {
        planName = "Gemini API";
      } else if (!/Neon|Carbon|Claude|Opus|Sonnet/i.test(metaBlob)) {
        planName = "Google AI Free";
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

  /**
   * Triggers official `agy acp --login` interactive Google sign-in without third-party OAuth client IDs.
   */
  triggerOfficialLogin(onComplete?: () => void): { ok: boolean; error?: string } {
    const agyBin = this.getAgyExecutable();
    if (!agyBin) {
      return { ok: false, error: "agy CLI가 설치되어 있지 않습니다." };
    }
    const child = spawn(agyBin, ["acp", "--login"], {
      stdio: "ignore",
      env: process.env,
      windowsHide: false,
    });
    child.on("close", () => {
      this.cachedQuota = null;
      onComplete?.();
    });
    child.on("error", () => {
      onComplete?.();
    });
    return { ok: true };
  }

  triggerOfficialLogout(): { ok: boolean; output: string } {
    const agyBin = this.getAgyExecutable();
    if (!agyBin) return { ok: false, output: "agy not installed" };
    const res = spawnSync(agyBin, ["logout"], {
      encoding: "utf8",
      timeout: 8000,
      windowsHide: true,
    });
    this.cachedQuota = null;
    return {
      ok: res.status === 0,
      output: ((res.stdout || "") + "\n" + (res.stderr || "")).trim(),
    };
  }
}
