import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import {
  listLoginProvidersOnMachine,
  loginCodexOnMachine,
  loginProviderOnMachine,
  ProviderLogin,
} from "../dist/src/remote/provider-login.js";

const url = "https://auth.openai.com/codex/device";
const fakeCredentials = { type: "oauth", access: "fake-access-not-for-relay", refresh: "fake-refresh-not-for-relay" };
const selectPrompt = {
  type: "select",
  message: "Select method",
  options: [{ id: "browser", label: "Browser" }, { id: "device_code", label: "Device code" }],
};
const deviceNote = { ...fakeCredentials, type: "device_code", verificationUri: url, userCode: "DEMO-1234" };

const request = (
  login,
  op,
  id,
  { host = "host", expectedHost = "host", idle = true, providerId = "openai-codex", authType, promptId, value } = {},
) =>
  login.handle(
    {
      op: `provider_login_${op}`,
      loginId: id,
      loginHostId: expectedHost,
      ...(op === "start" ? { providerId, ...(authType ? { authType } : {}) } : {}),
      ...(op === "input" ? { promptId, value } : {}),
    },
    host,
    idle,
  );

function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}

test("codex login picks device code, exposes only display fields, keeps deviceCode compat, and refreshes local registry", async () => {
  const approved = deferred();
  const notified = deferred();
  const refreshed = deferred();
  const calls = [];
  const runtime = {
    async login(provider, type, interaction) {
      calls.push([provider, type]);
      const method = await interaction.prompt(selectPrompt);
      assert.equal(method, "device_code");
      interaction.notify(deviceNote);
      interaction.notify({ type: "progress", message: "Waiting for approval" });
      notified.resolve();
      await approved.promise;
      return fakeCredentials;
    },
  };
  const registry = {
    async refresh({ providers, allowNetwork, signal }) {
      calls.push([providers, allowNetwork, signal.aborted]);
      refreshed.resolve();
    },
  };
  const login = new ProviderLogin((providerId, authType, input) =>
    loginProviderOnMachine(async () => runtime, registry, providerId, authType, input),
  );
  const id = randomUUID();
  assert.deepEqual(request(login, "start", id).body, { state: "pending", providerId: "openai-codex", authType: "oauth" });
  await notified.promise;
  const state = request(login, "state", id).body;
  assert.equal(state.state, "pending");
  assert.deepEqual(state.deviceCode, { verificationUri: url, userCode: "DEMO-1234" });
  assert.deepEqual(state.notification, { type: "device_code", verificationUri: url, userCode: "DEMO-1234" });
  assert.deepEqual(state.notices, [{ type: "progress", message: "Waiting for approval" }]);
  assert.ok(!JSON.stringify(state).includes(fakeCredentials.access));
  assert.equal(request(login, "start", id).status, 200);
  assert.deepEqual(request(login, "start", randomUUID()).body, { error: "login_active" });
  approved.resolve();
  await refreshed.promise;
  await sleep(0);
  assert.deepEqual(request(login, "state", id).body, { state: "complete", providerId: "openai-codex", authType: "oauth" });
  assert.deepEqual(calls, [["openai-codex", "oauth"], [["openai-codex"], false, false]]);
});

test("google-ai-ultra preserves auth_url alongside info notice and completes via provider_login_input", async () => {
  const ready = deferred();
  let receivedCode = null;
  const refreshed = [];
  const runtime = {
    async login(provider, type, interaction) {
      assert.equal(provider, "google-ai-ultra");
      assert.equal(type, "oauth");
      interaction.notify({
        type: "auth_url",
        url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=test",
        instructions: "Sign in with Google.",
      });
      interaction.notify({
        type: "info",
        message: "Unpaid Services terms apply.",
        links: [{ url: "https://ai.google.dev/terms", label: "Terms" }],
      });
      const codePromise = interaction.prompt({
        type: "manual_code",
        message: "Paste callback URL",
        placeholder: "http://localhost:8085/oauth2callback?code=...",
      });
      ready.resolve();
      receivedCode = await codePromise;
      return fakeCredentials;
    },
  };
  const registry = {
    async refresh({ providers }) {
      refreshed.push(...providers);
    },
  };
  const login = new ProviderLogin((providerId, authType, input) =>
    loginProviderOnMachine(async () => runtime, registry, providerId, authType, input),
  );
  const id = randomUUID();
  request(login, "start", id, { providerId: "google-ai-ultra" });
  await ready.promise;

  const pending = request(login, "state", id).body;
  assert.equal(pending.notification.type, "auth_url");
  assert.equal(pending.notification.url, "https://accounts.google.com/o/oauth2/v2/auth?client_id=test");
  assert.equal(pending.notices.length, 1);
  assert.equal(pending.notices[0].message, "Unpaid Services terms apply.");
  assert.equal(pending.prompt.type, "manual_code");
  assert.equal(pending.prompt.id, "p_1");

  assert.equal(request(login, "input", id, { promptId: "p_wrong", value: "abc" }).body.error, "prompt_not_found");
  const submitted = request(login, "input", id, { promptId: "p_1", value: "http://localhost:8085/oauth2callback?code=ok" });
  assert.equal(submitted.status, 200);
  await sleep(10);
  assert.equal(receivedCode, "http://localhost:8085/oauth2callback?code=ok");
  assert.deepEqual(request(login, "state", id).body, { state: "complete", providerId: "google-ai-ultra", authType: "oauth" });
  assert.deepEqual(refreshed, ["google-ai-ultra"]);
});

test("anthropic auto-picks copy_code and openai supports api_key secret prompts", async () => {
  const readyAnthropic = deferred();
  const seen = [];
  const login = new ProviderLogin(async (providerId, authType, interaction) => {
    seen.push([providerId, authType]);
    if (providerId === "anthropic") {
      const method = await interaction.prompt({
        type: "select",
        message: "Select Anthropic login method",
        options: [{ id: "browser", label: "Browser" }, { id: "copy_code", label: "Copy code" }],
      });
      assert.equal(method, "copy_code");
      interaction.notify({ type: "auth_url", url: "https://claude.ai/oauth/authorize" });
      const p = interaction.prompt({ type: "manual_code", message: "Paste code" });
      readyAnthropic.resolve();
      const val = await p;
      assert.equal(val, "code#state");
      return fakeCredentials;
    }
    const key = await interaction.prompt({ type: "secret", message: "Enter API key" });
    assert.equal(key, "sk-test");
    return { type: "api_key", key };
  });

  const id1 = randomUUID();
  request(login, "start", id1, { providerId: "anthropic" });
  await readyAnthropic.promise;
  const s1 = request(login, "state", id1).body;
  assert.equal(s1.notification.type, "auth_url");
  assert.equal(s1.prompt.type, "manual_code");
  request(login, "input", id1, { promptId: s1.prompt.id, value: "code#state" });
  await sleep(10);
  assert.equal(request(login, "state", id1).body.state, "complete");

  const id2 = randomUUID();
  request(login, "start", id2, { providerId: "openai", authType: "api_key" });
  await sleep(10);
  const s2 = request(login, "state", id2).body;
  assert.equal(s2.prompt.type, "secret");
  request(login, "input", id2, { promptId: s2.prompt.id, value: "sk-test" });
  await sleep(10);
  assert.equal(request(login, "state", id2).body.state, "complete");
  assert.deepEqual(seen, [["anthropic", "oauth"], ["openai", "api_key"]]);
});

test("another host or invalid provider/authType cannot start, observe, or cancel a login", async () => {
  const result = deferred();
  let signal;
  const login = new ProviderLogin(async (_providerId, _authType, interaction) => {
    signal = interaction.signal;
    await interaction.prompt(selectPrompt);
    interaction.notify(deviceNote);
    await result.promise;
    return fakeCredentials;
  });
  const other = new ProviderLogin(() => { throw new Error("must not run"); });
  const id = randomUUID();
  assert.equal(request(other, "start", id, { host: "other" }).body.error, "login_host_changed");
  assert.equal(request(login, "start", id, { idle: false }).body.error, "session_busy");
  assert.equal(request(login, "start", id, { providerId: "antigravity" }).body.error, "unsupported_provider");
  assert.equal(request(login, "start", id, { providerId: "BAD PROVIDER" }).body.error, "unsupported_provider");
  assert.equal(request(login, "start", id, { providerId: "openai-codex", authType: "magic" }).body.error, "unsupported_auth_type");
  request(login, "start", id);
  await sleep(0);
  assert.equal(request(other, "state", id, { host: "other", expectedHost: "other" }).body.error, "login_not_found");
  assert.equal(request(login, "cancel", randomUUID()).body.error, "login_not_found");
  assert.equal(signal.aborted, false);
  assert.deepEqual(request(login, "cancel", id).body, { state: "cancelled", providerId: "openai-codex", authType: "oauth" });
  assert.equal(signal.aborted, true);
  result.resolve();
  await sleep(0);
  assert.deepEqual(request(login, "state", id).body, { state: "cancelled", providerId: "openai-codex", authType: "oauth" });
  login.stop();
  assert.equal(request(login, "state", id).body.error, "login_not_found");
});

test("invalid notifications, SDK errors and unsupported prompts do not leak", async () => {
  for (const [behavior, reason] of [
    [(_p, _t, interaction) => interaction.notify({ type: "auth_url", url: "javascript:alert(1)" }), "login_unsupported"],
    [(_p, _t, interaction) => interaction.notify({ ...deviceNote, verificationUri: "file:///etc/passwd" }), "login_unsupported"],
    [(_p, _t, interaction) => interaction.notify({ ...deviceNote, userCode: "has spaces" }), "login_unsupported"],
    [(_p, _t, interaction) => interaction.prompt({ type: "select", message: "empty", options: [] }), "login_unsupported"],
    [() => { throw new Error(fakeCredentials.refresh); }, "login_failed"],
  ]) {
    const login = new ProviderLogin(behavior);
    const id = randomUUID();
    request(login, "start", id);
    await sleep(5);
    const body = request(login, "state", id).body;
    assert.equal(body.state, "error");
    assert.equal(body.error, reason);
    assert.ok(!JSON.stringify(body).includes(fakeCredentials.refresh));
  }
});

test("host aborts when lease expires or session stops, and listLoginProvidersOnMachine includes agy status", async () => {
  let signal;
  let aborted;
  const login = new ProviderLogin((_p, _t, interaction) => {
    signal = interaction.signal;
    aborted = new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    return aborted;
  }, 15);
  const id = randomUUID();
  request(login, "start", id);
  await Promise.all([sleep(30), aborted]);
  assert.equal(request(login, "state", id).body.error, "login_expired");
  const next = randomUUID();
  request(login, "start", next);
  login.stop();
  await aborted;
  assert.equal(signal.aborted, true);
  assert.equal(request(login, "state", next).body.error, "login_not_found");

  const providers = await listLoginProvidersOnMachine(
    async () => ({
      getProviders: () => [
        { id: "google-ai-ultra", name: "Google AI Ultra", auth: { oauth: { name: "Google AI Ultra", isSubscription: true } } },
        { id: "openai", name: "OpenAI", auth: { apiKey: { name: "OpenAI API key", login: async () => ({ type: "api_key" }) } } },
        { id: "ambient-only", name: "Ambient", auth: {} },
      ],
      getProviderAuthStatus: id => ({ configured: id === "google-ai-ultra", label: id === "google-ai-ultra" ? "OAuth" : null }),
      checkAuth: async id => (id === "google-ai-ultra" ? { type: "oauth" } : undefined),
    }),
    async () => ({ installed: true, signedIn: true, account: "bryan@example.com" }),
  );
  assert.deepEqual(providers.map(p => p.id), ["google-ai-ultra", "openai", "antigravity"]);
  assert.equal(providers[0].configured, true);
  assert.equal(providers[2].sourceLabel, "bryan@example.com");

  const calls = [];
  await loginCodexOnMachine(
    async () => ({ login: async (p, t) => { calls.push([p, t]); } }),
    { refresh: async opts => { calls.push(opts.providers); } },
    { prompt: async () => "", notify: () => {} },
  );
  assert.deepEqual(calls, [["openai-codex", "oauth"], ["openai-codex"]]);
});
