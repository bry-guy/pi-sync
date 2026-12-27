import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { AgyLogin } from "./agy-login.js";
import type { RemoteReply } from "./host.js";

// Pi may have been started without Homebrew on PATH, and the app carries its CLI even when no link was made.
const BINS = ["codexbar", join(homedir(), ".local/bin/codexbar"), "/opt/homebrew/bin/codexbar", "/usr/local/bin/codexbar", "/Applications/CodexBar.app/Contents/Helpers/CodexBarCLI"];
// Quota only: reading costs would scan every local session log.
const ARGS = ["dashboard", "--no-cost", "--identity", "full", "--timeout", "45"];
const MAX_OUTPUT = 2_000_000;

export interface UsageWindow { label: string; usedPercent: number; resetAt?: string }
/** `accountKey` is the same wherever the account is signed in, so controllers can tell that two machines report one quota. */
export interface UsageProvider { id: string; name: string; plan?: string; account?: string; accountKey?: string; windows: UsageWindow[]; credits?: { remaining: number; unit: string }; error?: string; updatedAt?: string }

export interface MachineUsageOptions {
  /** A current access token or API key for one of Pi's providers, refreshed by Pi when needed. */
  token: (provider: string) => Promise<string | undefined>;
  /** The Google account agy is signed in to; undefined when it is signed out or missing. */
  agyAccount?: () => Promise<string | undefined>;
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

const accountKey = (id: string, account: string) => createHash("sha256").update(`${id}:${account}`).digest("hex").slice(0, 16);
const masked = (email: string) => email.replace(/^(.)[^@]*@/, "$1***@");

function chatgptAccount(token: string): string | undefined {
  try { return text(JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString())["https://api.openai.com/auth"]?.chatgpt_account_id); } catch { return undefined; }
}

const agyAccount = async () => {
  const { body } = await new AgyLogin().status() as { body: { signedIn?: boolean; account?: string } };
  return body.signedIn ? body.account ?? "unknown" : undefined;
};

/** Only the quota fields of a dashboard-v1 snapshot; whatever else CodexBar adds stays on the machine. */
export function usageProviders(snapshot: any, accounts: Record<string, string | undefined> = {}): UsageProvider[] {
  return list(snapshot?.providers).filter((p) => p.enabled !== false && text(p.id)).map((p) => {
    const windows = list(p.windows).filter((w) => w.idle !== true).flatMap((w): UsageWindow[] => {
      const used = number(w.usedPercent) ?? (number(w.remainingPercent) === undefined ? undefined : 100 - w.remainingPercent);
      if (used === undefined) return [];
      const resetAt = text(w.resetAt);
      const label = text(w.label) ?? text(w.kind) ?? "Usage";
      // CodexBar calls the first window "Session" even on plans that only have a monthly one.
      const monthly = label === "Session" && resetAt && Date.parse(resetAt) - Date.now() > 8 * 86_400_000;
      return [{ label: monthly ? "Monthly" : label, usedPercent: Math.min(100, Math.max(0, used)), ...(resetAt ? { resetAt } : {}) }];
    });
    const remaining = number(p.credits?.remaining);
    const plan = text(p.identity?.plan), account = accounts[text(p.id)!] ?? text(p.identity?.accountEmail), updatedAt = text(p.updatedAt);
    const error = text(typeof p.error === "object" ? p.error?.message : p.error);
    return {
      id: text(p.id)!, name: text(p.name) ?? text(p.id)!, windows,
      ...(plan ? { plan } : {}), ...(account ? { accountKey: accountKey(text(p.id)!, account), ...(account.includes("@") ? { account: masked(account) } : {}) } : {}), ...(updatedAt ? { updatedAt } : {}), ...(error ? { error } : {}),
      ...(remaining === undefined ? {} : { credits: { remaining, unit: text(p.credits.unit) ?? "credits" } }),
    };
  });
}

/**
 * The quotas of the accounts Pi and agy are signed in to here, read by CodexBar. It gets Pi's own access tokens and never a
 * refresh token, so it cannot rotate a login, and it ignores the user's CodexBar settings. A check asks each provider and can outlast one request, so it
 * goes on in the background: a request that waited long enough answers "checking", and the next one joins the same check.
 */
export class MachineUsage {
  private last: { at: number; providers: UsageProvider[] } | undefined;
  private checking: Promise<Outcome> | undefined;
  private child: ChildProcess | undefined;
  private readonly token: MachineUsageOptions["token"];
  private readonly agyAccount: () => Promise<string | undefined>;
  private readonly bins: string[];
  private readonly waitMs: number;
  private readonly checkMs: number;
  private readonly freshMs: number;

  constructor(options: MachineUsageOptions) {
    this.token = options.token;
    this.agyAccount = options.agyAccount ?? agyAccount;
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
    const failed: UsageProvider[] = [];
    const login = (provider: string, id: string, name: string) => this.token(provider).catch(() => {
      failed.push({ id, name, windows: [], error: "Pi could not renew this sign-in. Sign in again.", updatedAt: new Date().toISOString() });
      return undefined;
    });
    const [claude, codex, openrouter, google] = await Promise.all([
      login("anthropic", "claude", "Claude"), login("openai-codex", "codex", "Codex"), login("openrouter", "openrouter", "OpenRouter"), this.agyAccount().catch(() => undefined),
    ]);
    const codexAccount = codex && chatgptAccount(codex);
    const dir = mkdtempSync(join(tmpdir(), "pi-usage-")); // 0700
    try {
      const providers = [
        // An API key has no subscription quota.
        claude?.startsWith("sk-ant-oat") && { id: "claude", source: "oauth" },
        codexAccount && { id: "codex", source: "oauth" },
        google && { id: "antigravity" },
        openrouter && { id: "openrouter" },
      ].filter((p) => !!p).map((p) => ({ ...p, enabled: true }));
      if (providers.length) writeFileSync(join(dir, "config.json"), JSON.stringify({ version: 1, providers }), { mode: 0o600 });
      mkdirSync(join(dir, "codex"));
      if (codexAccount) {
        const auth = { tokens: { access_token: codex, account_id: codexAccount }, last_refresh: new Date().toISOString() };
        writeFileSync(join(dir, "codex", "auth.json"), JSON.stringify(auth), { mode: 0o600 });
      }
      const env = {
        ...process.env, CODEXBAR_CONFIG: join(dir, "config.json"), CODEX_HOME: join(dir, "codex"), CLAUDE_CONFIG_DIR: join(dir, "claude"),
        ...(claude ? { CODEXBAR_CLAUDE_OAUTH_TOKEN: claude } : {}), ...(openrouter ? { OPENROUTER_API_KEY: openrouter } : {}),
      };
      const accounts = { codex: codexAccount || undefined, antigravity: google === "unknown" ? undefined : google, openrouter };
      for (const bin of this.bins) {
        const outcome = await this.run(bin, env, accounts);
        if ("missing" in outcome) continue;
        // Without a config CodexBar would fall back to its default provider.
        if ("providers" in outcome) this.last = { at: Date.now(), providers: [...(providers.length ? outcome.providers : []), ...failed] };
        return outcome;
      }
      return { missing: true };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  private run(bin: string, env: NodeJS.ProcessEnv, accounts: Record<string, string | undefined>): Promise<Outcome> {
    return new Promise((resolve) => {
      let output = "";
      const child = spawn(bin, ARGS, { env, stdio: ["ignore", "pipe", "ignore"] });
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
          if (snapshot?.schemaVersion === 1) return settle({ providers: usageProviders(snapshot, accounts) });
        } catch { /* below */ }
        settle({ error: "This machine's CodexBar gave no quota report. Update CodexBar there." });
      });
    });
  }
}
