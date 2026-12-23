import assert from "node:assert/strict";
import test from "node:test";
import { trimTranscriptEntries } from "../dist/src/remote/transcript.js";

test("trimTranscriptEntries strips compaction bloat and unrendered custom entries", () => {
  const entries = [
    { id: "s1", type: "session", cwd: "/tmp" },
    { id: "c1", parentId: "s1", type: "compaction", timestamp: "2026-12-22T00:00:00Z", summary: "x".repeat(500_000), details: { huge: "y".repeat(500_000) } },
    { id: "om1", type: "custom", customType: "om.observations.recorded", data: { text: "z".repeat(200_000) } },
    { id: "sum1", type: "custom", customType: "pi-summarize", data: { text: "short summary" } },
    { id: "agy1", type: "custom", customType: "agy-native-event", data: { kind: "tool" } },
    { id: "m1", type: "message", message: { role: "user", content: "hello" } },
  ];

  const out = trimTranscriptEntries(entries, { maxBytes: 100_000 });
  assert.equal(out.truncated, false);
  assert.equal(out.omittedEntries, 0);
  assert.equal(out.entries.length, 4);
  assert.deepEqual(out.entries[0], {
    id: "c1",
    parentId: "s1",
    type: "compaction",
    timestamp: "2026-12-22T00:00:00Z",
  });
  assert.equal(out.entries[1].customType, "pi-summarize");
  assert.equal(out.entries[2].customType, "agy-native-event");
  assert.equal(out.entries[3].id, "m1");
});

test("trimTranscriptEntries clips huge tool results and keeps newest entries within budget", () => {
  const entries = [];
  for (let i = 0; i < 40; i++) {
    entries.push({
      id: `u${i}`,
      type: "message",
      message: { role: "user", content: `msg-${i} ` + "a".repeat(300) },
    });
    entries.push({
      id: `t${i}`,
      type: "message",
      message: { role: "toolResult", toolCallId: `c${i}`, content: [{ type: "text", text: "b".repeat(2000) }] },
    });
  }

  const out = trimTranscriptEntries(entries, { maxBytes: 4096, maxToolResultChars: 512 });
  assert.equal(out.truncated, true);
  assert.ok(out.omittedEntries > 0);
  assert.ok(out.entries.length >= 2);
  assert.equal(out.entries[out.entries.length - 1].id, "t39");
  const lastToolText = out.entries[out.entries.length - 1].message.content[0].text;
  assert.ok(lastToolText.includes("[truncated "));
  assert.ok(Buffer.byteLength(JSON.stringify(out.entries), "utf8") <= 4096);
});
