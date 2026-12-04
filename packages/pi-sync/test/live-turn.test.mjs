// A turn running on one device shows its progress on the others: the extension against a stand-in Pi host and an
// in-memory sync server (through globalThis.fetch).
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

for (const name of ["PI_SYNC_TOKEN", "PI_SYNC_URL"]) delete process.env[name];
Object.assign(process.env, {
  PI_SYNC_SERVER_URL: "http://sync.test",
  PI_SYNC_DEVICE_LABEL: "here",
  PI_SYNC_HEARTBEAT_MS: "500", // also the time between step uploads, and between polls
  PI_SYNC_CODE: "off",
  PI_SYNC_ALL_SESSIONS: "off",
  PI_SYNC_REMOTE_CONTROL: "off",
});

const { default: syncExtension } = await import("../dist/extensions/sync.js");
const { BindingStore } = await import("../dist/src/bindings.js");
const { materializeSessionFile } = await import("../dist/src/session/index.js");

const T = "2026-01-01T00:00:00.000Z";
const realFetch = globalThis.fetch;
const dirs = [];
const hosts = [];
after(async () => {
  for (const host of hosts) await host.emit("session_shutdown", {});
  globalThis.fetch = realFetch;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, what = "condition") => {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await sleep(20)) if (await check()) return;
  assert.fail(`timed out waiting for ${what}`);
};
const msg = (id, parentId, role, content, stopReason) => ({ type: "message", id, parentId, timestamp: T, message: { role, content, ...(stopReason ? { stopReason } : {}) } });
const ids = (entries) => entries.map((entry) => entry.id);
const toolCall = [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "sleep 600" } }];
const envelope = (sessionId, entries) => ({ formatVersion: 1, sessionId, piSessionVersion: 3, createdAt: T, parentSessionId: null, headEntryId: entries.at(-1)?.id ?? "", title: "t", entries });

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refuse = (status, code, details) => json(status, { error: { code, message: code, details } });

/** pi-syncd's lease, append and read rules for one conversation. */
function fakeServer(id, entries) {
  const s = { entries: [...entries], version: 1, etag: "e1", lease: null, interrupted: null, tokens: 0, appends: [], refused: [], released: 0, down: false, reads: 0, slowRead: 0, relay: { registered: [], events: [], removed: 0, watchers: [] } };
  // A lease that runs out instead of being released; a turn's is an interrupted turn.
  s.expire = () => {
    if (s.lease?.turn) s.interrupted = { device: s.lease.holder, at: T, startedAt: T };
    s.lease = null;
  };
  s.write = (added) => {
    s.entries.push(...added);
    s.etag = `e${++s.version}`;
  };
  const answer = (list) => ({ formatVersion: 1, session: { ...envelope(id, list), headEntryId: s.entries.at(-1).id }, etag: s.etag, count: s.entries.length });
  s.fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url);
    const method = init.method ?? "GET";
    const route = `${method} ${pathname.replace(`/v1/sessions/${id}`, "") || "/"}`;
    if (s.down) {
      s.refused.push(`down ${route}`);
      throw new TypeError("fetch failed");
    }
    const token = init.headers?.["X-Pi-Sync-Lease"];
    const body = init.body ? JSON.parse(init.body) : {};
    // pi-syncd's relay: a host registers, long-polls for commands and posts events; a watcher reads one session's events.
    if (pathname === "/v1/remote/host/register") return s.relay.registered.push(body), json(200, { ok: true });
    if (pathname === "/v1/remote/host/poll") return sleep(100).then(() => json(200, { commands: [] }));
    if (pathname === "/v1/remote/host/events") return s.relay.events.push(...body.events), json(200, { ok: true });
    if (pathname.startsWith("/v1/remote/host/sessions/")) return s.relay.removed++, json(200, { ok: true });
    if (pathname === `/v1/remote/watch/${id}`) {
      const watcher = { closed: false };
      const stream = new ReadableStream({ start: (controller) => { watcher.send = (event) => controller.enqueue(new TextEncoder().encode(`event: session_event\ndata: ${JSON.stringify({ sessionId: id, event, watchOnly: true })}\n\n`)); } });
      init.signal?.addEventListener("abort", () => { watcher.closed = true; });
      s.relay.watchers.push(watcher);
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (route === "GET /v1/sessions") {
      return json(200, { formatVersion: 1, sessions: [{ sessionId: id, title: "t", createdAt: T, headEntryId: s.entries.at(-1).id, etag: s.etag, leaseHolder: s.lease?.holder ?? null, leaseExpiresAt: null, ...(s.lease?.requestedBy ? { leaseRequestedBy: s.lease.requestedBy } : {}), ...(s.interrupted && !s.lease ? { interrupted: s.interrupted } : {}) }] });
    }
    if (route === "GET /") return json(200, answer(s.entries));
    if (route === "GET /entries") {
      s.reads++;
      await sleep(s.slowRead);
      const from = Number(searchParams.get("from"));
      return json(200, { ...answer(s.entries.slice(from)), from, complete: true, ...(from > 0 ? { prevId: s.entries[from - 1].id } : {}) });
    }
    if (route === "POST /lease") {
      if (s.lease && s.lease.holder !== body.holder && !body.takeOver) return refuse(423, "active_lease", { holder: s.lease.holder });
      s.lease = { holder: body.holder, token: `token-${++s.tokens}`, turn: !!body.turn };
      s.interrupted = null;
      return json(200, { ...answer([]), lease: { holder: s.lease.holder, token: s.lease.token, acquiredAt: T, expiresAt: T } });
    }
    if (route === "POST /lease/request") {
      if (!s.lease) return refuse(404, "lease_not_found");
      s.lease.requestedBy = body.holder;
      return json(202, { lease: { holder: s.lease.holder, acquiredAt: T, expiresAt: T } });
    }
    if (route === "POST /lease/renew") {
      if (token !== s.lease?.token) return refuse(423, "lease_invalid");
      return json(200, { formatVersion: 1, etag: s.etag, lease: { holder: s.lease.holder, acquiredAt: T, expiresAt: T, ...(s.lease.requestedBy ? { requestedBy: s.lease.requestedBy } : {}) } });
    }
    if (route === "DELETE /lease") {
      if (s.releaseDown) throw new TypeError("fetch failed");
      if (token === s.lease?.token) {
        s.lease = null;
        s.released++;
      }
      return new Response(null, { status: 204 });
    }
    if (route === "POST /entries") {
      if (token !== s.lease?.token) return refuse(423, "lease_invalid");
      if (init.headers["If-Match"] !== s.etag || body.baseCount !== s.entries.length) {
        s.refused.push("stale");
        return refuse(412, "stale_etag");
      }
      s.write(body.entries);
      s.appends.push({ ids: ids(body.entries), at: Date.now() });
      if (s.loseReply) { s.loseReply = false; throw new TypeError("fetch failed"); }
      return json(200, { formatVersion: 1, etag: s.etag, count: s.entries.length });
    }
    return refuse(404, "not_found"); // no /wait: the extension falls back to plain polling
  };
  return s;
}

/** As much of a Pi host as the extension uses. Like Pi, re-opening a session loads the file into a new extension instance. */
class Host {
  constructor(id, file) {
    Object.assign(this, { id, file, entries: [], notes: [], statusLog: [], widgets: {}, editor: "", idle: true, thinking: false, opened: 0, sent: [], compacted: [], navigated: [], aborted: 0, answers: [], dialogs: [], handlers: new Map(), commands: new Map() });
    hosts.push(this);
  }
  get status() {
    return this.statusLog.at(-1);
  }
  append(entry) {
    appendFileSync(this.file, `${JSON.stringify(entry)}\n`);
    this.entries.push(entry);
  }
  async emit(name, event) {
    let result;
    for (const handler of this.handlers.get(name) ?? []) result = (await handler({ type: name, ...event }, this.ctx)) ?? result;
    return result;
  }
  async boot(reason = "startup") {
    this.entries = readFileSync(this.file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).slice(1);
    // Pi adds a thinking entry to a session it opens without one, and shared copies never hold one (see withoutLocalSettings).
    if (this.thinking && !this.entries.some((entry) => entry.type === "thinking_level_change")) {
      this.append({ type: "thinking_level_change", id: `thinking-${++this.opened}`, parentId: this.entries.at(-1).id, timestamp: T, thinkingLevel: "off" });
    }
    const handlers = new Map();
    this.handlers = handlers;
    this.commands = new Map();
    const host = this;
    const instance = (this.instance = { stale: false });
    syncExtension({
      on: (name, handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
      registerCommand: (name, command) => host.commands.set(name, command),
      sendUserMessage: (text) => {
        if (instance.stale) throw new Error("This extension instance is stale after session replacement.");
        if (!text.startsWith("/")) return void host.sent.push(text);
        const [, name, args] = /^\/(\S+)\s*(.*)$/.exec(text);
        void host.commands.get(name).handler(args, host.ctx).catch((error) => host.notes.push(`command failed: ${error.message}`));
      },
      appendEntry: (customType, data) => host.append({ type: "custom", customType, data, id: `c${host.entries.length}`, parentId: host.entries.at(-1)?.id ?? null, timestamp: T }),
      exec: async () => ({ stdout: "", stderr: "", code: 1 }),
      getThinkingLevel: () => "off",
      setThinkingLevel: () => {},
      setModel: async () => true,
      events: { on: () => () => {}, emit: () => {} },
    });
    this.ctx = {
      hasUI: true,
      mode: "interactive",
      cwd: dirname(dirname(this.file)),
      model: undefined,
      ui: {
        notify: (message) => host.notes.push(message),
        setStatus: (key, text) => { if (key === "pi-sync") host.statusLog.push(text); },
        setWidget: (key, lines) => { host.widgets[key] = lines; },
        // Dialogs take queued answers (a function picks from the options); with none queued they are cancelled.
        confirm: async (title) => (host.dialogs.push(title), !!host.answers.shift()),
        select: async (title, options) => {
          host.dialogs.push(title);
          const answer = host.answers.shift();
          return typeof answer === "function" ? answer(options) : answer;
        },
        getEditorText: () => "",
        setEditorText: (text) => { host.editor = text; },
        theme: { fg: (_color, text) => text },
      },
      sessionManager: {
        getSessionId: () => host.id,
        getSessionFile: () => host.file,
        getHeader: () => JSON.parse(readFileSync(host.file, "utf8").split("\n")[0]),
        getSessionDir: () => dirname(host.file),
        getSessionName: () => undefined,
        getEntries: () => [...host.entries],
        getBranch: () => [...host.entries],
        getLeafId: () => host.entries.at(-1)?.id ?? null,
      },
      isIdle: () => host.idle,
      abort: () => { host.aborted++; },
      sendUserMessage: async (content) => void host.sent.push(typeof content === "string" ? content : content[0].text),
      hasPendingMessages: () => false,
      waitForIdle: async () => {},
      compact: (options) => { host.compacted.push(options); },
      navigateTree: async (entryId) => void host.navigated.push(entryId),
      switchSession: async (_target, options) => {
        await host.emit("session_shutdown", { reason: "resume" });
        instance.stale = true;
        await host.boot("resume");
        await options?.withSession?.(host.ctx);
        return { cancelled: false };
      },
    };
    await this.emit("session_start", { reason });
  }
  /** Pi saves a message after its message_end handlers ran. */
  async step(entry) {
    await this.emit("message_end", { message: entry.message });
    this.append(entry);
  }
}

/** A device holding `local`, of which the first `synced` entries are the server's copy (etag e1). */
async function device(local, synced = local.length) {
  for (const host of hosts.splice(0)) await host.emit("session_shutdown", {});
  const dir = mkdtempSync(join(tmpdir(), "pi-sync-live-"));
  dirs.push(dir);
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  const id = `live-${dirs.length}`;
  const file = join(dir, "sessions", `${id}.jsonl`);
  await materializeSessionFile(file, envelope(id, local), { cwd: dir });
  const shared = local.slice(0, synced);
  const store = new BindingStore(join(dir, "agent"));
  await store.set({ nativeSessionId: id, serverUrl: "http://sync.test", canonicalSessionId: id, lastEtag: "e1", materializedFile: file, state: "ready", syncedCount: synced, syncedLastId: shared.at(-1).id, lastFingerprint: `ids-c${synced}-${shared.at(-1).id}-${shared.at(-1).id}` });
  const server = fakeServer(id, shared);
  globalThis.fetch = server.fetch;
  return { host: new Host(id, file), server, binding: () => store.get(id), dir };
}

const first = [msg("u1", null, "user", "one"), msg("a1", "u1", "assistant", "echo: one")];

test("a running turn uploads its finished steps under the lease, throttled, and a failed upload does not fail it", async () => {
  const { host, server, binding } = await device(first);
  await host.boot();
  assert.deepEqual(await host.emit("input", { text: "go" }), { action: "continue" });
  host.idle = false;

  await host.step(msg("u2", "a1", "user", "go"));
  await until(() => server.appends.length === 1, "the prompt to be uploaded");
  assert.deepEqual(server.appends[0].ids, ["u2"]);

  await host.step(msg("a2", "u2", "assistant", toolCall));
  await host.emit("tool_execution_end", { toolCallId: "call-1", toolName: "bash" });
  await host.step(msg("t2", "a2", "toolResult", [{ type: "text", text: "done" }]));
  await until(() => server.appends.length === 2, "the tool step to be uploaded");
  assert.deepEqual(server.appends[1].ids, ["a2", "t2"], "one upload takes every step saved since the last");
  // 500 ms from the start of one upload to the next; only the 100 ms floor would apply without the limit.
  assert.ok(server.appends[1].at - server.appends[0].at >= 300, `uploads are spaced (${server.appends[1].at - server.appends[0].at} ms)`);
  assert.equal(server.lease?.holder, "here", "the lease stays held");
  assert.equal(server.released, 0);
  await until(async () => (await binding()).leaseToken === server.lease.token, "the lease token to stay recorded, so a restart after a crash can release it");
  assert.equal(host.status, "sync: working");

  server.down = true;
  await host.step(msg("a3", "t2", "assistant", "echo: go"));
  await until(() => server.refused.includes("down POST /entries"), "the failed step upload");
  assert.equal(host.status, "sync: working", "a failed step upload is silent");
  assert.deepEqual(host.notes, []);
  server.down = false;

  host.idle = true;
  await host.emit("agent_settled", {});
  assert.deepEqual(ids(server.entries), ["u1", "a1", "u2", "a2", "t2", "a3"]);
  assert.equal(server.lease, null, "the turn end releases the lease");
  assert.equal(host.status, "sync: up to date");
  assert.deepEqual([(await binding()).lastEtag, (await binding()).leaseToken], [server.etag, undefined]);
});

test("a step upload refused as stale leaves the turn-end handling as it was", async () => {
  const { host, server, binding } = await device(first);
  await host.boot();
  await host.emit("input", { text: "go" });
  host.idle = false;
  server.write([msg("x1", "a1", "user", "written by a device that took over")]);

  await host.step(msg("u2", "a1", "user", "go"));
  await until(() => server.refused.length === 1, "the refused step upload");
  await host.step(msg("a2", "u2", "assistant", "echo: go"));
  await sleep(900); // longer than the time between step uploads: no second try

  host.idle = true;
  await host.emit("agent_settled", {});
  assert.deepEqual(server.refused, ["stale", "stale"], "one step upload, then the turn end");
  assert.equal(host.status, "sync: newer copy elsewhere; will refresh");
  const { lastEtag, syncedCount, leaseToken } = await binding();
  assert.deepEqual([lastEtag, syncedCount, leaseToken], ["e1", 2, undefined]);
  assert.deepEqual(ids(server.entries), ["u1", "a1", "x1"]);
});

test("a device following a conversation shows the steps another device uploads mid-turn and still refuses prompts", async () => {
  const { host, server } = await device(first);
  server.lease = { holder: "there", token: "theirs" };
  server.write([msg("u2", "a1", "user", "go"), msg("a2", "u2", "assistant", toolCall)]);
  host.thinking = true;
  await host.boot();
  const messages = () => ids(host.entries.filter((entry) => entry.type === "message"));

  await until(() => messages().length === 4, "the first pull");
  assert.deepEqual(messages(), ["u1", "a1", "u2", "a2"], "a copy that stops on a tool call is shown as it is");
  await until(() => host.widgets["pi-sync-remote"]?.[0]?.includes("Working on there…"), "the spinner after the re-open");
  assert.equal(host.status, "sync: in use on there");
  assert.ok(!host.statusLog.slice(host.statusLog.indexOf("sync: in use on there")).some((text) => text !== "sync: in use on there"), `the status stays: ${host.statusLog}`);

  assert.deepEqual(await host.emit("input", { text: "hi" }), { action: "handled" });
  assert.equal(host.editor, "hi", "the refused prompt goes back to the editor");
  assert.equal(server.lease.holder, "there");

  server.write([msg("t2", "a2", "toolResult", [{ type: "text", text: "done" }])]);
  await until(() => messages().length === 5 && host.opened === 3, "the next pull");
  assert.deepEqual(ids(host.entries), ["u1", "a1", "u2", "a2", "t2", "thinking-3"], "this device's settings entries do not pile up with each pull");
  // Navigating to a head that is a prompt would step back before it and put its text in this device's editor.
  assert.deepEqual(host.navigated, [], "the settings entry Pi adds on the head is not a moved head");
  assert.equal(readdirSync(dirname(host.file)).length, 1, "no copy is made");
  assert.deepEqual(host.notes.filter((note) => !/running on there/.test(note)), []);

  // A copy that is itself mid-turn (sent while the server was unreachable) is left alone.
  host.idle = false;
  server.write([msg("a3", "t2", "assistant", "echo: go")]);
  await sleep(1300); // two polls
  assert.equal(messages().length, 5);
});

test("following a running turn keeps this device's turns the server lacks as an unsynced copy", async () => {
  const mine = [msg("x1", "a1", "user", "mine"), msg("x2", "x1", "assistant", "echo: mine")];
  const { host, server } = await device([...first, ...mine], 2);
  server.lease = { holder: "there", token: "theirs" };
  server.write([msg("u2", "a1", "user", "go"), msg("a2", "u2", "assistant", toolCall)]);
  await host.boot();

  await until(() => host.entries.some((entry) => entry.id === "a2"), "the pull");
  assert.deepEqual(ids(host.entries), ["u1", "a1", "u2", "a2"]);
  const dir = dirname(host.file);
  const copies = readdirSync(dir).filter((name) => join(dir, name) !== host.file);
  assert.equal(copies.length, 1);
  const copy = readFileSync(join(dir, copies[0]), "utf8");
  assert.match(copy, /"id":"x1"[\s\S]*"id":"x2"[\s\S]*\(unsynced copy\)/);
  await until(() => host.notes.some((note) => /never synchronized were kept as/.test(note)), "the notice about the copy");
  await until(() => host.status === "sync: in use on there", "the status after the re-open");
});

test("a prompt typed while a catch-up re-opens the session is sent once it is done", async () => {
  const { host, server } = await device(first);
  server.write([msg("u2", "a1", "user", "go"), msg("a2", "u2", "assistant", "echo: go")]);
  server.slowRead = 300;
  await host.boot();

  await until(() => server.reads === 1, "the catch-up to start");
  assert.deepEqual(await host.emit("input", { text: "hi" }), { action: "handled" });
  assert.equal(server.lease, null, "the prompt waits instead of running in the session about to be replaced");
  await until(() => host.sent.length > 0, "the prompt to be sent again");
  assert.deepEqual(host.sent, ["hi"]);
  assert.deepEqual(ids(host.entries), ["u1", "a1", "u2", "a2"]);
});

test("a manual compaction started while a catch-up re-opens the session runs once it is done", async () => {
  const { host, server } = await device(first);
  server.write([msg("u2", "a1", "user", "go"), msg("a2", "u2", "assistant", "echo: go")]);
  server.slowRead = 300;
  await host.boot();

  await until(() => server.reads === 1, "the catch-up to start");
  assert.deepEqual(await host.emit("session_before_compact", { reason: "manual", customInstructions: "keep it short" }), { cancel: true });
  assert.equal(server.lease, null, "compaction waits instead of racing the session about to be replaced");
  await until(() => host.compacted.length > 0, "the compaction to rerun after the catch-up");
  assert.deepEqual(host.compacted, [{ customInstructions: "keep it short" }]);
  assert.deepEqual(ids(host.entries), ["u1", "a1", "u2", "a2"]);
});

test("a synchronized turn publishes its text to the relay for watching only, and nothing is detached", async () => {
  const { host, server, binding } = await device(first);
  await host.boot();
  assert.deepEqual(await host.emit("input", { text: "go" }), { action: "continue" });
  host.idle = false;
  await host.emit("agent_start", {});
  await until(() => server.relay.registered.length === 1, "the turn to register with the relay");
  assert.deepEqual(
    [server.relay.registered[0].sessionId, server.relay.registered[0].watchOnly, server.relay.registered[0].device, server.relay.registered[0].streaming],
    [host.id, true, "here", true],
  );
  await sleep(50); // the registration's answer
  await host.step(msg("u2", "a1", "user", "go"));
  await host.emit("message_start", { message: { role: "assistant" } });
  await host.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "echo: " } });
  await host.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "go" } });
  await host.emit("tool_execution_start", { toolCallId: "call-1", toolName: "bash", args: {} });
  await host.emit("tool_execution_end", { toolCallId: "call-1", toolName: "bash" });
  await host.step(msg("a2", "u2", "assistant", "echo: go"));
  host.idle = true;
  await host.emit("agent_settled", {});
  await until(() => server.relay.removed === 1, "the stream to end with the turn");
  assert.deepEqual(server.relay.events.map((event) => event.type), ["message_start", "text_delta", "text_delta", "tool_start", "tool_end", "message_end", "turn_end"]);
  assert.equal(server.relay.events[0].parentId, "u2", "a watcher can match the streamed message to the saved one");
  assert.equal(server.relay.events[1].parentId, "u2", "a watcher joining mid-message still knows the saved message id");
  assert.equal(server.relay.events.filter((event) => event.delta).map((event) => event.delta).join(""), "echo: go");

  assert.deepEqual(host.entries.filter((entry) => entry.type === "custom"), [], "no remote-control or detach entry is written");
  assert.equal((await binding()).state, "ready");
  assert.equal(host.status, "sync: up to date");
  assert.deepEqual(ids(server.entries), ["u1", "a1", "u2", "a2"], "the turn is uploaded as ever");
  assert.deepEqual(host.notes, []);
});

test("a device following a turn shows the text the other device is writing, across pulls, until the turn ends", async () => {
  const { host, server } = await device(first);
  server.lease = { holder: "there", token: "theirs" };
  await host.boot();
  await until(() => server.relay.watchers.length === 1, "the watcher to subscribe");
  const [watcher] = server.relay.watchers;
  const widget = () => (host.widgets["pi-sync-remote"] ?? []).join("\n");
  watcher.send({ type: "message_start", role: "assistant" });
  watcher.send({ type: "text_delta", delta: "first line\nsecond" });
  watcher.send({ type: "text_delta", delta: " line" });
  watcher.send({ type: "tool_start", name: "bash" });
  await until(() => /Working on there…\nfirst line\nsecond line\n→ bash$/.test(widget()), `the live text (${widget()})`);

  // A pulled step re-opens the session into a new extension instance; the text shown so far stays.
  server.write([msg("u2", "a1", "user", "go")]);
  await until(() => host.entries.some((entry) => entry.id === "u2"), "the pull");
  await until(() => /second line\n→ bash$/.test(widget()), "the live text after the re-open");
  assert.equal(server.relay.watchers.length, 1, "one subscription for the whole turn");
  watcher.send({ type: "tool_end", name: "bash" });
  watcher.send({ type: "message_start", role: "assistant" });
  await until(() => /second line$/.test(widget()), "the finished message stays until the next has text");
  watcher.send({ type: "text_delta", delta: "next" });
  await until(() => /Working on there…\nnext$/.test(widget()), "the next message's text");

  server.lease = null;
  await until(() => host.widgets["pi-sync-remote"] === undefined && watcher.closed, "the widget and the subscription to end with the turn");
});

test("a copy pi made of a synced session (opened by id from another folder) carries on the conversation", async () => {
  const { host, server, binding, dir } = await device(first);
  const copyId = "copy-1";
  const copy = join(dir, "elsewhere", `${copyId}.jsonl`);
  const header = { type: "session", version: 3, id: copyId, timestamp: T, cwd: join(dir, "elsewhere"), parentSession: host.file };
  mkdirSync(dirname(copy), { recursive: true });
  writeFileSync(copy, [header, ...first].map((line) => JSON.stringify(line)).join("\n") + "\n");
  const store = new BindingStore(join(dir, "agent"));
  const there = new Host(copyId, copy);
  await there.boot("resume");
  assert.equal(await binding(), undefined, "the original no longer holds the conversation");
  const adopted = await store.get(copyId);
  assert.deepEqual([adopted.canonicalSessionId, adopted.materializedFile], [host.id, copy]);
  assert.match(there.notes.join("\n"), /carries on the synced conversation/);

  await there.emit("input", { text: "more" });
  there.idle = false;
  await there.step(msg("u2", "a1", "user", "more"));
  await there.step(msg("a2", "u2", "assistant", "echo: more"));
  there.idle = true;
  await there.emit("agent_settled", {});
  await until(() => server.entries.length === 4, "the copy's turn to reach the server");
  assert.deepEqual(ids(server.entries), ["u1", "a1", "u2", "a2"]);

  const branch = join(dir, "elsewhere", "branch-1.jsonl");
  writeFileSync(branch, [{ ...header, id: "branch-1", parentSession: copy }, first[0]].map((line) => JSON.stringify(line)).join("\n") + "\n");
  const forked = new Host("branch-1", branch);
  await forked.boot("resume");
  assert.equal(await store.get("branch-1"), undefined, "a fork from an earlier message stays its own session");
});

test("a device asked for the conversation stops its turn after the current step and hands it over", async () => {
  const { host, server } = await device(first);
  await host.boot();
  await host.emit("input", { text: "go" });
  host.idle = false;
  await host.step(msg("u2", "a1", "user", "go"));
  await host.step(msg("a2", "u2", "assistant", toolCall));
  await host.emit("context", {});
  assert.equal(host.aborted, 0, "a turn nobody asked for goes on");

  server.lease.requestedBy = "there";
  await until(() => host.status === "sync: handing over to there after this step", "the request to arrive with a renewal");
  await host.step(msg("t2", "a2", "toolResult", [{ type: "text", text: "done" }]));
  await host.emit("context", {});
  assert.equal(host.aborted, 1, "the turn stops before its next model call");
  assert.match(host.notes.join("\n"), /there asked to continue this conversation/);

  host.idle = true;
  await host.emit("agent_settled", {});
  assert.equal(server.lease, null, "the conversation is released for the device that asked");
  assert.deepEqual(ids(server.entries), ["u1", "a1", "u2", "a2", "t2"], "with every step it finished");
  assert.equal(host.status, "sync: up to date");
});

test("a turn whose lease ran out while its device was away goes on only if nobody continued the conversation", async () => {
  const { host, server } = await device(first);
  await host.boot();
  await host.emit("input", { text: "go" });
  host.idle = false;
  await host.step(msg("u2", "a1", "user", "go"));
  await until(() => server.appends.length === 1, "the first step upload");

  // Asleep: no renewals reach the server, then the lease runs out. Nobody continued, so the turn carries on here.
  server.down = true;
  await sleep(1_100);
  await host.emit("context", {});
  assert.equal(host.aborted, 0, "an unreachable server never stops the turn");
  server.down = false;
  server.expire();
  assert.ok(server.interrupted, "the server reports the turn as interrupted");
  await sleep(600);
  await host.emit("context", {});
  assert.equal(host.aborted, 0);
  assert.equal(server.lease?.holder, "here", "the lease is taken again");
  assert.equal(server.interrupted, null, "so the turn is no longer interrupted");
  await host.step(msg("a2", "u2", "assistant", "echo: go", "stop"));
  await until(() => server.appends.length === 2, "steps to upload under the new lease");

  // Away again, and this time another device continued meanwhile: the turn stops here.
  server.expire();
  server.write([msg("x1", "a2", "user", "continued elsewhere")]);
  await sleep(600); // a renewal finds the lease gone
  await host.emit("context", {});
  assert.equal(host.aborted, 1);
  assert.equal(server.lease, null, "the lease taken to check is given back");
  assert.match(host.notes.join("\n"), /Another device continued this conversation while this device was away/);

  host.idle = true;
  await host.emit("agent_settled", {});
  assert.deepEqual(ids(server.entries), ["u1", "a1", "u2", "a2", "x1"], "nothing from here overwrites the other device's turn");
  assert.equal(host.status, "sync: taken over elsewhere");
});

test("a turn stops when another device holds the conversation after this device was away", async () => {
  const { host, server } = await device(first);
  await host.boot();
  await host.emit("input", { text: "go" });
  host.idle = false;
  server.lease = { holder: "there", token: "theirs", turn: true };
  await sleep(600);
  await host.emit("context", {});
  assert.equal(host.aborted, 1);
  assert.equal(server.lease.holder, "there");
  assert.match(host.notes.join("\n"), /there continued this conversation while this device was away/);
});

test("a prompt for a conversation running elsewhere can ask that device to hand it over, then runs here", async () => {
  const { host, server } = await device(first);
  server.lease = { holder: "there", token: "theirs", turn: true };
  await host.boot();
  host.answers.push((options) => options.find((option) => option.startsWith("Ask there")));
  const sent = host.emit("input", { text: "hi" });
  await until(() => server.lease?.requestedBy === "here", "the hand-over request");
  // The other device finishes its step, uploads it and lets go.
  server.write([msg("u2", "a1", "user", "go"), msg("a2", "u2", "assistant", toolCall)]);
  server.lease = null;
  assert.deepEqual(await sent, { action: "handled" }, "the prompt waits for the catch-up");
  await until(() => host.sent.includes("hi"), "the prompt to be sent after the catch-up");
  assert.deepEqual(ids(host.entries.filter((entry) => entry.type === "message")), ["u1", "a1", "u2", "a2"]);

  // A device that never answers can still be taken over, after asking.
  server.lease = { holder: "there", token: "theirs2", turn: true };
  host.answers.push((options) => options.find((option) => option.startsWith("Ask there")), true);
  assert.deepEqual(await host.emit("input", { text: "again" }), { action: "continue" });
  assert.equal(server.lease.holder, "here");
  assert.match(host.dialogs.at(-1), /there has not handed over/);
});

test("/sync continue picks up a turn that stopped on another device, and only catches up after a finished one", async () => {
  const { host, server } = await device(first);
  server.write([msg("u2", "a1", "user", "go"), msg("a2", "u2", "assistant", toolCall), msg("t2", "a2", "toolResult", [{ type: "text", text: "done" }])]);
  server.interrupted = { device: "there", at: T, startedAt: T };
  await host.boot();
  await until(() => host.entries.some((entry) => entry.id === "t2"), "the catch-up");
  await until(() => host.notes.some((note) => /stopped on there before it finished/.test(note)), "the notice");
  await until(() => host.status === "sync: stopped on there (/sync continue)", "the status");

  await host.commands.get("sync").handler("continue", host.ctx);
  assert.equal(host.sent.length, 1);
  assert.match(host.sent[0], /^\(pi-sync\) The previous turn stopped before it finished \(it was running on there\)/);
  assert.equal(host.notes.filter((note) => /stopped on there/.test(note)).length, 1, "the notice shows once");

  // Once the turn finished there is nothing to continue: /sync continue only brings the conversation here.
  server.interrupted = null;
  server.write([msg("a3", "t2", "assistant", "echo: done", "stop")]);
  await host.commands.get("sync").handler("continue", host.ctx);
  await until(() => host.entries.some((entry) => entry.id === "a3"), "the second catch-up");
  await until(() => host.notes.some((note) => /last turn had finished/.test(note)), "the finished notice");
  assert.equal(host.sent.length, 1);
});

test("/sync continue on a copy that is behind catches up first, then continues in the re-opened session", async () => {
  const { host, server } = await device(first);
  server.write([msg("u2", "a1", "user", "go"), msg("a2", "u2", "assistant", toolCall)]);
  server.interrupted = { device: "there", at: T, startedAt: T };
  host.idle = false; // keeps the background poll from catching up first
  await host.boot();
  await host.commands.get("sync").handler("continue", host.ctx);
  assert.deepEqual(ids(host.entries.filter((entry) => entry.type === "message")), ["u1", "a1", "u2", "a2"]);
  await until(() => host.sent.length === 1, "the continue prompt in the re-opened session");
  assert.match(host.sent[0], /\(it was running on there\)/);
});

test("a step upload whose answer was lost does not read as another device's turn after a sleep", async () => {
  const { host, server } = await device(first);
  await host.boot();
  await host.emit("input", { text: "go" });
  host.idle = false;
  server.loseReply = true;
  await host.step(msg("u2", "a1", "user", "go"));
  await until(() => server.appends.length === 1, "the upload the server kept");
  server.expire();
  await sleep(600);
  await host.emit("context", {});
  assert.equal(host.aborted, 0, "the server holds nothing this copy lacks");
  assert.equal(server.lease?.holder, "here");
  await host.step(msg("a2", "u2", "assistant", "echo: go", "stop"));
  host.idle = true;
  await host.emit("agent_settled", {});
  assert.deepEqual(ids(server.entries), ["u1", "a1", "u2", "a2"]);
  assert.equal(host.status, "sync: up to date");
});

test("a turn whose release did not get through releases its lease once the server answers", async () => {
  const { host, server, binding } = await device(first);
  await host.boot();
  await host.emit("input", { text: "go" });
  host.idle = false;
  await host.step(msg("u2", "a1", "user", "go"));
  await host.step(msg("a2", "u2", "assistant", "echo: go", "stop"));
  server.releaseDown = true;
  host.idle = true;
  await host.emit("agent_settled", {});
  assert.equal(server.lease?.holder, "here", "the release did not get through");
  assert.equal((await binding()).leaseToken, server.lease.token, "its token is kept");
  server.releaseDown = false;
  await until(async () => server.lease === null && (await binding()).leaseToken === undefined, "the poll to release it, before it could expire into an interrupted turn");
});

test("/sync continue interrupted (pi-web's automatic continuation) never asks another device to hand over", async () => {
  const { host, server } = await device(first);
  server.lease = { holder: "there", token: "theirs", turn: true };
  await host.boot();
  assert.deepEqual(await host.commands.get("sync").handler("continue interrupted", host.ctx), { outcome: "unchanged", sessionId: host.id });
  assert.equal(server.lease.requestedBy, undefined);
  server.lease = null;
  assert.deepEqual(await host.commands.get("sync").handler("continue interrupted", host.ctx), { outcome: "unchanged", sessionId: host.id }, "nothing stopped");
  assert.deepEqual(host.sent, []);
});
