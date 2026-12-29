import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import piSyncExtension from "../dist/extensions/sync.js";
import { RemoteHost } from "../dist/src/index.js";

function startMockRelay() {
  let registered = null;
  let unregistered = false;
  const receivedEvents = [];
  const batches = [];
  // What reached the relay, in order: "events" or "reply:<reqId>".
  const arrivals = [];
  const replies = new Map();
  let pendingCommands = [];
  let waitResolve = null;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;

    if (req.headers.authorization !== "Bearer sync-tok") {
      res.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/remote/host/register") {
      registered = body;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "DELETE" && url.pathname.startsWith("/v1/remote/host/sessions/")) {
      unregistered = true;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/remote/host/events") {
      receivedEvents.push(...(body.events || []));
      batches.push(body);
      arrivals.push("events");
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/remote/host/reply") {
      replies.set(body.reqId, body);
      arrivals.push(`reply:${body.reqId}`);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/remote/host/poll") {
      if (pendingCommands.length > 0) {
        const cmds = pendingCommands;
        pendingCommands = [];
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ commands: cmds }));
        return;
      }
      await new Promise((resolve) => {
        waitResolve = resolve;
        const timer = setTimeout(resolve, 250);
        req.on("close", () => { clearTimeout(timer); resolve(); });
      });
      waitResolve = null;
      const cmds = pendingCommands;
      pendingCommands = [];
      if (!res.writableEnded) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ commands: cmds }));
      }
      return;
    }
    res.writeHead(404).end();
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        get registered() { return registered; },
        get unregistered() { return unregistered; },
        receivedEvents,
        batches,
        arrivals,
        replies,
        enqueue(cmd) {
          pendingCommands.push(cmd);
          if (waitResolve) waitResolve();
        },
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test("RemoteHost registers, deduplicates messages by clientMessageId, streams events, and unregisters on stop", async () => {
  const relay = await startMockRelay();
  const messages = [];
  let stopped = 0;
  let closed = 0;
  const statuses = [];

  const host = new RemoteHost({
    baseUrl: relay.url,
    token: "sync-tok",
    pollWaitSec: 1,
    flushMs: 15,
    meta: { sessionId: "s-local", device: "macbook", cwd: "/Users/brain", title: "Home", streaming: false },
    onStatus: (s) => statuses.push(s),
    handlers: {
      onTranscript: () => ({ status: 200, body: { entries: [{ id: "e1" }] } }),
      onMessage: (payload) => { messages.push(payload); return { status: 200, body: { ok: true } }; },
      onStop: () => { stopped++; return { status: 200, body: { ok: true } }; },
      onAnswerQuestion: (payload) => ({ status: 200, body: { ok: true, id: payload.requestId } }),
      onClose: () => { closed++; return { status: 200, body: { ok: true } }; },
    },
  });

  host.start();
  try {
    // Wait for registration and client online transition.
    for (let i = 0; i < 40 && !(relay.registered && statuses.at(-1) === "online"); i++) await new Promise((r) => setTimeout(r, 15));
    assert.equal(relay.registered?.sessionId, "s-local");
    assert.equal(statuses.at(-1), "online");

    // Enqueue transcript, duplicate messages, stop, and close.
    relay.enqueue({ reqId: "r1", sessionId: "s-local", type: "transcript" });
    relay.enqueue({ reqId: "r2", sessionId: "s-local", type: "message", payload: { text: "hi", clientMessageId: "c1" } });
    relay.enqueue({ reqId: "r3", sessionId: "s-local", type: "message", payload: { text: "hi", clientMessageId: "c1" } });
    relay.enqueue({ reqId: "r4", sessionId: "s-local", type: "stop" });
    relay.enqueue({ reqId: "r5", sessionId: "s-local", type: "close" });

    for (let i = 0; i < 50 && relay.replies.size < 5; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(relay.replies.get("r1")?.status, 200);
    assert.deepEqual(relay.replies.get("r1")?.body, { entries: [{ id: "e1" }], epoch: host.epoch, seq: 0 });
    assert.equal(messages.length, 1, "duplicate clientMessageId must only dispatch once");
    assert.equal(relay.replies.get("r3")?.body?.duplicate, true);
    assert.equal(stopped, 1);
    assert.equal(closed, 1);
    assert.equal(relay.replies.get("r5")?.status, 200);

    // Push live events and confirm batch flush.
    host.pushEvent({ type: "text_delta", delta: "hello" });
    host.pushEvent({ type: "turn_end", ok: true });
    for (let i = 0; i < 40 && relay.receivedEvents.length < 2; i++) await new Promise((r) => setTimeout(r, 15));
    assert.equal(relay.receivedEvents.length, 2);
  } finally {
    await host.stop();
    await relay.close();
  }
  assert.equal(relay.unregistered, true);
});

test("RemoteHost numbers its events and a transcript names the last one it holds", async () => {
  const relay = await startMockRelay();
  let pushedBeforeBuild = 0;
  const host = new RemoteHost({
    baseUrl: relay.url,
    token: "sync-tok",
    pollWaitSec: 1,
    flushMs: 1_000,
    meta: { sessionId: "s-seq", device: "macbook", cwd: "/w", streaming: true },
    handlers: {
      onTranscript: () => ({ status: 200, body: { entries: [], streamingMessage: host.streamingMessage() ?? null } }),
      onMessage: () => ({ status: 200, body: {} }),
      onStop: () => ({ status: 200, body: {} }),
      onAnswerQuestion: () => ({ status: 200, body: {} }),
    },
  });
  host.start();
  try {
    for (let i = 0; i < 40 && !relay.registered; i++) await new Promise((r) => setTimeout(r, 15));
    host.pushEvent({ type: "turn_start" });
    host.pushEvent({ type: "message_start", role: "assistant", parentId: "u1" });
    host.pushEvent({ type: "text_delta", delta: "Hel" });
    host.pushEvent({ type: "thinking_delta", delta: "hmm" });
    // A delta waits for the flush timer (1s here); the transcript must still go out after it.
    host.pushEvent({ type: "text_delta", delta: "lo" });
    pushedBeforeBuild = 5;
    relay.enqueue({ reqId: "t1", sessionId: "s-seq", type: "transcript" });
    for (let i = 0; i < 60 && !relay.replies.has("t1"); i++) await new Promise((r) => setTimeout(r, 15));

    const reply = relay.replies.get("t1")?.body;
    assert.equal(reply.epoch, host.epoch);
    assert.equal(reply.seq, pushedBeforeBuild);
    assert.deepEqual(reply.streamingMessage, { seq: 2, parentId: "u1", text: "Hello", thinking: "hmm", ended: false });
    assert.deepEqual(relay.receivedEvents.map((e) => e.seq), [1, 2, 3, 4, 5]);
    assert.ok(relay.batches.every((b) => b.epoch === host.epoch));
    // Every event the transcript holds reached the relay before the transcript did.
    assert.ok(relay.arrivals.indexOf("reply:t1") > relay.arrivals.lastIndexOf("events"));

    host.pushEvent({ type: "message_end", role: "assistant" });
    assert.equal(host.streamingMessage()?.ended, true);
    host.pushEvent({ type: "turn_end", ok: true });
    assert.equal(host.streamingMessage(), undefined);
    await host.flush();
    assert.deepEqual(relay.receivedEvents.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7]);
  } finally {
    await host.stop();
    await relay.close();
  }
});

// Channel names are spelled out rather than imported from the extension: they are other packages' contracts.
test("extension relays an ask_user_question prompt, its answer, and pi-summarize working text, and lists models", async () => {
  const relay = await startMockRelay();
  const agentDir = mkdtempSync(join(tmpdir(), "pi-sync-ext-"));
  const env = {
    PI_CODING_AGENT_DIR: agentDir,
    PI_SYNC_URL: relay.url,
    PI_SYNC_SERVER_URL: relay.url,
    PI_SYNC_TOKEN: "sync-tok",
    PI_SYNC_REMOTE_CONTROL: "on",
    PI_ROLE: undefined,
  };
  const savedEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const setEnv = (values) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  const until = async (check) => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 15));
  };

  const bus = new EventEmitter();
  const handlers = new Map();
  const pi = {
    on: (name, handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    events: {
      on: (name, handler) => { bus.on(name, handler); return () => bus.off(name, handler); },
      emit: (name, payload) => bus.emit(name, payload),
    },
    registerCommand: () => {},
    getCommands: () => [],
    getThinkingLevel: () => "off",
  };
  const ctx = {
    hasUI: true,
    cwd: agentDir,
    ui: { notify: () => {}, setStatus: () => {} },
    model: { provider: "antigravity", id: "gemini-4-neon", name: "Gemini Neon" },
    scopedModels: [],
    modelRegistry: { getAvailable: () => [{ provider: "anthropic", id: "opus", name: "Opus" }, { provider: "openrouter", id: "other" }] },
    isIdle: () => false,
    isProjectTrusted: () => false,
    sessionManager: {
      getSessionId: () => "s-ask",
      getBranch: () => [],
      getEntries: () => [],
      getSessionName: () => "dx",
      getSessionFile: () => undefined,
    },
  };
  const fire = async (name) => {
    for (const handler of handlers.get(name) ?? []) await handler({}, ctx);
  };

  try {
    setEnv(env);
    piSyncExtension(pi);
    await fire("session_start");
    await until(() => relay.registered);
    assert.equal(relay.registered?.sessionId, "s-ask");

    const questions = [{ question: "Pick one?", header: "One", multiSelect: false, options: [{ label: "A", description: "", hasPreview: false }, { label: "B", description: "", hasPreview: false }] }];
    const answers = [{ questionIndex: 0, optionIndexes: [1] }];
    let received;
    bus.on("rpiv:ask-user:answer", (payload) => {
      received = payload;
      bus.emit("rpiv:ask-user:answer-result", { ok: true, requestId: payload.requestId });
      bus.emit("rpiv:ask-user:blocked", { active: false, toolCallId: payload.toolCallId });
    });

    bus.emit("pi-summarize:working", { text: "Reading files…" });
    bus.emit("rpiv:ask-user:prompt", { toolCallId: "tc-1", questions });
    await until(() => relay.receivedEvents.some((e) => e.type === "ask_user_prompt"));
    assert.equal(relay.receivedEvents.find((e) => e.type === "working_message")?.message, "Reading files…");
    const prompt = relay.receivedEvents.find((e) => e.type === "ask_user_prompt");
    assert.equal(prompt?.toolCallId, "tc-1");
    assert.deepEqual(prompt.questions, questions);

    relay.enqueue({ reqId: "a1", sessionId: "s-ask", type: "answer_question", payload: { requestId: "tc-1", body: { toolCallId: "tc-1", answers } } });
    await until(() => relay.replies.has("a1"));
    assert.equal(relay.replies.get("a1")?.status, 200);
    assert.equal(received.toolCallId, "tc-1");
    assert.deepEqual(received.answers, answers);
    await until(() => relay.receivedEvents.some((e) => e.type === "ask_user_cleared"));
    assert.equal(relay.receivedEvents.find((e) => e.type === "ask_user_cleared")?.toolCallId, "tc-1");

    const listModels = async (reqId) => {
      relay.enqueue({ reqId, sessionId: "s-ask", type: "message", payload: { op: "models" } });
      await until(() => relay.replies.has(reqId));
      return relay.replies.get(reqId)?.body?.models;
    };
    const neon = { id: "antigravity/gemini-4-neon", provider: "antigravity", label: "Gemini Neon" };
    const opus = { id: "anthropic/opus", provider: "anthropic", label: "Opus" };
    assert.deepEqual(await listModels("m1"), [opus, { id: "openrouter/other", provider: "openrouter", label: "other" }, neon]);
    ctx.scopedModels = [{ model: ctx.model }, { model: { provider: "anthropic", id: "opus", name: "Opus" } }];
    assert.deepEqual(await listModels("m2"), [neon, opus]);
    // enabledModels edited after the session started wins over the scope resolved at startup.
    const other = { id: "openrouter/other", provider: "openrouter", label: "other" };
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ enabledModels: ["openrouter/*:high"] }));
    assert.deepEqual(await listModels("m3"), [other, neon]);
    writeFileSync(join(agentDir, "settings.json"), "{ not json");
    assert.deepEqual(await listModels("m4"), [neon, opus]);
  } finally {
    await fire("session_shutdown");
    setEnv(savedEnv);
    await relay.close();
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("RemoteHost re-registers immediately when poll returns 410 Gone", async () => {
  let registrations = 0;
  let polls = 0;
  const statuses = [];
  const fakeFetch = async (url, init) => {
    const u = new URL(url);
    if (init?.method === "POST" && u.pathname === "/v1/remote/host/register") {
      registrations++;
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (init?.method === "GET" && u.pathname === "/v1/remote/host/poll") {
      polls++;
      if (polls === 1) {
        return new Response(JSON.stringify({ error: "host_not_registered" }), { status: 410, headers: { "content-type": "application/json" } });
      }
      await new Promise((resolve) => {
        if (init?.signal?.aborted) return resolve();
        init?.signal?.addEventListener("abort", resolve, { once: true });
      });
      throw new Error("aborted");
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const host = new RemoteHost({
    baseUrl: "http://127.0.0.1:9999",
    token: "sync-tok",
    pollWaitSec: 1,
    meta: { sessionId: "s-gone", device: "macbookpro", cwd: "/Users/brain", streaming: false },
    fetch: fakeFetch,
    onStatus: (s) => statuses.push(s),
    handlers: {
      onTranscript: () => ({ status: 200, body: { entries: [] } }),
      onMessage: () => ({ status: 200, body: { ok: true } }),
      onStop: () => ({ status: 200, body: { ok: true } }),
      onAnswerQuestion: () => ({ status: 200, body: { ok: true } }),
    },
  });

  host.start();
  const deadline = Date.now() + 2000;
  while (registrations < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  await host.stop();

  assert.equal(registrations, 2);
  assert.ok(polls >= 2);
  assert.deepEqual(statuses, ["online"]);
});
