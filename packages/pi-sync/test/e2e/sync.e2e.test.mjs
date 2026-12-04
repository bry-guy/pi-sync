// Real-Pi end-to-end checks: two isolated Pi homes in RPC mode, a real pi-syncd, and a fake LLM.
// Run with `PI_SYNC_E2E=1 npm run test:e2e` (needs `pi` and `go` on PATH).
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pi, sleep } from "./rpc.mjs";

const enabled = process.env.PI_SYNC_E2E === "1";
const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const SYNC_PORT = Number(process.env.PI_SYNC_E2E_PORT ?? 18180);
const LLM_PORT = SYNC_PORT + 1;
process.env.SYNC_URL = `http://127.0.0.1:${SYNC_PORT}`;
process.env.FAKE_LLM_PORT = String(LLM_PORT);

let root, daemonBin, daemon, llm, peers = [];

const git = (cwd, ...args) => { try { return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch (error) { if (args[0] === "config") return ""; throw error; } };

const startDaemon = async (dataDir, env = {}) => {
  daemon = spawn(daemonBin, [], { env: { ...process.env, PI_SYNC_LISTEN: `127.0.0.1:${SYNC_PORT}`, PI_SYNC_DATA_DIR: dataDir, PI_SYNC_TOKEN: "", ...env }, stdio: "ignore" });
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${process.env.SYNC_URL}/v1/health`)).ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error("pi-syncd did not start");
};
const stopDaemon = () => new Promise((resolve) => { if (!daemon || daemon.exitCode !== null) return resolve(); daemon.once("exit", resolve); daemon.kill(); });

let caseDir;
const peer = (name, sub = name.toLowerCase(), env = {}) => {
  const pi = new Pi(name, { cwd: join(caseDir, "git", sub), agentDir: join(caseDir, `agent${name}`), env });
  peers.push(pi);
  return pi;
};
const userTexts = async (pi) => (await pi.messages()).filter((m) => m.role === "user").map((m) => typeof m.content === "string" ? m.content : m.content.map((p) => p.text ?? "").join(""));
/** Polls `read` until it deep-equals `expected` or 20 s pass, returning the last value for the assertion. */
const eventually = async (read, expected) => {
  let value;
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; await sleep(250)) {
    value = await read();
    if (JSON.stringify(value) === JSON.stringify(expected)) break;
  }
  return value;
};
const sessionFiles = (name) => {
  const dir = join(caseDir, `agent${name}`, "sessions");
  try {
    return readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith(".jsonl"));
  } catch {
    return [];
  }
};
const ready = (pi) => pi.waitEvent(() => false, 2500).catch(() => undefined);

before(async () => {
  if (!enabled) return;
  root = mkdtempSync(join(tmpdir(), "pi-sync-e2e-"));
  daemonBin = join(root, "pi-syncd");
  execFileSync("go", ["build", "-o", daemonBin, "./cmd/pi-syncd"], { cwd: repoRoot });
  llm = spawn(process.execPath, [fileURLToPath(new URL("./fake-llm.mjs", import.meta.url))], { env: { ...process.env }, stdio: "ignore" });
});

beforeEach(async () => {
  if (!enabled) return;
  for (const p of peers) await p.stop();
  peers = [];
  await stopDaemon();
  caseDir = mkdtempSync(join(root, "case-"));
  const g = join(caseDir, "git");
  execFileSync("mkdir", ["-p", g]);
  git(g, "init", "-q", "--bare", "origin.git");
  git(g, "clone", "-q", "origin.git", "a");
  git(join(g, "a"), "-c", "user.email=e@x", "-c", "user.name=e", "commit", "-q", "--allow-empty", "-m", "init");
  git(join(g, "a"), "push", "-q", "-u", "origin", "HEAD:main");
  git(g, "clone", "-q", "origin.git", "b");
  await startDaemon(join(caseDir, "data"));
});

after(async () => {
  if (!enabled) return;
  for (const p of peers) await p.stop();
  await stopDaemon();
  llm?.kill();
  rmSync(root, { recursive: true, force: true });
});

const opts = { skip: !enabled && "set PI_SYNC_E2E=1 to run real-Pi end-to-end checks" };

/** A attaches, B opens it through the picker. */
const handoff = async () => {
  const A = peer("A"), B = peer("B");
  await ready(A);
  await A.prompt("one");
  await A.prompt("/sync attach");
  await ready(B);
  B.answers.push((options) => options[0]);
  await B.prompt("/sync");
  await sleep(300);
  return { A, B };
};

test("switching devices and typing immediately catches up and sends the prompt", { ...opts, timeout: 90_000 }, async () => {
  const { A, B } = await handoff();
  assert.deepEqual(await userTexts(B), ["one"]);
  await B.prompt("two");
  assert.equal(await A.prompt("three"), "handled"); // replayed after catching up
  assert.deepEqual(await userTexts(A), ["one", "two", "three"]);
  await B.prompt("four");
  assert.deepEqual(await userTexts(B), ["one", "two", "three", "four"]);
  assert.equal(sessionFiles("A").length, 1);
  assert.equal(sessionFiles("B").length, 1);
});

test("an idle device follows remote turns in the background", { ...opts, timeout: 90_000 }, async () => {
  const { A, B } = await handoff();
  await B.prompt("two");
  await sleep(2500);
  assert.deepEqual(await userTexts(A), ["one", "two"]);
  assert.equal(sessionFiles("A").length, 1);
});

test("simultaneous use is blocked with the prompt restored, then works once the other device is done", { ...opts, timeout: 90_000 }, async () => {
  const { A, B } = await handoff();
  const running = A.prompt("sleep2500 long");
  await sleep(600);
  assert.equal(await B.prompt("during"), "handled");
  assert.match(B.notes.at(-1), /running on A/);
  assert.equal(B.editorText, "during");
  await running;
  await B.prompt("after");
  assert.deepEqual(await userTexts(B), ["one", "sleep2500 long", "after"]);
});

test("a device following a conversation sees a running turn's finished steps before the turn ends", { ...opts, timeout: 90_000 }, async () => {
  const { A, B } = await handoff();
  const settled = () => A.events.filter((event) => event.type === "agent_settled").length;
  const before = settled();
  const running = A.prompt("bashtool:sleep 8;");
  // A uploads its prompt and the tool call while the tool still runs; B pulls them under A's lease.
  assert.deepEqual(await eventually(() => userTexts(B), ["one", "bashtool:sleep 8;"]), ["one", "bashtool:sleep 8;"]);
  assert.equal(settled(), before, "A's turn is still running");
  assert.equal(await eventually(() => B.status["pi-sync"], "sync: in use on A"), "sync: in use on A");
  assert.equal(await B.prompt("during"), "handled");
  assert.match(B.notes.at(-1), /running on A/);
  await running;
  assert.equal(await eventually(async () => (await B.texts()).at(-1), "assistant:echo: bashtool:sleep 8;"), "assistant:echo: bashtool:sleep 8;");
  assert.equal(await eventually(() => B.status["pi-sync"], "sync: up to date"), "sync: up to date");
  assert.equal(sessionFiles("A").length, 1);
  assert.equal(sessionFiles("B").length, 1);
});

test("an idle device shows when another device is working, and clears it once the reply arrives", { ...opts, timeout: 90_000 }, async () => {
  const { A, B } = await handoff();
  const running = A.prompt("sleep4000 remote work");
  assert.equal(await eventually(() => (B.widgetLog ?? []).some(([key, lines]) => key === "pi-sync-remote" && JSON.stringify(lines ?? "").includes("Working on A")), true), true);
  await running;
  assert.equal(await eventually(async () => (await userTexts(B)).includes("sleep4000 remote work"), true), true);
  assert.equal(await eventually(() => B.widgets?.["pi-sync-remote"] ?? null, null), null);
});

test("with a slow heartbeat, an idle device still sees remote work and its reply within seconds", { ...opts, timeout: 90_000 }, async () => {
  const A = peer("A"), B = peer("B", "b", { PI_SYNC_HEARTBEAT_MS: "30000" });
  await ready(A);
  await A.prompt("one");
  await A.prompt("/sync attach");
  await ready(B);
  B.answers.push((options) => options[0]);
  await B.prompt("/sync");
  await sleep(1500);
  const started = Date.now();
  const running = A.prompt("sleep3000 quick");
  assert.equal(await eventually(() => (B.widgetLog ?? []).some(([key, lines]) => key === "pi-sync-remote" && JSON.stringify(lines ?? "").includes("Working on A")), true), true);
  assert.ok(Date.now() - started < 3000, `spinner took ${Date.now() - started} ms`);
  await running;
  const done = Date.now();
  assert.equal(await eventually(async () => (await userTexts(B)).includes("sleep3000 quick"), true), true);
  assert.ok(Date.now() - done < 5000, `reply took ${Date.now() - done} ms`);
});

test("a device can take over from one that is stuck mid-turn; the stuck reply is kept as a copy", { ...opts, timeout: 120_000 }, async () => {
  const { A, B } = await handoff();
  const running = A.prompt("sleep6000 stuck");
  await sleep(800);
  B.answers.push((options) => options.find((option) => option.startsWith("Take it over now")));
  await B.prompt("took over");
  // A uploaded its prompt before it got stuck, so the shared conversation has it; its reply never made it.
  assert.deepEqual(await userTexts(B), ["one", "sleep6000 stuck", "took over"]);
  await running;
  await sleep(4000); // A's upload is refused; its next background check catches up and keeps the reply aside
  assert.deepEqual(await userTexts(A), ["one", "sleep6000 stuck", "took over"]);
  assert.equal(sessionFiles("A").length, 2, "A's stuck reply is saved as a separate copy");
  assert.ok(A.notes.some((note) => /took over/.test(note)));
  assert.ok(A.notes.some((note) => /“sleep6000 stuck.*\(unsynced copy\)”.*\/resume/.test(note) || /\(unsynced copy\)”. Open it with \/resume/.test(note)), "the copy is named and findable");
  await A.prompt("back on A");
  await sleep(2500);
  assert.deepEqual(await userTexts(B), ["one", "sleep6000 stuck", "took over", "back on A"]);
});

test("a device can ask the one running the conversation to hand it over; that one stops after its current step", { ...opts, timeout: 120_000 }, async () => {
  const { A, B } = await handoff();
  const running = A.prompt("bashtool:sleep 4;");
  assert.deepEqual(await eventually(() => userTexts(B), ["one", "bashtool:sleep 4;"]), ["one", "bashtool:sleep 4;"]);
  B.answers.push((options) => options.find((option) => option.startsWith("Ask A")));
  assert.equal(await B.prompt("mine"), "handled");
  await running;
  assert.ok(A.notes.some((note) => /B asked to continue this conversation/.test(note)), A.notes.join("\n"));
  assert.ok(!(await A.texts()).includes("assistant:echo: bashtool:sleep 4;"), "A stopped before its next model call");
  assert.deepEqual(await eventually(() => userTexts(B), ["one", "bashtool:sleep 4;", "mine"]), ["one", "bashtool:sleep 4;", "mine"]);
  assert.equal((await B.texts()).at(-1), "assistant:echo: mine");
  assert.deepEqual(await eventually(() => userTexts(A), ["one", "bashtool:sleep 4;", "mine"]), ["one", "bashtool:sleep 4;", "mine"]);
  assert.equal(sessionFiles("A").length, 1, "a clean hand-over leaves no copy");
  assert.equal(sessionFiles("B").length, 1);
});

test("a turn on a device that went to sleep is continued on another; the sleeper stops when it wakes", { ...opts, timeout: 120_000 }, async () => {
  await stopDaemon();
  await startDaemon(join(caseDir, "data"), { PI_SYNC_LEASE_SECONDS: "3" });
  const { A, B } = await handoff();
  const running = A.prompt("bashtool:sleep 2;");
  assert.deepEqual(await eventually(() => userTexts(B), ["one", "bashtool:sleep 2;"]), ["one", "bashtool:sleep 2;"]);
  A.proc.kill("SIGSTOP"); // asleep: no heartbeat, no upload
  assert.equal(await eventually(() => B.notes.some((note) => /stopped on A before it finished/.test(note)), true), true, B.notes.join("\n"));
  await B.prompt("/sync continue");
  const continued = await eventually(async () => (await userTexts(B)).length, 3);
  assert.equal(continued, 3);
  assert.match((await userTexts(B))[2], /^\(pi-sync\) The previous turn stopped before it finished \(it was running on A\)/);
  assert.match(await eventually(async () => (await B.texts()).at(-1).slice(0, 25), "assistant:echo: (pi-sync)"), /^assistant:echo: \(pi-sync\)/);

  A.proc.kill("SIGCONT"); // awake: its tool finished meanwhile, and the next step finds the conversation moved on
  await running;
  assert.ok(A.notes.some((note) => /continued this conversation while this device was away/.test(note)), A.notes.join("\n"));
  assert.ok(!(await A.texts()).includes("assistant:echo: bashtool:sleep 2;"), "A made no further model call");
  assert.deepEqual(await eventually(() => userTexts(A), await userTexts(B)), await userTexts(B), "A follows the conversation as B continued it");
  assert.equal(await eventually(() => sessionFiles("A").length, 2), 2, "what A did after it fell asleep is kept as a copy");
});

test("idle model/thinking changes never wedge synchronization", { ...opts, timeout: 90_000 }, async () => {
  const { A, B } = await handoff();
  await A.cmd({ type: "set_thinking_level", level: "high" });
  await A.cmd({ type: "set_session_name", name: "renamed on A" });
  await B.prompt("two");
  await A.prompt("three");
  assert.deepEqual(await userTexts(A), ["one", "two", "three"]);
  assert.equal((await A.state()).sessionName, "renamed on A", "idle local changes are carried, not dropped");
  await B.prompt("four");
  assert.deepEqual(await userTexts(B), ["one", "two", "three", "four"]);
  assert.equal((await B.state()).sessionName, "renamed on A");
  assert.equal(sessionFiles("A").length, 1, "no spurious unsynced copy");
});

test("a turn whose upload was lost to a server outage uploads once the server is back", { ...opts, timeout: 120_000 }, async () => {
  const { A, B } = await handoff();
  await stopDaemon();
  await A.prompt("offline-ish"); // lease held at input? no: acquisition fails, so prompt is refused
  assert.match(A.notes.at(-1), /unreachable/);
  assert.equal(A.editorText, "offline-ish");
  await startDaemon(join(caseDir, "data"));

  // Lose the upload: the turn starts with the lease, the server dies before settle.
  const turn = A.prompt("sleep1500 lost upload");
  await sleep(500);
  await stopDaemon();
  await turn;
  await startDaemon(join(caseDir, "data"));
  // Nobody else moved on, so A's background retry must upload the lost turn before B continues.
  await sleep(2500);
  await B.prompt("b moved on");
  await A.prompt("a again");
  const expected = ["one", "sleep1500 lost upload", "b moved on", "a again"];
  // A catches up and replays "a again"; under load that outlasts the prompt call, so wait for it rather than sample once.
  assert.deepEqual(await eventually(() => userTexts(A), expected), expected);
  assert.deepEqual(await eventually(() => userTexts(B), expected), expected);
  assert.equal(sessionFiles("A").length, 1, "the lost turn is uploaded, not saved aside");
});

test("a server restart mid-turn is not reported as a take-over, and the turn still uploads", { ...opts, timeout: 120_000 }, async () => {
  const { A, B } = await handoff();
  const turn = A.prompt("sleep2500 across restart");
  await sleep(700);
  await stopDaemon();
  await startDaemon(join(caseDir, "data")); // leases live in memory, so A's token is gone
  await turn;
  await sleep(500);
  assert.ok(!A.notes.some((note) => /took over/.test(note)), `no take-over warning: ${JSON.stringify(A.notes)}`);
  const expected = ["one", "sleep2500 across restart"];
  assert.deepEqual(await eventually(() => userTexts(B), expected), expected);
  assert.equal(sessionFiles("A").length, 1, "no separate copy");
});

test("a crashed mid-turn device does not hold the conversation after restart", { ...opts, timeout: 120_000 }, async () => {
  const { A, B } = await handoff();
  A.prompt("sleep5000 crash").catch(() => undefined);
  await sleep(700);
  await A.stop("SIGKILL");
  const A3 = new Pi("A", { cwd: join(caseDir, "git", "a"), agentDir: join(caseDir, "agentA"), args: ["-c"] });
  peers.push(A3);
  await ready(A3);
  await B.prompt("b after crash");
  assert.deepEqual((await userTexts(B)).at(-1), "b after crash");
});

test("a conversation started on an unpushed branch keeps syncing after push", { ...opts, timeout: 90_000 }, async () => {
  const a = join(caseDir, "git", "a");
  git(a, "checkout", "-q", "-b", "feature");
  const A = peer("A");
  await ready(A);
  await A.prompt("on feature");
  await A.prompt("/sync attach");
  git(a, "push", "-q", "-u", "origin", "feature");
  await A.prompt("after push");
  const B = peer("B");
  await ready(B);
  B.answers.push((options) => options[0]);
  await B.prompt("/sync");
  await sleep(300);
  assert.deepEqual(await userTexts(B), ["on feature", "after push"]);
});

test("picking a conversation this device already has reuses its file", { ...opts, timeout: 90_000 }, async () => {
  const { B } = await handoff();
  await B.prompt("two");
  await B.cmd({ type: "new_session" });
  B.answers.push((options) => options.find((o) => o.includes("on this device")));
  await B.prompt("/sync");
  await sleep(300);
  assert.deepEqual(await userTexts(B), ["one", "two"]);
  assert.equal(sessionFiles("B").length, 1);
  const state = await B.state();
  assert.ok(statSync(state.sessionFile));
});

test("manual compaction syncs like a turn", { ...opts, timeout: 90_000 }, async () => {
  const { A, B } = await handoff();
  await B.prompt("two");
  const compacted = await A.cmd({ type: "compact" });
  if (process.env.PI_SYNC_E2E_VERBOSE) console.log("compact", JSON.stringify(compacted));
  // If A was behind, the attempt is cancelled, A catches up, and compaction reruns by itself.
  if (!compacted.success) assert.ok(A.notes.some((note) => /then compacting/.test(note)), JSON.stringify(compacted));
  const hasCompactionAfterTwo = async () => {
    const aEntries = (await A.cmd({ type: "get_entries" })).data.entries;
    const at = (predicate) => aEntries.findIndex(predicate);
    return at((entry) => entry.type === "compaction") > at((entry) => JSON.stringify(entry.message?.content ?? "").includes("two"));
  };
  assert.equal(await eventually(hasCompactionAfterTwo, true), true, "A compacted after catching up with B's turn");
  const bHasCompaction = async () => (await B.cmd({ type: "get_entries" })).data.entries.some((entry) => entry.type === "compaction");
  assert.equal(await eventually(bHasCompaction, true), true, "B received the compaction");
  await B.prompt("three");
  assert.equal((await userTexts(B)).at(-1), "three");
});

test("a server that lost the conversation is repaired with /sync attach", { ...opts, timeout: 90_000 }, async () => {
  const { A, B } = await handoff();
  const sessionsDir = join(caseDir, "data", "sessions");
  for (const file of readdirSync(sessionsDir)) rmSync(join(sessionsDir, file));
  assert.equal(await A.prompt("lost"), "handled");
  assert.match(A.notes.at(-1), /\/sync attach/);
  await A.prompt("/sync attach");
  await A.prompt("restored");
  await B.prompt("b continues");
  assert.deepEqual(await userTexts(B), ["one", "restored", "b continues"]);
});

test("detach then attach adopts the server copy without duplicates", { ...opts, timeout: 90_000 }, async () => {
  const { A, B } = await handoff();
  await A.prompt("/sync detach");
  await B.prompt("two");
  await A.prompt("/sync attach");
  await sleep(500);
  assert.deepEqual(await userTexts(A), ["one", "two"]);
  await A.prompt("three");
  await sleep(2500);
  assert.deepEqual(await userTexts(B), ["one", "two", "three"]);
});

const fileLines = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
/** The ids the server holds for `sessionId`, in order, read page by page. */
const serverIds = async (sessionId) => {
  const ids = [];
  for (;;) {
    const page = await (await fetch(`${process.env.SYNC_URL}/v1/sessions/${sessionId}/entries?from=${ids.length}`)).json();
    ids.push(...page.session.entries.map((entry) => entry.id));
    if (page.complete) return ids;
  }
};

test("re-attaching a copy that is only ahead uploads its new turns instead of forking", { ...opts, timeout: 120_000 }, async () => {
  const A = peer("A");
  await ready(A);
  await A.prompt("one");
  await A.prompt("/sync attach");
  await A.prompt("two");
  await A.prompt("/sync detach");
  await A.prompt("three");
  await A.prompt("four");
  const { sessionFile, sessionId } = await A.state();
  const before = readFileSync(sessionFile, "utf8");
  await A.prompt("/sync attach");
  assert.ok(A.notes.some((note) => /uploaded 2 turns/.test(note)), JSON.stringify(A.notes));
  const after = readFileSync(sessionFile, "utf8");
  assert.ok(after.startsWith(before), "the file is not rewritten");
  assert.ok(after.slice(before.length).split("\n").filter(Boolean).every((line) => JSON.parse(line).customType === "pi-sync-link"), "only link entries are appended");
  assert.equal(sessionFiles("A").length, 1, "no unsynced copy");
  assert.deepEqual(await serverIds(sessionId), fileLines(sessionFile).slice(1).map((entry) => entry.id), "the server holds every entry in order");

  const B = peer("B");
  await ready(B);
  B.answers.push((options) => options[0]);
  await B.prompt("/sync");
  await sleep(300);
  assert.deepEqual(await userTexts(B), ["one", "two", "three", "four"]);
  await A.prompt("five");
  await sleep(2500);
  assert.deepEqual(await userTexts(B), ["one", "two", "three", "four", "five"]);
});

test("re-attaching after both sides moved on still keeps this device's turns as a copy", { ...opts, timeout: 90_000 }, async () => {
  const { A, B } = await handoff();
  await A.prompt("/sync detach");
  await A.prompt("a alone");
  await B.prompt("b moved on");
  await A.prompt("/sync attach");
  await sleep(500);
  assert.deepEqual(await userTexts(A), ["one", "b moved on"]);
  assert.equal(sessionFiles("A").length, 2, "A's detached turn is saved as a separate copy");
  assert.ok(A.notes.some((note) => /\(unsynced copy\)/.test(note)), JSON.stringify(A.notes));
});

test("re-attaching with a tail too large for one request uploads it in batches", { ...opts, timeout: 300_000 }, async () => {
  const A = peer("A");
  await ready(A);
  await A.prompt("one");
  await A.prompt("/sync attach");
  await A.prompt("/sync detach");
  const { sessionFile, sessionId } = await A.state();
  await A.stop();
  peers.splice(peers.indexOf(A), 1);
  // Over the 64 MB request limit, so only batched appends can carry it.
  let parent = fileLines(sessionFile).at(-1).id;
  const pad = "o".repeat(40_000);
  const tail = [];
  for (let i = 0; i < 1700; i++) {
    const id = `om${String(i).padStart(6, "0")}`;
    tail.push(JSON.stringify({ type: "custom", customType: "om.observations.recorded", data: { text: pad, i }, id, parentId: parent, timestamp: "2026-10-01T00:00:01.000Z" }));
    parent = id;
  }
  writeFileSync(sessionFile, `${readFileSync(sessionFile, "utf8")}${tail.join("\n")}\n`);
  const A2 = new Pi("A", { cwd: join(caseDir, "git", "a"), agentDir: join(caseDir, "agentA"), args: ["--session", sessionFile] });
  peers.push(A2);
  await ready(A2);
  await A2.prompt("two");
  await A2.prompt("/sync attach");
  assert.ok(A2.notes.some((note) => /uploaded 1 turn \(/.test(note)), JSON.stringify(A2.notes));
  assert.equal(sessionFiles("A").length, 1, "no unsynced copy");
  assert.deepEqual(await serverIds(sessionId), fileLines(sessionFile).slice(1).map((entry) => entry.id), "the server holds every entry in order");
});

/**
 * A proxy in front of pi-syncd that counts appends. `onAppend(n)` decides the n-th one: "fail" answers 503 without
 * forwarding; "lose" forwards it and then drops the connection, so the server stores it but the client never hears.
 */
const startProxy = async (onAppend = () => undefined) => {
  const appends = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      let action;
      if (req.method === "POST" && /\/entries$/.test(req.url.split("?")[0])) {
        const parsed = JSON.parse(body.toString());
        appends.push({ baseCount: parsed.baseCount, count: parsed.entries.length });
        action = onAppend(appends.length);
      }
      if (action === "fail") {
        res.writeHead(503, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: { code: "unavailable", message: "injected failure" } }));
      }
      const headers = { ...req.headers };
      delete headers.host;
      delete headers["content-length"];
      try {
        const upstream = await fetch(`${process.env.SYNC_URL}${req.url}`, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : body });
        const payload = Buffer.from(await upstream.arrayBuffer());
        if (action === "lose") return req.socket.destroy();
        const out = Object.fromEntries([...upstream.headers].filter(([key]) => !["content-encoding", "content-length", "transfer-encoding", "connection"].includes(key)));
        res.writeHead(upstream.status, out);
        res.end(payload);
      } catch {
        req.socket.destroy();
      }
    });
  });
  await new Promise((resolve) => server.listen(SYNC_PORT + 2, "127.0.0.1", resolve));
  const close = () => { server.closeAllConnections(); server.close(); };
  proxies.push(close);
  return { url: `http://127.0.0.1:${SYNC_PORT + 2}`, appends, close };
};
let proxies = [];
beforeEach(() => { for (const close of proxies) close(); proxies = []; });
after(() => { for (const close of proxies) close(); });
const bindingOf = (name, sessionId) => JSON.parse(readFileSync(join(caseDir, `agent${name}`, "sync-bindings.json"), "utf8")).bindings.find((item) => item.nativeSessionId === sessionId);
const onlyLinksAdded = (before, after) => after.startsWith(before) && after.slice(before.length).split("\n").filter(Boolean).every((line) => JSON.parse(line).customType === "pi-sync-link");

test("re-attaching a copy with no new turns binds without a copy or a rewrite", { ...opts, timeout: 90_000 }, async () => {
  const A = peer("A");
  await ready(A);
  await A.prompt("one");
  await A.prompt("/sync attach");
  await A.prompt("two");
  await A.prompt("/sync detach");
  const { sessionFile, sessionId } = await A.state();
  const before = readFileSync(sessionFile, "utf8");
  await A.prompt("/sync attach");
  assert.equal(A.notes.at(-1), "Conversation synchronized again.");
  assert.ok(onlyLinksAdded(before, readFileSync(sessionFile, "utf8")), "only link entries are appended");
  assert.equal(sessionFiles("A").length, 1, "no unsynced copy");
  assert.ok(bindingOf("A", sessionId), "bound");
  assert.deepEqual(await serverIds(sessionId), fileLines(sessionFile).slice(1).map((entry) => entry.id));
});

test("a re-attach upload that fails between batches keeps the first batch and sends only the rest next time", { ...opts, timeout: 180_000 }, async () => {
  let failSecond = false;
  const proxy = await startProxy((n) => (failSecond && n === 2 ? "fail" : undefined));
  const env = { PI_SYNC_SERVER_URL: proxy.url };
  const A = peer("A", "a", env);
  await ready(A);
  await A.prompt("one");
  await A.prompt("/sync attach");
  await A.prompt("/sync detach");
  const { sessionFile, sessionId } = await A.state();
  await A.stop();
  peers.splice(peers.indexOf(A), 1);
  // About 12 MB: two 8 MB appends.
  let parent = fileLines(sessionFile).at(-1).id;
  const pad = "o".repeat(40_000);
  const tail = [];
  for (let i = 0; i < 300; i++) {
    const id = `om${String(i).padStart(6, "0")}`;
    tail.push(JSON.stringify({ type: "custom", customType: "om.observations.recorded", data: { text: pad, i }, id, parentId: parent, timestamp: "2026-10-01T00:00:01.000Z" }));
    parent = id;
  }
  writeFileSync(sessionFile, `${readFileSync(sessionFile, "utf8")}${tail.join("\n")}\n`);
  const A2 = new Pi("A", { cwd: join(caseDir, "git", "a"), agentDir: join(caseDir, "agentA"), args: ["--session", sessionFile], env });
  peers.push(A2);
  await ready(A2);
  await A2.prompt("two");
  proxy.appends.length = 0;
  failSecond = true;
  await A2.prompt("/sync attach");
  failSecond = false;
  const [first] = proxy.appends;
  assert.equal(proxy.appends.length, 2, JSON.stringify(proxy.appends));
  const total = fileLines(sessionFile).length - 1 - first.baseCount;
  assert.match(A2.notes.at(-1), new RegExp(`${first.count} of ${total} entries are uploaded, the rest will be sent on the next check`));
  assert.equal(A2.status["pi-sync"], "sync: upload pending");
  const synced = first.baseCount + first.count;
  assert.equal(bindingOf("A", sessionId).syncedCount, synced, "the binding records the first batch");
  assert.deepEqual(await serverIds(sessionId), fileLines(sessionFile).slice(1, 1 + synced).map((entry) => entry.id));

  await A2.prompt("/sync refresh");
  assert.equal(proxy.appends[2]?.baseCount, synced, `the next check starts after the first batch: ${JSON.stringify(proxy.appends)}`);
  assert.equal(A2.status["pi-sync"], "sync: up to date");
  assert.deepEqual(await serverIds(sessionId), fileLines(sessionFile).slice(1).map((entry) => entry.id), "every entry once, in order");
  assert.equal(sessionFiles("A").length, 1, "no unsynced copy");
  assert.ok(!A2.notes.some((note) => /unsynced copy/.test(note)), JSON.stringify(A2.notes));
});

test("an append the server stored but whose reply was lost is neither forked nor duplicated", { ...opts, timeout: 120_000 }, async () => {
  let lose = false;
  const proxy = await startProxy(() => {
    if (!lose) return undefined;
    lose = false;
    return "lose";
  });
  const A = peer("A", "a", { PI_SYNC_SERVER_URL: proxy.url });
  await ready(A);
  await A.prompt("one");
  await A.prompt("/sync attach");
  await A.prompt("two");
  lose = true;
  await A.prompt("three");
  await sleep(500);
  assert.equal(lose, false, "an append was lost");
  await A.prompt("four");
  await A.prompt("five");
  const { sessionFile, sessionId } = await A.state();
  const expected = fileLines(sessionFile).slice(1).map((entry) => entry.id);
  assert.deepEqual(await eventually(() => serverIds(sessionId), expected), expected, "every entry once, in order");
  assert.equal(sessionFiles("A").length, 1, "no unsynced copy");
  assert.ok(!A.notes.some((note) => /unsynced copy/.test(note)), JSON.stringify(A.notes));
  assert.deepEqual(await userTexts(A), ["one", "two", "three", "four", "five"]);
});

test("an idle copy follows a head another device moved without adding entries, without a rewrite", { ...opts, timeout: 90_000 }, async () => {
  const A = peer("A");
  await ready(A);
  await A.prompt("one");
  await A.prompt("/sync attach");
  await A.prompt("two");
  const { sessionFile, sessionId } = await A.state();
  await sleep(500);
  const before = readFileSync(sessionFile, "utf8");
  // Another device runs /tree back to the first reply: a header-only append under its own lease.
  const reply = fileLines(sessionFile).find((entry) => entry.type === "message" && entry.message.role === "assistant");
  const leased = await (await fetch(`${process.env.SYNC_URL}/v1/sessions/${sessionId}/lease?entries=none`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ holder: "other" }) })).json();
  const count = (await serverIds(sessionId)).length;
  const moved = await fetch(`${process.env.SYNC_URL}/v1/sessions/${sessionId}/entries`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Pi-Sync-Lease": leased.lease.token, "If-Match": leased.etag },
    body: JSON.stringify({ baseCount: count, entries: [], headEntryId: reply.id, title: "t" }),
  });
  assert.equal(moved.status, 200, await moved.clone().text());
  await fetch(`${process.env.SYNC_URL}/v1/sessions/${sessionId}/lease`, { method: "DELETE", headers: { "X-Pi-Sync-Lease": leased.lease.token } });
  await A.prompt("/sync refresh");
  assert.deepEqual(await eventually(() => userTexts(A), ["one"]), ["one"]);
  assert.ok(onlyLinksAdded(before, readFileSync(sessionFile, "utf8")), "the file is not rewritten");
  assert.equal(sessionFiles("A").length, 1, "no unsynced copy");
});

test("resuming an older copy of the file catches up instead of rolling the conversation back", { ...opts, timeout: 90_000 }, async () => {
  const { A, B } = await handoff();
  const { copyFileSync } = await import("node:fs");
  const file = (await A.state()).sessionFile;
  copyFileSync(file, `${file}.old`);
  await B.prompt("two");
  await sleep(2500);
  await A.stop();
  copyFileSync(`${file}.old`, file); // A's file is now behind the canonical copy
  rmSync(`${file}.old`);
  const A2 = new Pi("A", { cwd: join(caseDir, "git", "a"), agentDir: join(caseDir, "agentA"), args: ["-c"] });
  peers.push(A2);
  await sleep(3000);
  await A2.prompt("three");
  assert.deepEqual(await userTexts(A2), ["one", "two", "three"]);
  await sleep(2500);
  assert.deepEqual(await userTexts(B), ["one", "two", "three"]);
});

const waitFor = async (check, ms = 15_000) => {
  for (let i = 0; i < ms / 250; i++) { if (check()) return true; await sleep(250); }
  return check();
};
const readOr = (path) => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };

test("code follows the conversation: automatically onto a clean, latest main; after asking over local work; between turns", { ...opts, timeout: 180_000 }, async () => {
  const { A, B } = await handoff();
  const a = join(caseDir, "git", "a"), b = join(caseDir, "git", "b"), origin = join(caseDir, "git", "origin.git");
  git(a, "checkout", "-q", "-b", "feat");
  writeFileSync(join(a, "committed.txt"), "local commit\n");
  git(a, "add", "committed.txt");
  git(a, "-c", "user.email=e@x", "-c", "user.name=e", "commit", "-q", "-m", "unpushed");
  writeFileSync(join(a, "new.txt"), "untracked work\n");
  writeFileSync(join(a, ".gitignore"), "secret.env\n");
  writeFileSync(join(a, "secret.env"), "TOKEN=1\n");
  A.answers.push(true); // share uncommitted code for this repository
  await A.prompt("two");
  assert.match(git(a, "status", "--porcelain"), /\?\? new\.txt/, "A's own index and worktree are untouched");
  assert.ok(await waitFor(() => /refs\/pi-sync\//.test(git(origin, "for-each-ref", "refs/pi-sync/"))), "the snapshot is on a hidden ref, not a branch");

  // B sits on a clean, latest main: it follows without asking.
  assert.ok(await waitFor(() => readOr(join(b, "new.txt")) === "untracked work\n"), `B got the code: ${JSON.stringify(B.notes)}`);
  assert.equal(git(b, "symbolic-ref", "--short", "HEAD"), "feat");
  assert.equal(git(b, "rev-parse", "HEAD"), git(a, "rev-parse", "HEAD"));
  assert.match(git(b, "status", "--porcelain"), /\?\? new\.txt/, "restored work stays uncommitted");
  assert.throws(() => statSync(join(b, "secret.env")), "ignored files are never shared");

  // B has its own uncommitted work: it is asked, and its work is stashed, not lost.
  writeFileSync(join(b, "scratch.txt"), "mine\n");
  writeFileSync(join(a, "new.txt"), "more work\n");
  B.answers.push(true);
  await A.prompt("three");
  assert.ok(await waitFor(() => readOr(join(b, "new.txt")) === "more work\n"), `B updated after asking: ${JSON.stringify(B.notes)}`);
  assert.equal(B.answers.length, 0, "B was asked");
  assert.match(git(b, "stash", "list"), /pi-sync: local changes/);
  assert.equal(readOr(join(b, "scratch.txt")), undefined);

  // Hand edits between turns travel too (B fetches on its next turn or /sync code), and replace the previous snapshot on B without asking.
  writeFileSync(join(a, "new.txt"), "edited by hand\n");
  assert.ok(await waitFor(() => /edited by hand/.test(git(origin, "log", "-p", "-1", "--format=", ...git(origin, "for-each-ref", "--format=%(refname)", "refs/pi-sync/").split("\n").filter(Boolean))), 90_000), "A shared the hand edit");
  await B.prompt("/sync code");
  assert.ok(await waitFor(() => readOr(join(b, "new.txt")) === "edited by hand\n", 30_000), `hand edit arrived: ${JSON.stringify(B.notes)}`);

  // The snapshot vanishes while the branch moves on: B's copy of the shared work is stashed, never discarded.
  const c = join(caseDir, "git", "c");
  git(join(caseDir, "git"), "clone", "-q", "origin.git", "c");
  git(c, "fetch", "-q", "origin", "+refs/pi-sync/*:refs/shared/*");
  git(c, "checkout", "-q", "-b", "feat", `${git(c, "for-each-ref", "--format=%(refname)", "refs/shared/")}^`);
  writeFileSync(join(c, "other.txt"), "from elsewhere\n");
  git(c, "add", "other.txt");
  git(c, "-c", "user.email=e@x", "-c", "user.name=e", "commit", "-q", "-m", "elsewhere");
  git(c, "push", "-q", "origin", "feat");
  for (const ref of git(origin, "for-each-ref", "--format=%(refname)", "refs/pi-sync/").split("\n").filter(Boolean)) git(origin, "update-ref", "-d", ref);
  await B.prompt("/sync code");
  assert.ok(await waitFor(() => readOr(join(b, "other.txt")) === "from elsewhere\n", 30_000), `B moved to the new tip: ${JSON.stringify(B.notes)}`);
  assert.match(git(b, "stash", "show", "--include-untracked", "-p", "stash@{0}"), /edited by hand/, "B's copy of the work is in the stash");
  git(a, "fetch", "-q", "origin");
  git(a, "merge", "-q", "--ff-only", "origin/feat");

  // Once everything is committed and pushed, the snapshot goes away and B fast-forwards to the branch.
  git(a, "add", "-A");
  git(a, "-c", "user.email=e@x", "-c", "user.name=e", "commit", "-q", "-m", "done");
  git(a, "push", "-q", "-u", "origin", "feat");
  assert.ok(await waitFor(() => git(origin, "for-each-ref", "refs/pi-sync/") === "", 90_000), "snapshot cleared");
  await B.prompt("/sync code");
  assert.ok(await waitFor(() => { try { return git(b, "rev-parse", "HEAD") === git(a, "rev-parse", "HEAD"); } catch { return false; } }, 30_000), `B fast-forwarded: ${JSON.stringify(B.notes)}`);
  assert.equal(git(b, "status", "--porcelain"), "", "B is clean at the pushed commit");
});

test("code waits for confirmation when this checkout is on another branch", { ...opts, timeout: 120_000 }, async () => {
  const { A, B } = await handoff();
  const a = join(caseDir, "git", "a"), b = join(caseDir, "git", "b");
  git(b, "checkout", "-q", "-b", "elsewhere");
  writeFileSync(join(a, "new.txt"), "work\n");
  A.answers.push(true);
  await A.prompt("two");
  await waitFor(() => B.notes.some((note) => /Kept this checkout/.test(note)));
  assert.equal(git(b, "symbolic-ref", "--short", "HEAD"), "elsewhere", "declining keeps the checkout");
  B.answers.push(true);
  await B.prompt("/sync code");
  assert.equal(readOr(join(b, "new.txt")), "work\n");
  assert.equal(git(b, "symbolic-ref", "--short", "HEAD"), "main");
});

test("starting pi on another device warns which clients the conversation is on", { ...opts, timeout: 90_000 }, async () => {
  const A = peer("A");
  await ready(A);
  await A.prompt("from A");
  await A.prompt("/sync attach");
  const B = peer("B");
  await sleep(4000);
  const warning = B.notes.find((note) => note.includes("is synchronized on other clients"));
  assert.ok(warning, `B warned on start: ${JSON.stringify(B.notes)}`);
  assert.match(warning, /: A\b/, "the warning names the client the conversation is on");
  assert.doesNotMatch(warning, /\bB\b/, "and not this client");
  assert.deepEqual(await userTexts(B), [], "nothing was opened without asking");
});

test("sending anyway while the server is down uploads the turn once it is back", { ...opts, timeout: 120_000 }, async () => {
  const { A, B } = await handoff();
  await stopDaemon();
  A.answers.push(true); // send anyway
  await A.prompt("written offline");
  assert.ok((await userTexts(A)).includes("written offline"));
  await startDaemon(join(caseDir, "data"));
  await sleep(5000);
  assert.deepEqual(await userTexts(B), ["one", "written offline"]);
  assert.equal(sessionFiles("A").length, 1, "no copy when nobody else moved on");
});

test("a rejected token never blocks sending, and warns once", { ...opts, timeout: 120_000 }, async () => {
  const { A } = await handoff();
  await stopDaemon();
  await startDaemon(join(caseDir, "data"), { PI_SYNC_TOKEN: "server-only" });
  await A.prompt("no token one");
  await A.prompt("no token two");
  assert.deepEqual((await userTexts(A)).slice(-2), ["no token one", "no token two"]);
  assert.equal(A.notes.filter((n) => /rejected this device's token/.test(n)).length, 1, JSON.stringify(A.notes));
});

test("code: auto shares without asking, and a failed push is retried on a later turn", { ...opts, timeout: 120_000 }, async () => {
  const A = peer("A", "a", { PI_SYNC_CODE: "auto" });
  await ready(A);
  await A.prompt("one");
  await A.prompt("/sync attach");
  const a = join(caseDir, "git", "a"), origin = join(caseDir, "git", "origin.git");
  writeFileSync(join(a, "wip.txt"), "work\n");
  renameSync(origin, origin + ".away"); // the remote is unreachable
  await A.prompt("two");
  await sleep(1500);
  assert.ok(A.notes.some((note) => /will retry/.test(note)), `told the push will be retried: ${JSON.stringify(A.notes)}`);
  assert.equal(git(a, "config", "--get", "pi-sync.shareWorkingTree"), "", "auto never stored a per-repository answer");
  renameSync(origin + ".away", origin);
  await A.prompt("three");
  await sleep(1500);
  assert.match(git(origin, "for-each-ref", "refs/pi-sync/"), /refs\/pi-sync\//, "the snapshot reached the remote");
});

test("code is shared during a turn, before it ends", { ...opts, timeout: 90_000 }, async () => {
  const A = peer("A", "a", { PI_SYNC_CODE: "auto" });
  await ready(A);
  await A.prompt("one");
  await A.prompt("/sync attach");
  const origin = join(caseDir, "git", "origin.git");
  const running = A.prompt("bashtool:echo mid > mid.txt; sleep8000 then the turn ends");
  assert.ok(await waitFor(() => /refs\/pi-sync\//.test(git(origin, "for-each-ref", "refs/pi-sync/")), 6000), "snapshot pushed while the turn still runs");
  const ref = git(origin, "for-each-ref", "--format=%(refname)", "refs/pi-sync/");
  assert.equal(git(origin, "show", `${ref}:mid.txt`), "mid");
  await running;
});

test("allSessions synchronizes a conversation after its first reply", { ...opts, timeout: 90_000 }, async () => {
  const A = peer("A", "a", { PI_SYNC_ALL_SESSIONS: "on" });
  await ready(A);
  await A.prompt("never attached");
  await sleep(1500);
  const B = peer("B");
  await ready(B);
  B.answers.push((options) => options[0]);
  await B.prompt("/sync");
  await sleep(500);
  assert.deepEqual(await userTexts(B), ["never attached"]);
});

/** A peer in its own copy of pi project "eco", with a stand-in for pi-projects (see project-peer.ts). */
const projectPeer = (name, env = {}) => {
  const projects = join(caseDir, `projects${name}`);
  mkdirSync(join(projects, "eco"), { recursive: true });
  writeFileSync(join(projects, "eco", "project.json"), JSON.stringify({ id: "eco-id", name: "eco" }));
  const pi = new Pi(name, { cwd: join(projects, "eco"), agentDir: join(caseDir, `agent${name}`), args: ["-e", fileURLToPath(new URL("./project-peer.ts", import.meta.url))], env: { PI_PROJECTS_DIR: projects, ...env } });
  peers.push(pi);
  return pi;
};
const serverSessions = async () => (await (await fetch(`${process.env.SYNC_URL}/v1/sessions`)).json()).sessions;

test("allSessions=projects synchronizes a project conversation, and none outside a project", { ...opts, timeout: 90_000 }, async () => {
  const A = projectPeer("A", { PI_SYNC_ALL_SESSIONS: "projects" }), C = peer("C", "a", { PI_SYNC_ALL_SESSIONS: "projects" });
  await ready(A);
  await ready(C);
  await A.prompt("in the project");
  await C.prompt("outside it");
  await sleep(1500);
  assert.deepEqual((await serverSessions()).map((item) => item.project), ["eco"]);
});

test("starting pi in a project warns about a project conversation made on another device", { ...opts, timeout: 90_000 }, async () => {
  const A = projectPeer("A", { PI_SYNC_ALL_SESSIONS: "projects" });
  await ready(A);
  await A.prompt("from A");
  await sleep(1500);
  const B = projectPeer("B");
  await sleep(4000);
  const warnings = B.notes.filter((note) => note.includes("is synchronized on other clients"));
  assert.equal(warnings.length, 1, `B warned once on start: ${JSON.stringify(B.notes)}`);
  assert.match(warnings[0], /“from A”.*: A\b/, "the warning names the conversation and the client it is on");
  assert.deepEqual(await userTexts(B), [], "nothing was opened without asking");
  // A itself has the conversation and is up to date: nothing to say.
  await A.stop();
  const again = projectPeer("A");
  await sleep(4000);
  assert.deepEqual(again.notes.filter((note) => note.includes("is synchronized on other clients")), []);
});

test("other extensions list and open shared conversations through the public handle", { ...opts, timeout: 90_000 }, async () => {
  const A = projectPeer("A", { PI_SYNC_ALL_SESSIONS: "projects" });
  await ready(A);
  await A.prompt("from A");
  await sleep(1500);
  const B = projectPeer("B");
  await ready(B);
  const list = async (pi) => {
    const seen = pi.notes.length;
    await pi.prompt("/handle-list");
    await waitFor(() => pi.notes.slice(seen).some((note) => note.startsWith("handle-list ")));
    return pi.notes.slice(seen).find((note) => note.startsWith("handle-list "))?.slice("handle-list ".length);
  };
  const [listed] = JSON.parse(await list(B));
  assert.deepEqual({ ...listed, sessionId: "", updatedAt: "", devices: listed.devices.map((device) => device.label) }, { sessionId: "", title: "from A", project: "eco", updatedAt: "", devices: ["A"], local: false });
  await B.prompt(`/handle-open ${listed.sessionId}`);
  await sleep(500);
  assert.deepEqual(await userTexts(B), ["from A"]);
  assert.equal(JSON.parse(await list(B))[0].local, true, "this device has a file for it now");
  const C = projectPeer("C", { PI_SYNC_SERVER_URL: "" });
  await ready(C);
  assert.equal(await list(C), "rejected", "no server configured");
  await stopDaemon();
  assert.equal(await list(B), "rejected", "server unreachable");
});

test("the agent is told which machine it runs on and when the conversation moved", { ...opts, timeout: 90_000 }, async () => {
  const { A, B } = await handoff();
  const reply = async (pi) => (await pi.messages()).filter((m) => m.role === "assistant").map((m) => typeof m.content === "string" ? m.content : m.content.map((p) => p.text ?? "").join("")).at(-1);
  await B.prompt("whereami");
  assert.match(await reply(B), /runs on "B"/);
  assert.doesNotMatch(await reply(B), /previous turn ran/, "A's first turn predates any marker");
  await sleep(2500);
  await A.prompt("whereami");
  assert.match(await reply(A), /runs on "A".*previous turn ran on "B"/);
  await A.prompt("whereami");
  assert.doesNotMatch(await reply(A), /previous turn ran/, "no move, no warning");
});

test("a conversation deleted for inactivity starts a new synchronized chat, with a warning", { ...opts, timeout: 120_000 }, async () => {
  const { A, B } = await handoff();
  const [{ sessionId: old }] = (await (await fetch(`${process.env.SYNC_URL}/v1/sessions`)).json()).sessions;
  // What the retention sweep does: entries removed, a tombstone keeps the id.
  await stopDaemon();
  const sessions = join(caseDir, "data", "sessions");
  for (const name of readdirSync(sessions)) if (name.includes(old)) rmSync(join(sessions, name));
  writeFileSync(join(sessions, `.${old}.deleted`), JSON.stringify({ deletedAt: new Date().toISOString() }));
  await startDaemon(join(caseDir, "data"));

  await A.prompt("after deletion");
  await sleep(2500);
  assert.ok(A.notes.some((note) => /history was deleted/.test(note)), `A warned: ${JSON.stringify(A.notes)}`);
  assert.deepEqual(await userTexts(A), ["after deletion"], "A is in a new chat that starts with the prompt");
  const listed = (await (await fetch(`${process.env.SYNC_URL}/v1/sessions`)).json()).sessions;
  assert.equal(listed.length, 1, "the new chat is synchronized");
  assert.notEqual(listed[0].sessionId, old);
  assert.equal(sessionFiles("A").length, 2, "the old local copy is kept");
  assert.ok(B.notes.some((note) => /history was deleted/.test(note)), `idle B warned: ${JSON.stringify(B.notes)}`);
  const usage = (await (await fetch(`${process.env.SYNC_URL}/v1/usage`)).json()).rows;
  assert.ok(Array.isArray(usage), "usage is served");
});

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("images survive the trip to another device", { ...opts, timeout: 90_000 }, async () => {
  const { A, B } = await handoff();
  await A.prompt("look at this", { images: [{ type: "image", data: PNG, mimeType: "image/png" }] });
  await sleep(2500);
  const message = (await B.messages()).find((m) => m.role === "user" && JSON.stringify(m.content).includes("look at this"));
  assert.ok(message, "B caught up with the image prompt");
  assert.ok(message.content.some((part) => part.type === "image" && part.data === PNG), "the image bytes are identical");
});

test("automatic compaction during a turn syncs like the turn", { ...opts, timeout: 120_000 }, async () => {
  const A = peer("A", "a", { PI_E2E_CONTEXT_WINDOW: "20000" }), B = peer("B");
  await ready(A);
  await A.prompt("one");
  await A.prompt("/sync attach");
  await ready(B);
  B.answers.push((options) => options[0]);
  await B.prompt("/sync");
  await sleep(300);
  // The fake model reports 19000 prompt tokens, crossing A's threshold, so Pi compacts after this turn.
  await A.prompt("two usage19000");
  const hasCompaction = (pi) => async () => (await pi.cmd({ type: "get_entries" })).data.entries.some((entry) => entry.type === "compaction");
  assert.equal(await eventually(hasCompaction(A), true), true, "A compacted automatically");
  assert.equal(await eventually(hasCompaction(B), true), true, "B received the automatic compaction");
  await B.prompt("three");
  assert.equal(await eventually(async () => (await userTexts(A)).at(-1), "three"), "three");
  assert.equal(sessionFiles("A").length, 1, "no spurious copy");
});

// Mimics an older pi-sync process rewriting the shared bindings file without this conversation.
const eraseBindings = (name) => writeFileSync(join(caseDir, `agent${name}`, "sync-bindings.json"), JSON.stringify({ version: 1, bindings: [] }));

test("erased bindings reconnect, mid-session and after a restart", { ...opts, timeout: 150_000 }, async () => {
  const { A, B } = await handoff();
  await A.prompt("a two");
  await sleep(1500);
  eraseBindings("A");
  await B.prompt("b three");
  await sleep(500);
  await A.prompt("a four");
  await sleep(2500);
  assert.deepEqual(await userTexts(A), ["one", "a two", "b three", "a four"]);
  assert.deepEqual(await userTexts(B), ["one", "a two", "b three", "a four"]);
  await A.stop();
  peers.splice(peers.indexOf(A), 1);
  eraseBindings("A");
  await B.prompt("b five");
  await sleep(500);
  const A2 = new Pi("A", { cwd: join(caseDir, "git", "a"), agentDir: join(caseDir, "agentA"), args: ["-c"] });
  peers.push(A2);
  await sleep(4000);
  assert.deepEqual(await userTexts(A2), ["one", "a two", "b three", "a four", "b five"]);
  await A2.prompt("a six");
  await sleep(2500);
  assert.equal((await userTexts(B)).at(-1), "a six");
  assert.equal(sessionFiles("A").length, 1, "no unsynced copy");
});

test("a detached conversation stays detached after the bindings file is lost", { ...opts, timeout: 120_000 }, async () => {
  const { A, B } = await handoff();
  await A.prompt("/sync detach");
  await A.stop();
  peers.splice(peers.indexOf(A), 1);
  eraseBindings("A");
  await B.prompt("b two");
  const A2 = new Pi("A", { cwd: join(caseDir, "git", "a"), agentDir: join(caseDir, "agentA"), args: ["-c"] });
  peers.push(A2);
  await sleep(4000);
  await A2.prompt("/sync status");
  assert.match(A2.notes.at(-1), /not synchronized/);
  assert.deepEqual(await userTexts(A2), ["one"]);
  assert.equal(JSON.parse(readFileSync(join(caseDir, "agentA", "sync-bindings.json"), "utf8")).bindings.length, 0);
});

test("catching up keeps this device's model and thinking level", { ...opts, timeout: 90_000 }, async () => {
  const { A, B } = await handoff();
  await B.cmd({ type: "set_model", provider: "fake", modelId: "other" });
  await B.cmd({ type: "set_thinking_level", level: "high" });
  await B.prompt("two from the other model");
  await sleep(2500);
  assert.deepEqual(await userTexts(A), ["one", "two from the other model"], "A caught up");
  const state = await A.state();
  assert.equal(state.model?.id, "echo", "A keeps its model");
  assert.notEqual(state.thinkingLevel, "high", "A keeps its thinking level");
  await A.prompt("three");
  await sleep(2500);
  assert.equal((await B.state()).model?.id, "other", "B keeps its model too");
  assert.equal(sessionFiles("A").length, 1);
});

test("idle devices, including restarts, stop uploading", { ...opts, timeout: 120_000 }, async () => {
  const { A, B } = await handoff();
  await A.cmd({ type: "set_thinking_level", level: "high" });
  await B.prompt("two");
  await sleep(3000);
  const etag = async () => (await (await fetch(`${process.env.SYNC_URL}/v1/sessions`)).json()).sessions[0].etag;
  const settled = await etag();
  let current = B;
  for (let round = 0; round < 2; round++) {
    await current.stop();
    peers.splice(peers.indexOf(current), 1);
    current = new Pi("B", { cwd: join(caseDir, "git", "b"), agentDir: join(caseDir, "agentB"), args: ["-c"] });
    peers.push(current);
    await ready(current);
    await sleep(4000);
  }
  assert.equal(await etag(), settled, "nothing was uploaded while both devices sat idle");
  assert.deepEqual(await userTexts(A), ["one", "two"]);
});

test("a 40 MB conversation syncs, and each turn sends only what it added", { ...opts, timeout: 240_000 }, async () => {
  // Observational-memory style: thousands of large custom entries that never reach the model.
  const dir = join(caseDir, "agentA", "sessions", "big");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "big.jsonl");
  const sessionId = "01a1b000-0000-7000-8000-000000000001";
  const lines = [JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-10-01T00:00:00.000Z", cwd: join(caseDir, "git", "a") })];
  let parent = null;
  const pad = "o".repeat(20_000);
  for (let i = 0; i < 2000; i++) {
    const id = `om${String(i).padStart(6, "0")}`;
    lines.push(JSON.stringify({ type: "custom", customType: "om.observations.recorded", data: { text: pad, i }, id, parentId: parent, timestamp: "2026-10-01T00:00:01.000Z" }));
    parent = id;
  }
  writeFileSync(file, `${lines.join("\n")}\n`);
  const A = new Pi("A", { cwd: join(caseDir, "git", "a"), agentDir: join(caseDir, "agentA"), args: ["--session", file] });
  peers.push(A);
  await ready(A);
  await A.prompt("one");
  let started = Date.now();
  await A.prompt("/sync attach");
  assert.match(A.notes.at(-1), /synchronized/i, A.notes.at(-1));
  const attachMs = Date.now() - started;

  const B = peer("B");
  await ready(B);
  B.answers.push((options) => options[0]);
  started = Date.now();
  await B.prompt("/sync");
  await sleep(300);
  const openMs = Date.now() - started;
  assert.deepEqual(await userTexts(B), ["one"]);

  const turns = [];
  for (const [who, text] of [[B, "two"], [A, "three"], [B, "four"]]) {
    started = Date.now();
    await who.prompt(text);
    turns.push(Date.now() - started);
  }
  await sleep(2500);
  assert.deepEqual(await userTexts(A), ["one", "two", "three", "four"]);
  assert.deepEqual(await userTexts(B), ["one", "two", "three", "four"]);
  const stored = readdirSync(join(caseDir, "data", "sessions"));
  assert.ok(stored.some((name) => name.endsWith(".log")), "stored as an append-only log");
  const binding = JSON.parse(readFileSync(join(caseDir, "agentB", "sync-bindings.json"), "utf8")).bindings[0];
  assert.ok(binding.syncedCount > 2000, "B records how much it has synchronized");
  console.log(`# 40 MB: attach ${attachMs} ms, open on B ${openMs} ms, turns incl. catch-up ${turns.join(" / ")} ms`);
});
