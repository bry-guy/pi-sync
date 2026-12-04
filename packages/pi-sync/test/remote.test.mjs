import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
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
