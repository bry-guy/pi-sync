import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { loginCodexOnMachine, ProviderLogin } from "../dist/src/remote/provider-login.js";

const url = "https://auth.openai.com/codex/device";
const fakeCredentials = { type: "oauth", access: "fake-access-not-for-relay", refresh: "fake-refresh-not-for-relay" };
const prompt = { type: "select", message: "Select method", options: [{ id: "browser" }, { id: "device_code" }] };
const note = { ...fakeCredentials, type: "device_code", verificationUri: url, userCode: "DEMO-1234" };
const request = (login, op, id, { host = "host", expectedHost = "host", idle = true, providerId = "openai-codex" } = {}) =>
  login.handle({ op: `provider_login_${op}`, loginId: id, loginHostId: expectedHost, providerId }, host, idle);

function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}

test("host login picks device code, exposes only display fields, and refreshes its local registry", async () => {
  const approved = deferred();
  const notified = deferred();
  const refreshed = deferred();
  const calls = [];
  const runtime = { async login(provider, type, interaction) {
    calls.push([provider, type]);
    const method = await interaction.prompt(prompt);
    assert.equal(method, "device_code");
    interaction.notify({ type: "auth_url", url: `https://example.invalid?token=${fakeCredentials.access}` });
    interaction.notify({ type: "progress", message: fakeCredentials.refresh });
    interaction.notify(note);
    notified.resolve();
    await approved.promise;
    return fakeCredentials;
  } };
  const registry = { async refresh({ providers, allowNetwork, signal }) {
    calls.push([providers, allowNetwork, signal.aborted]);
    refreshed.resolve();
  } };
  const login = new ProviderLogin(input => loginCodexOnMachine(async () => runtime, registry, input));
  const id = randomUUID();
  assert.deepEqual(request(login, "start", id).body, { state: "pending" });
  await notified.promise;
  assert.deepEqual(request(login, "state", id).body, { state: "pending", deviceCode: { verificationUri: url, userCode: "DEMO-1234" } });
  assert.equal(request(login, "start", id).status, 200, "a duplicate start does not start a second login");
  assert.deepEqual(request(login, "start", randomUUID()).body, { error: "login_active" });
  approved.resolve();
  await refreshed.promise;
  await sleep(0);
  assert.deepEqual(request(login, "state", id).body, { state: "complete" });
  assert.deepEqual(calls, [["openai-codex", "oauth"], [["openai-codex"], false, false]]);
});

test("another host or flow cannot start, observe, or cancel the initiating login", async () => {
  const result = deferred();
  let signal;
  const login = new ProviderLogin(async interaction => {
    signal = interaction.signal;
    await interaction.prompt(prompt);
    interaction.notify(note);
    await result.promise;
    return fakeCredentials;
  });
  const other = new ProviderLogin(() => { throw new Error("must not run"); });
  const id = randomUUID();
  assert.equal(request(other, "start", id, { host: "other" }).body.error, "login_host_changed");
  assert.equal(request(login, "start", id, { idle: false }).body.error, "session_busy");
  assert.equal(request(login, "start", id, { providerId: "anthropic" }).body.error, "unsupported_provider");
  request(login, "start", id);
  await sleep(0);
  assert.equal(request(other, "state", id, { host: "other", expectedHost: "other" }).body.error, "login_not_found");
  assert.equal(request(login, "cancel", randomUUID()).body.error, "login_not_found");
  assert.equal(signal.aborted, false);
  assert.deepEqual(request(login, "cancel", id).body, { state: "cancelled" });
  assert.equal(signal.aborted, true);
  result.resolve();
  await sleep(0);
  assert.deepEqual(request(login, "state", id).body, { state: "cancelled" });
  login.stop();
  assert.equal(request(login, "state", id).body.error, "login_not_found");
});

test("invalid provider notifications, SDK errors and unsupported prompts do not leak", async () => {
  for (const [behavior, reason] of [
    [interaction => interaction.notify({ ...note, verificationUri: `${url}?token=${fakeCredentials.access}` }), "login_unsupported"],
    [interaction => interaction.notify({ ...note, userCode: fakeCredentials.access }), "login_unsupported"],
    [interaction => interaction.prompt({ ...prompt, options: [{ id: "browser" }] }), "login_unsupported"],
    [() => { throw new Error(fakeCredentials.refresh); }, "login_failed"],
  ]) {
    const login = new ProviderLogin(behavior);
    const id = randomUUID();
    request(login, "start", id);
    await sleep(0);
    assert.deepEqual(request(login, "state", id).body, { state: "error", error: reason });
  }
});

test("host aborts when the web process goes away or the session ends", async () => {
  let signal;
  let aborted;
  const login = new ProviderLogin(interaction => {
    signal = interaction.signal;
    aborted = new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    return aborted;
  }, 15);
  const id = randomUUID();
  request(login, "start", id);
  await Promise.all([sleep(30), aborted]);
  assert.deepEqual(request(login, "state", id).body, { state: "error", error: "login_expired" });
  const next = randomUUID();
  request(login, "start", next);
  login.stop();
  await aborted;
  assert.equal(signal.aborted, true);
  assert.equal(request(login, "state", next).body.error, "login_not_found");
});
