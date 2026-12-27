import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MachineUsage, usageProviders } from "../dist/src/remote/usage.js";

const snapshot = { schemaVersion: 1, host: { codexBarVersion: "1" }, providers: [
  { id: "claude", name: "Claude", enabled: true, identity: { accountEmail: "me@example.com", plan: "Max" }, secret: "x", cost: { todayUSD: 1 },
    windows: [{ kind: "session", label: "Session", usedPercent: 28, remainingPercent: 72, resetAt: "2026-07-16T17:15:00Z" }, { kind: "weekly", remainingPercent: 40 }, { kind: "odd" }, { kind: "x", usedPercent: 0, idle: true }], error: null },
  { id: "codex", name: "Codex", windows: [], credits: { remaining: 12, unit: "credits" }, error: "Not signed in" },
  { id: "off", name: "Off", enabled: false, windows: [] },
] };

const signedOut = { token: async () => undefined, agyAccount: async () => undefined };

function fake(t, body) {
  const dir = mkdtempSync(join(tmpdir(), "fake-codexbar-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "codexbar");
  writeFileSync(join(dir, "out.json"), JSON.stringify(snapshot));
  writeFileSync(bin, `#!/bin/sh\necho "$@" >> "${dir}/calls"\n${body ?? `cat "${dir}/out.json"`}\n`, { mode: 0o755 });
  return { bin, dir, calls: () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n") };
}

test("usage: only quota fields leave the machine", () => {
  const [claude, codex] = usageProviders(snapshot, { codex: "acct-1" });
  assert.match(claude.accountKey, /^[0-9a-f]{16}$/);
  assert.notEqual(claude.accountKey, codex.accountKey);
  delete claude.accountKey; delete codex.accountKey;
  assert.deepEqual([claude, codex], [
    { id: "claude", name: "Claude", plan: "Max", account: "m***@example.com", windows: [{ label: "Session", usedPercent: 28, resetAt: "2026-07-16T17:15:00Z" }, { label: "weekly", usedPercent: 60 }] },
    { id: "codex", name: "Codex", windows: [], credits: { remaining: 12, unit: "credits" }, error: "Not signed in" },
  ]);
  assert.deepEqual(usageProviders(null), []);
});

test("usage: the first CodexBar found answers, and its result is kept until a refresh", async (t) => {
  const { bin, calls } = fake(t);
  const usage = new MachineUsage({ ...signedOut, token: async p => p === "openrouter" ? "or-key" : undefined, bins: ["/no/such/codexbar", bin] });
  const first = await usage.report();
  assert.equal(first.body.state, "ready");
  assert.equal(first.body.providers.length, 2);
  assert.deepEqual((await usage.report()).body, first.body);
  assert.equal(calls().length, 1);
  assert.match(calls()[0], /dashboard --no-cost --identity full/);
  await usage.report(true);
  assert.equal(calls().length, 2);
});

test("usage: a slow check goes on between requests, which share it", async (t) => {
  const { bin, dir, calls } = fake(t, 'sleep 0.5; cat "$(dirname "$0")/out.json"');
  const usage = new MachineUsage({ ...signedOut, token: async () => "or-key", bins: [bin], waitMs: 100 });
  assert.deepEqual((await usage.report()).body, { installed: true, state: "checking" });
  let reply;
  for (let i = 0; i < 100 && reply?.body.state !== "ready"; i++) reply = await usage.report();
  assert.equal(reply.body.state, "ready");
  assert.equal(calls().length, 1, dir);
});

test("usage: a missing, failing or stuck CodexBar says so", async (t) => {
  assert.deepEqual((await new MachineUsage({ ...signedOut, bins: ["/no/such/codexbar"] }).report()).body, { installed: false });
  assert.equal((await new MachineUsage({ ...signedOut, bins: [fake(t, "echo nope; exit 1").bin] }).report()).status, 502);
  const stuck = await new MachineUsage({ ...signedOut, bins: [fake(t, "exec sleep 5").bin], checkMs: 100 }).report();
  assert.match(stuck.body.message, /in time/);
});

test("usage: CodexBar gets Pi's current tokens for the accounts signed in, and nothing is left on disk", async (t) => {
  const jwt = `x.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } })).toString("base64url")}.x`;
  const { bin, dir } = fake(t, 'd="$(dirname "$0")"; cat "$CODEXBAR_CONFIG" > "$d/config"; cat "$CODEX_HOME/auth.json" > "$d/codex"; echo "$CODEXBAR_CLAUDE_OAUTH_TOKEN $CODEX_HOME" > "$d/env"; cat "$d/out.json"');
  const tokens = { anthropic: "sk-ant-oat01-a", "openai-codex": jwt };
  const { body } = await new MachineUsage({ token: async (p) => { if (p === "openrouter") throw new Error("no login"); return tokens[p]; }, agyAccount: async () => "me@example.com", bins: [bin] }).report();
  assert.match(body.providers.find((p) => p.id === "openrouter").error, /Sign in again/, "a login Pi cannot renew is reported, not left out");
  const read = (name) => readFileSync(join(dir, name), "utf8");
  assert.deepEqual(JSON.parse(read("config")).providers.map((p) => p.id), ["claude", "codex", "antigravity"]);
  assert.deepEqual(JSON.parse(read("codex")).tokens, { access_token: jwt, account_id: "acct-1" });
  const [token, home] = read("env").trim().split(" ");
  assert.equal(token, "sk-ant-oat01-a");
  assert.equal(existsSync(home), false);
});
