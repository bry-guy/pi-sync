import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildHerdrPaneCommand, encodeSessionDir, MachineHostDaemon, spawnInHerdr } from "../dist/src/index.js";

function setupEnv() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-sync-host-")));
  const homeDir = join(root, "home");
  const agentDir = join(homeDir, ".pi", "agent");
  const projectsDir = join(agentDir, "pi-projects");
  const projectA = join(projectsDir, "alpha");
  const outsideDir = join(root, "outside");
  mkdirSync(join(agentDir, "sessions"), { recursive: true });
  mkdirSync(projectA, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(projectA, "project.json"), JSON.stringify({ id: "proj-alpha", name: "alpha" }));
  return { root, homeDir, agentDir, projectsDir, projectA, outsideDir };
}

function writeSampleSession(agentDir, cwd, sessionId, title, userText) {
  const dir = join(agentDir, "sessions", encodeSessionDir(cwd));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `1700000000000_${sessionId}.jsonl`);
  const lines = [
    { type: "session", version: 3, id: sessionId, timestamp: "2026-12-20T00:00:00.000Z", cwd },
    { type: "session_info", id: "e0", parentId: null, timestamp: "2026-12-20T00:00:01.000Z", name: title },
    { type: "message", id: "e1", parentId: "e0", timestamp: "2026-12-20T00:00:02.000Z", message: { role: "user", content: userText } },
    { type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-20T00:00:03.000Z", message: { role: "assistant", provider: "anthropic", model: "claude-opus", content: [{ type: "text", text: "Done!" }] } },
  ];
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return file;
}

test("MachineHostDaemon indexes history, filters by project/query, and serves read-only transcripts", async () => {
  const env = setupEnv();
  writeSampleSession(env.agentDir, env.projectA, "sess-alpha-1", "Alpha work", "Fix the widget");
  writeSampleSession(env.agentDir, env.homeDir, "sess-home-1", "Home chat", "Hello home");
  // Subagent tasks directory must be ignored.
  const tasksDir = join(env.agentDir, "sessions", encodeSessionDir(env.projectA), "tasks");
  mkdirSync(tasksDir, { recursive: true });
  writeFileSync(
    join(tasksDir, "sub.jsonl"),
    [
      { type: "session", version: 3, id: "sub-1", timestamp: "2026-12-20T00:00:00.000Z", cwd: env.projectA },
      { type: "message", id: "s1", parentId: null, timestamp: "2026-12-20T00:00:01.000Z", message: { role: "user", content: "subagent" } },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n") + "\n",
  );

  const daemon = new MachineHostDaemon({
    baseUrl: "http://127.0.0.1:9999",
    device: "tau",
    agentDir: env.agentDir,
    projectsDir: env.projectsDir,
    homeDir: env.homeDir,
    allowSpawn: false,
  });

  const all = await daemon.handleCommand({ reqId: "1", type: "machine_history", payload: {} });
  assert.equal(all.status, 200);
  assert.equal(all.body.sessions.length, 2);

  const byProject = await daemon.handleCommand({ reqId: "2", type: "machine_history", payload: { project: "alpha" } });
  assert.equal(byProject.status, 200);
  assert.equal(byProject.body.sessions.length, 1);
  assert.equal(byProject.body.sessions[0].sessionId, "sess-alpha-1");
  assert.equal(byProject.body.sessions[0].project, "alpha");
  assert.equal(byProject.body.sessions[0].title, "Alpha work");

  const tr = await daemon.handleCommand({ reqId: "3", type: "machine_transcript", payload: { sessionId: "sess-alpha-1" } });
  assert.equal(tr.status, 200);
  assert.equal(tr.body.archived, true);
  assert.equal(tr.body.streaming, false);
  assert.equal(tr.body.project, "alpha");
  assert.equal(tr.body.entries.length, 3);

  const missing = await daemon.handleCommand({ reqId: "4", type: "machine_transcript", payload: { sessionId: "nope" } });
  assert.equal(missing.status, 404);
});

test("MachineHostDaemon enforces allowSpawn and directory allowlist, supports Chat graduation and Resume", async () => {
  const env = setupEnv();
  const sampleFile = writeSampleSession(env.agentDir, env.projectA, "sess-old", "Old Alpha", "Continue work");

  // 1. Spawn disabled refuses both spawn and resume.
  const readonlyDaemon = new MachineHostDaemon({
    baseUrl: "http://127.0.0.1:9999",
    device: "macbookpro",
    agentDir: env.agentDir,
    projectsDir: env.projectsDir,
    homeDir: env.homeDir,
    allowSpawn: false,
  });
  const deniedSpawn = await readonlyDaemon.handleCommand({ reqId: "1", type: "machine_spawn", payload: { project: "alpha" } });
  assert.equal(deniedSpawn.status, 403);
  assert.equal(deniedSpawn.body.error, "spawn_disabled");
  const deniedResume = await readonlyDaemon.handleCommand({ reqId: "2", type: "machine_resume", payload: { sessionId: "sess-old" } });
  assert.equal(deniedResume.status, 403);

  // 2. Spawn enabled enforces allowlist and spawns fixed pi --session <file>.
  const spawned = [];
  const daemon = new MachineHostDaemon({
    baseUrl: "http://127.0.0.1:9999",
    device: "tau",
    agentDir: env.agentDir,
    projectsDir: env.projectsDir,
    homeDir: env.homeDir,
    allowSpawn: true,
    allowHome: false,
    spawner: async (target) => {
      spawned.push(target);
      return { workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1" };
    },
  });

  // Disallowed directory is rejected.
  const blocked = await daemon.handleCommand({ reqId: "3", type: "machine_spawn", payload: { cwd: env.outsideDir } });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error, "cwd_not_allowed");
  assert.equal(spawned.length, 0);

  // Allowed project spawns with pre-created session file and pi-project custom entry.
  const okSpawn = await daemon.handleCommand({ reqId: "4", type: "machine_spawn", payload: { project: "alpha" } });
  assert.equal(okSpawn.status, 201);
  assert.equal(okSpawn.body.project, "alpha");
  assert.equal(okSpawn.body.cwd, env.projectA);
  assert.equal(spawned.length, 1);
  const createdLines = readFileSync(spawned[0].sessionFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(createdLines[0].type, "session");
  assert.equal(createdLines[0].id, okSpawn.body.sessionId);
  assert.equal(createdLines[0].cwd, env.projectA);
  assert.equal(createdLines[1].customType, "pi-project");
  assert.equal(createdLines[1].data.name, "alpha");

  // Chat graduation rewrites header id & cwd and preserves original messages.
  const chatJsonl = [
    { type: "session", version: 3, id: "chat-orig-id", timestamp: "2026-12-21T00:00:00.000Z", cwd: "/data/chats" },
    { type: "message", id: "m1", parentId: null, timestamp: "2026-12-21T00:00:01.000Z", message: { role: "user", content: "Brainstorm idea" } },
    { type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-21T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "Great idea" }] } },
  ]
    .map((l) => JSON.stringify(l))
    .join("\n");
  const grad = await daemon.handleCommand({ reqId: "5", type: "machine_spawn", payload: { project: "alpha", jsonl: chatJsonl } });
  assert.equal(grad.status, 201);
  assert.notEqual(grad.body.sessionId, "chat-orig-id");
  const gradLines = readFileSync(spawned[1].sessionFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(gradLines[0].id, grad.body.sessionId);
  assert.equal(gradLines[0].cwd, env.projectA);
  assert.equal(gradLines[1].message.content, "Brainstorm idea");
  assert.equal(gradLines[3].customType, "pi-project");
  assert.equal(gradLines[3].data.name, "alpha");

  // Resume spawns the exact archived session file.
  const res = await daemon.handleCommand({ reqId: "6", type: "machine_resume", payload: { sessionId: "sess-old" } });
  assert.equal(res.status, 200);
  assert.equal(res.body.sessionId, "sess-old");
  assert.equal(spawned[2].sessionFile, sampleFile);
});

test("spawnInHerdr passes pi --session as a single shell-quoted command arg to herdr pane run", async () => {
  assert.equal(
    buildHerdrPaneCommand("pi", "/tmp/a b/it's.jsonl"),
    `'pi' --session '/tmp/a b/it'\\''s.jsonl'`,
  );

  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-sync-herdr-")));
  const logFile = join(root, "calls.jsonl");
  const fakeHerdr = join(root, "fake-herdr");
  writeFileSync(
    fakeHerdr,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
if (args[0] === "workspace" && args[1] === "list") {
  console.log(JSON.stringify({ result: { workspaces: [{ workspace_id: "w2", label: "alpha" }] } }));
} else if (args[0] === "tab" && args[1] === "create") {
  console.log(JSON.stringify({ result: { tab: { tab_id: "w2:t9" }, root_pane: { pane_id: "w2:p9" } } }));
} else if (args[0] === "pane" && args[1] === "run") {
  if (args.includes("--session")) {
    console.error("error: session name cannot be longer than 64 bytes");
    process.exit(2);
  }
  console.log(JSON.stringify({ result: { ok: true } }));
}
`,
  );
  chmodSync(fakeHerdr, 0o755);

  const sessionFile = "/Users/brain/.pi/agent/sessions/--very-long-encoded-project-dir-name--/1798161642269_sess.jsonl";
  const handle = await spawnInHerdr({
    cwd: root,
    sessionFile,
    sessionId: "sess",
    project: "alpha",
    piBin: "pi",
    herdrBin: fakeHerdr,
  });

  assert.deepEqual(handle, { workspaceId: "w2", tabId: "w2:t9", paneId: "w2:p9" });
  const calls = readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], ["pane", "run", "w2:p9", `'pi' --session '${sessionFile}'`]);
});

test("MachineHostDaemon re-registers immediately when poll returns 410 Gone", async () => {
  const env = setupEnv();
  let registrations = 0;
  let polls = 0;
  const statuses = [];
  const fakeFetch = async (url, init) => {
    const u = new URL(url);
    if (init?.method === "POST" && u.pathname === "/v1/remote/host/machine") {
      registrations++;
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (init?.method === "GET" && u.pathname === "/v1/remote/host/poll") {
      polls++;
      if (polls === 1) {
        return new Response(JSON.stringify({ error: "host_not_registered" }), { status: 410, headers: { "content-type": "application/json" } });
      }
      // Block on subsequent polls until stopped.
      await new Promise((resolve) => {
        if (init?.signal?.aborted) return resolve();
        init?.signal?.addEventListener("abort", resolve, { once: true });
      });
      throw new Error("aborted");
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const daemon = new MachineHostDaemon({
    baseUrl: "http://127.0.0.1:9999",
    device: "macbookpro",
    agentDir: env.agentDir,
    projectsDir: env.projectsDir,
    homeDir: env.homeDir,
    allowSpawn: true,
    pollWaitSec: 1,
    fetch: fakeFetch,
    onStatus: (s) => statuses.push(s),
  });

  daemon.start();
  const deadline = Date.now() + 2000;
  while (registrations < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  await daemon.stop();

  assert.equal(registrations, 2);
  assert.ok(polls >= 2);
  assert.deepEqual(statuses, ["online"]);
});
