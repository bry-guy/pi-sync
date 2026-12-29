import test from "node:test";
import assert from "node:assert/strict";
import { RemoteSubagentTracker } from "../dist/src/remote/subagents.js";

test("tracks lifecycle, throttles progress, redacts secrets, and supports resuming/updates", () => {
  let clock = 1_700_000_000_000;
  const tracker = new RemoteSubagentTracker({ now: () => clock });
  tracker.captureParent("leaf-1");

  const created = tracker.applyEvent("created", { id: "a1", description: "Audit repo", groupId: "g1" });
  assert.equal(created?.status, "queued");
  assert.equal(created?.activity, "waiting for a worker");
  assert.equal(created?.parentMessageId, "leaf-1");
  assert.equal(created?.revision, 1);

  const started = tracker.applyEvent("started", { id: "a1", description: "Audit repo" });
  assert.equal(started?.status, "running");
  assert.equal(started?.activity, "working");
  assert.equal(started?.revision, 2);

  // First progress goes through; second within 250ms is throttled.
  const prog1 = tracker.applyEvent("progress", { id: "a1", activity: "reading Bearer secret-token", toolUses: 2 });
  assert.equal(prog1?.activity, "reading Bearer [redacted]");
  assert.equal(prog1?.toolCount, 2);
  assert.equal(prog1?.revision, 3);

  clock += 100;
  assert.equal(tracker.applyEvent("progress", { id: "a1", activity: "too soon", toolUses: 3 }), null);

  clock += 200;
  const update = tracker.applyEvent("update", { id: "a1", message: "found 3 issues" });
  assert.equal(update?.status, "running");
  assert.equal(update?.activity, "found 3 issues");

  const done = tracker.applyEvent("completed", { id: "a1", resultPreview: "All checks green" });
  assert.equal(done?.status, "completed");
  assert.equal(done?.summary, "All checks green");
  assert.equal(done?.activity, undefined);

  // Late progress after completion is ignored.
  clock += 500;
  assert.equal(tracker.applyEvent("progress", { id: "a1", activity: "stale" }), null);

  // Resuming moves a completed run back to running.
  const resumed = tracker.applyEvent("resuming", { id: "a1" });
  assert.equal(resumed?.status, "running");
  assert.equal(resumed?.activity, "resuming");
  assert.equal(resumed?.endedAt, undefined);

  // Nested subagents are ignored.
  assert.equal(tracker.applyEvent("created", { id: "nested", parentAgentId: "a1", description: "Nested" }), null);

  const snap = tracker.snapshot();
  assert.equal(snap.length, 1);
  assert.equal(snap[0].runId, "a1");
  assert.equal(snap[0].status, "running");
});
