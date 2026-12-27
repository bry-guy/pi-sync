import { type ChildProcess, spawn } from "node:child_process";
import type { RemoteReply } from "./host.js";

// Pi may have been started without Homebrew on PATH, and the app carries its CLI even when no link was made.
const BINS = ["codexbar", "/opt/homebrew/bin/codexbar", "/usr/local/bin/codexbar", "/Applications/CodexBar.app/Contents/Helpers/CodexBarCLI"];
// Quota only (reading costs scans every local session log), with emails masked by CodexBar itself.
const ARGS = ["dashboard", "--no-cost", "--identity", "redacted", "--timeout", "45"];
const MAX_OUTPUT = 2_000_000;

export interface UsageWindow { label: string; usedPercent: number; resetAt?: string }
export interface UsageProvider { id: string; name: string; plan?: string; account?: string; windows: UsageWindow[]; credits?: { remaining: number; unit: string }; error?: string; updatedAt?: string }

export interface MachineUsageOptions {
  bins?: string[];
  /** How long a request waits for a check under way. Must stay below the relay's 15 s RPC timeout. */
  waitMs?: number;
  /** A check that takes longer is stopped. */
  checkMs?: number;
  /** A result is served again for this long. */
  freshMs?: number;
}

type Outcome = { providers: UsageProvider[] } | { missing: true } | { error: string };

const text = (value: unknown, max = 200) => typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const list = (value: unknown): any[] => Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : [];

/** Only the quota fields of a dashboard-v1 snapshot; whatever else CodexBar adds stays on the machine. */
export function usageProviders(snapshot: any): UsageProvider[] {
  return list(snapshot?.providers).filter((p) => p.enabled !== false && text(p.id)).map((p) => {
    const windows = list(p.windows).filter((w) => w.idle !== true).flatMap((w): UsageWindow[] => {
      const used = number(w.usedPercent) ?? (number(w.remainingPercent) === undefined ? undefined : 100 - w.remainingPercent);
      if (used === undefined) return [];
      const resetAt = text(w.resetAt);
      return [{ label: text(w.label) ?? text(w.kind) ?? "Usage", usedPercent: Math.min(100, Math.max(0, used)), ...(resetAt ? { resetAt } : {}) }];
    });
    const remaining = number(p.credits?.remaining);
    const plan = text(p.identity?.plan), account = text(p.identity?.accountEmail), updatedAt = text(p.updatedAt);
    const error = text(typeof p.error === "object" ? p.error?.message : p.error);
    return {
      id: text(p.id)!, name: text(p.name) ?? text(p.id)!, windows,
      ...(plan ? { plan } : {}), ...(account ? { account } : {}), ...(updatedAt ? { updatedAt } : {}), ...(error ? { error } : {}),
      ...(remaining === undefined ? {} : { credits: { remaining, unit: text(p.credits.unit) ?? "credits" } }),
    };
  });
}

/**
 * This machine's subscription quotas, read by CodexBar. A check asks each provider and can outlast one request, so it
 * goes on in the background: a request that waited long enough answers "checking", and the next one joins the same check.
 */
export class MachineUsage {
  private last: { at: number; providers: UsageProvider[] } | undefined;
  private checking: Promise<Outcome> | undefined;
  private child: ChildProcess | undefined;
  private readonly bins: string[];
  private readonly waitMs: number;
  private readonly checkMs: number;
  private readonly freshMs: number;

  constructor(options: MachineUsageOptions = {}) {
    this.bins = options.bins ?? (process.env.CODEXBAR_BIN ? [process.env.CODEXBAR_BIN] : BINS);
    this.waitMs = options.waitMs ?? 10_000;
    this.checkMs = options.checkMs ?? 60_000;
    this.freshMs = options.freshMs ?? 2 * 60_000;
  }

  async report(refresh = false): Promise<RemoteReply> {
    if (!this.checking && !refresh && this.last && Date.now() - this.last.at < this.freshMs) return this.ready();
    this.checking ??= this.check().finally(() => { this.checking = undefined; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), this.waitMs); });
    const outcome = await Promise.race([this.checking, waited]);
    clearTimeout(timer);
    if (!outcome) return { status: 200, body: { installed: true, state: "checking" } };
    if ("missing" in outcome) return { status: 200, body: { installed: false } };
    if ("error" in outcome) return { status: 502, body: { error: "usage_failed", message: outcome.error } };
    return this.ready();
  }

  stop(): void { this.child?.kill("SIGTERM"); }

  private ready(): RemoteReply {
    return { status: 200, body: { installed: true, state: "ready", checkedAt: new Date(this.last!.at).toISOString(), providers: this.last!.providers } };
  }

  private async check(): Promise<Outcome> {
    for (const bin of this.bins) {
      const outcome = await this.run(bin);
      if ("missing" in outcome) continue;
      if ("providers" in outcome) this.last = { at: Date.now(), providers: outcome.providers };
      return outcome;
    }
    return { missing: true };
  }

  private run(bin: string): Promise<Outcome> {
    return new Promise((resolve) => {
      let output = "";
      const child = spawn(bin, ARGS, { stdio: ["ignore", "pipe", "ignore"] });
      this.child = child;
      const settle = (outcome: Outcome) => { clearTimeout(timer); this.child = undefined; resolve(outcome); };
      const timer = setTimeout(() => { child.kill("SIGKILL"); settle({ error: "CodexBar did not answer in time." }); }, this.checkMs);
      timer.unref?.();
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { if (output.length < MAX_OUTPUT) output += chunk; });
      child.on("error", (error: NodeJS.ErrnoException) => settle(error.code === "ENOENT" ? { missing: true } : { error: "Could not start CodexBar." }));
      child.on("close", () => {
        // CodexBar may add fields, but another schema version is a different document.
        try {
          const snapshot = JSON.parse(output);
          if (snapshot?.schemaVersion === 1) return settle({ providers: usageProviders(snapshot) });
        } catch { /* below */ }
        settle({ error: "This machine's CodexBar gave no quota report. Update CodexBar there." });
      });
    });
  }
}
