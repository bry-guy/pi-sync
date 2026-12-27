import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MachineUsage, usageProviders } from "../dist/src/remote/usage.js";

const snapshot = { schemaVersion: 1, host: { codexBarVersion: "1" }, providers: [
  { id: "claude", name: "Claude", enabled: true, identity: { accountEmail: "m***@example.com", plan: "Max" }, secret: "x", cost: { todayUSD: 1 },
    windows: [{ kind: "session", label: "Session", usedPercent: 28, remainingPercent: 72, resetAt: "2026-07-16T17:15:00Z" }, { kind: "weekly", remainingPercent: 40 }, { kind: "odd" }, { kind: "x", usedPercent: 0, idle: true }], error: null },
  { id: "codex", name: "Codex", windows: [], credits: { remaining: 12, unit: "credits" }, error: "Not signed in" },
  { id: "off", name: "Off", enabled: false, windows: [] },
] };

function fake(t, body) {
  const dir = mkdtempSync(join(tmpdir(), "fake-codexbar-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "codexbar");
  writeFileSync(join(dir, "out.json"), JSON.stringify(snapshot));
  writeFileSync(bin, `#!/bin/sh\necho "$@" >> "${dir}/calls"\n${body ?? `cat "${dir}/out.json"`}\n`, { mode: 0o755 });
  return { bin, dir, calls: () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n") };
}

test("usage: only quota fields leave the machine", () => {
  assert.deepEqual(usageProviders(snapshot), [
    { id: "claude", name: "Claude", plan: "Max", account: "m***@example.com", windows: [{ label: "Session", usedPercent: 28, resetAt: "2026-07-16T17:15:00Z" }, { label: "weekly", usedPercent: 60 }] },
    { id: "codex", name: "Codex", windows: [], credits: { remaining: 12, unit: "credits" }, error: "Not signed in" },
  ]);
  assert.deepEqual(usageProviders(null), []);
});

test("usage: the first CodexBar found answers, and its result is kept until a refresh", async (t) => {
  const { bin, calls } = fake(t);
  const usage = new MachineUsage({ bins: ["/no/such/codexbar", bin] });
  const first = await usage.report();
  assert.equal(first.body.state, "ready");
  assert.equal(first.body.providers.length, 2);
  assert.deepEqual((await usage.report()).body, first.body);
  assert.equal(calls().length, 1);
  assert.match(calls()[0], /dashboard --no-cost --identity redacted/);
  await usage.report(true);
  assert.equal(calls().length, 2);
});

test("usage: a slow check goes on between requests, which share it", async (t) => {
  const { bin, dir, calls } = fake(t, 'sleep 0.5; cat "$(dirname "$0")/out.json"');
  const usage = new MachineUsage({ bins: [bin], waitMs: 100 });
  assert.deepEqual((await usage.report()).body, { installed: true, state: "checking" });
  let reply;
  for (let i = 0; i < 100 && reply?.body.state !== "ready"; i++) reply = await usage.report();
  assert.equal(reply.body.state, "ready");
  assert.equal(calls().length, 1, dir);
});

test("usage: a missing, failing or stuck CodexBar says so", async (t) => {
  assert.deepEqual((await new MachineUsage({ bins: ["/no/such/codexbar"] }).report()).body, { installed: false });
  assert.equal((await new MachineUsage({ bins: [fake(t, "echo nope; exit 1").bin] }).report()).status, 502);
  const stuck = await new MachineUsage({ bins: [fake(t, "exec sleep 5").bin], checkMs: 100 }).report();
  assert.match(stuck.body.message, /in time/);
});
