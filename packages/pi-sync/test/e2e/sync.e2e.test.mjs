import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { encodeSessionDir, MachineHostDaemon, RemoteHost } from "../../dist/src/index.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const ENABLED = process.env.PI_SYNC_E2E === "1";

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolvePort(addr.port));
    });
    srv.on("error", reject);
  });
}

test("e2e: pi-syncd relays live session + MachineHostDaemon history/spawn/resume", { skip: !ENABLED }, async (t) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "pi-sync-e2e-")));
  const bin = join(tmp, "pi-syncd");
  execFileSync("go", ["build", "-o", bin, "./cmd/pi-syncd"], { cwd: REPO_ROOT });

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(bin, [], {
    env: {
      ...process.env,
      PI_SYNC_LISTEN: `127.0.0.1:${port}`,
      PI_SYNC_TOKEN: "sync-secret",
      PI_SYNC_REMOTE_TOKEN: "remote-secret",
    },
    stdio: "pipe",
  });
  t.after(() => proc.kill("SIGTERM"));

  // Wait for health.
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${baseUrl}/v1/health`);
      if (res.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }

  const homeDir = join(tmp, "home");
  const agentDir = join(homeDir, ".pi", "agent");
  const projectsDir = join(agentDir, "pi-projects");
  const projDir = join(projectsDir, "demo");
  mkdirSync(projDir, { recursive: true });
  writeFileSync(join(projDir, "project.json"), JSON.stringify({ id: "p-demo", name: "demo" }));
  const sessDir = join(agentDir, "sessions", encodeSessionDir(projDir));
  mkdirSync(sessDir, { recursive: true });
  writeFileSync(
    join(sessDir, "1700000000000_hist-1.jsonl"),
    [
      { type: "session", version: 3, id: "hist-1", timestamp: "2026-12-22T00:00:00.000Z", cwd: projDir },
      { type: "message", id: "m1", parentId: null, timestamp: "2026-12-22T00:00:01.000Z", message: { role: "user", content: "Saved question" } },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n") + "\n",
  );

  const spawned = [];
  const daemon = new MachineHostDaemon({
    baseUrl,
    token: "sync-secret",
    device: "tau",
    agentDir,
    projectsDir,
    homeDir,
    allowSpawn: true,
    pollWaitSec: 1,
    spawner: async (target) => {
      spawned.push(target);
      return { workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1" };
    },
  });
  daemon.start();
  t.after(() => daemon.stop());

  const live = new RemoteHost({
    baseUrl,
    token: "sync-secret",
    pollWaitSec: 1,
    meta: { sessionId: "live-1", device: "tau", cwd: projDir, project: "demo", title: "Live work", streaming: false },
    handlers: {
      onTranscript: () => ({ status: 200, body: { sessionId: "live-1", project: "demo", entries: [] } }),
      onMessage: () => ({ status: 200, body: { ok: true } }),
      onStop: () => ({ status: 200, body: { ok: true } }),
      onAnswerQuestion: () => ({ status: 200, body: { ok: true } }),
    },
  });
  live.start();
  t.after(() => live.stop());

  const ctrlHeaders = { authorization: "Bearer remote-secret", "content-type": "application/json" };
  // Wait for both machine and session registration.
  for (let i = 0; i < 40; i++) {
    const [mRes, sRes] = await Promise.all([
      fetch(`${baseUrl}/v1/remote/machines`, { headers: ctrlHeaders }),
      fetch(`${baseUrl}/v1/remote/sessions`, { headers: ctrlHeaders }),
    ]);
    const m = await mRes.json();
    const s = await sRes.json();
    if (m.machines.length === 1 && s.sessions.length === 1) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  const sessList = await (await fetch(`${baseUrl}/v1/remote/sessions`, { headers: ctrlHeaders })).json();
  assert.equal(sessList.sessions[0].project, "demo");

  const histRes = await fetch(`${baseUrl}/v1/remote/machines/tau/history?project=demo`, { headers: ctrlHeaders });
  assert.equal(histRes.status, 200);
  const hist = await histRes.json();
  assert.equal(hist.sessions.length, 1);
  assert.equal(hist.sessions[0].sessionId, "hist-1");

  const spawnRes = await fetch(`${baseUrl}/v1/remote/machines/tau/spawn`, {
    method: "POST",
    headers: ctrlHeaders,
    body: JSON.stringify({ project: "demo" }),
  });
  assert.equal(spawnRes.status, 201);
  assert.equal(spawned.length, 1);
});
