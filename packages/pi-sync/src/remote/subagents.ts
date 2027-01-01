// Bounded, redacted live subagent state for forwarding over pi-sync's remote
// host channel so pi-web can display background subagents running on remote machines.

export const SUBAGENT_CHANNELS = [
  "subagents:created",
  "subagents:started",
  "subagents:resuming",
  "subagents:resumed",
  "subagents:progress",
  "subagents:update",
  "subagents:steered",
  "subagents:compacted",
  "subagents:grouped",
  "subagents:completed",
  "subagents:failed",
] as const;

const MAX_TEXT = 600;
const MAX_ID = 160;
const MAX_RECORDS = 100;
const MAX_PROGRESS_MS = 250;
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const KNOWN_STATUSES = new Set(["queued", "running", "completed", "failed", "cancelled"]);

export interface RemoteSubagentData {
  parentMessageId: string;
  runId: string;
  groupId?: string;
  revision: number;
  status: string;
  description: string;
  activity?: string;
  toolCount: number;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  summary?: string;
  error?: string;
  eventType: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function redactSubagentText(value: unknown, fallback = ""): string {
  if (typeof value !== "string") return fallback;
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/Bearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .replace(/sk-[A-Za-z0-9_-]+/g, "sk-[redacted]")
    .replace(/gh[oprsu]_[A-Za-z0-9_]+/g, "gh_[redacted]")
    .replace(/([?&](?:token|key|code|access_token|refresh_token)=)[^&\s]+/gi, "$1[redacted]")
    .slice(0, MAX_TEXT);
}

function cleanId(value: unknown, fallback = ""): string {
  return redactSubagentText(value, fallback).slice(0, MAX_ID);
}

function cleanInt(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

function cleanIso(value: unknown, fallback: string | null = null): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "number" || typeof value === "string") {
    const date = new Date(value);
    if (Number.isFinite(date.getTime())) return date.toISOString();
  }
  return fallback;
}

function normalizeStatus(value: unknown, fallback = "running"): string {
  const status = String(value || "").trim().toLowerCase();
  if (status === "stopped" || status === "stop" || status === "cancelled" || status === "canceled") return "cancelled";
  if (status === "error" || status === "aborted" || status === "failed" || status === "failure") return "failed";
  if (status === "steered") return "completed";
  if (KNOWN_STATUSES.has(status)) return status;
  return fallback;
}

function eventStatus(value: unknown, eventType: string, details: Record<string, unknown>): string {
  const type = eventType.trim().toLowerCase();
  if (type === "created") return normalizeStatus(value, "queued");
  if (type === "started" || type === "resuming" || type === "progress" || type === "update" || type === "compacted" || type === "steered") {
    return "running";
  }
  if (type === "completed" || type === "failed" || type === "resumed") {
    const fallback = type === "failed" || details.error ? "failed" : "completed";
    const status = normalizeStatus(value, fallback);
    return TERMINAL.has(status) ? status : fallback;
  }
  if (!value && details.error !== undefined) return "failed";
  if (!value && (details.result !== undefined || details.resultPreview !== undefined)) return "completed";
  return normalizeStatus(value, "running");
}

function terminalSummary(value: Record<string, unknown>, status: string): string {
  if (!TERMINAL.has(status)) return "";
  const raw = value.resultPreview || value.result || value.error || value.summary || "";
  let output = redactSubagentText(raw, "");
  const rawStatus = String(value.status || "").toLowerCase();
  if (rawStatus === "aborted" && output) output = `Aborted before completion. ${output}`;
  else if (rawStatus === "steered" && output) output = `Wrapped up at the turn limit. ${output}`;
  return output;
}

export class RemoteSubagentTracker {
  private readonly records = new Map<string, RemoteSubagentData>();
  private readonly lastProgress = new Map<string, number>();
  private parentMessageId = "root";
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  captureParent(leafId: unknown): void {
    if (typeof leafId === "string" && leafId) this.parentMessageId = leafId;
  }

  applyEvent(eventType: string, input: unknown): RemoteSubagentData | null {
    if (!isObject(input) || input.parentAgentId) return null;
    const type = String(eventType || "").trim().toLowerCase();
    const runId = cleanId(input.runId || input.agentId || input.id);
    if (!runId) return null;

    if (type === "progress") {
      const ts = this.now();
      const last = this.lastProgress.get(runId) || 0;
      if (ts - last < MAX_PROGRESS_MS) return null;
      this.lastProgress.set(runId, ts);
    }

    const existing = this.records.get(runId);
    const resuming = type === "resuming";
    const status = eventStatus(input.status, type, input);
    if (existing && TERMINAL.has(existing.status) && !resuming && existing.status !== status) return null;

    const nowIso = new Date(this.now()).toISOString();
    if (existing && existing.status === "running" && status === "queued") return null;

    const revision = (existing?.revision ?? 0) + 1;
    const description = redactSubagentText(
      input.description ?? input.title ?? input.name ?? existing?.description,
      "Background agent",
    ) || "Background agent";
    const groupId = cleanId(input.groupId ?? existing?.groupId, "");
    const parentMessageId = cleanId(input.parentMessageId ?? existing?.parentMessageId ?? this.parentMessageId, "root") || "root";
    const createdAt = cleanIso(input.createdAt ?? input.startedAt ?? input.timestamp, existing?.createdAt ?? nowIso) ?? nowIso;
    const previousStart = resuming ? null : existing?.startedAt;
    const startedAt = cleanIso(input.startedAt, previousStart ?? (status === "running" ? nowIso : null));
    const endedAt = resuming
      ? null
      : cleanIso(input.endedAt ?? input.completedAt, TERMINAL.has(status) ? nowIso : (existing?.endedAt ?? null));

    let activity = redactSubagentText(input.activity ?? input.phase ?? input.currentActivity ?? (type === "update" ? input.message : undefined), "");
    if (!activity) {
      if (!existing && type === "created") activity = "waiting for a worker";
      else if (type === "started") activity = "working";
      else if (type === "resuming") activity = "resuming";
      else if (type === "steered") activity = "processing guidance";
      else if (!TERMINAL.has(status) && existing?.activity) activity = existing.activity;
    }
    if (TERMINAL.has(status)) activity = "";

    const summary = resuming ? "" : (terminalSummary(input, status) || existing?.summary || "");
    const error = resuming ? "" : redactSubagentText(input.error ?? existing?.error, "");
    const toolCount = cleanInt(input.toolCount ?? input.toolUses, existing?.toolCount ?? 0);

    const record: RemoteSubagentData = {
      parentMessageId,
      runId,
      ...(groupId ? { groupId } : {}),
      revision,
      status,
      description,
      ...(activity ? { activity } : {}),
      toolCount,
      createdAt,
      ...(startedAt ? { startedAt } : {}),
      ...(endedAt ? { endedAt } : {}),
      ...(summary ? { summary } : {}),
      ...(error ? { error } : {}),
      eventType: type,
    };

    this.records.set(runId, record);
    this.prune();
    return { ...record };
  }

  snapshot(): RemoteSubagentData[] {
    return [...this.records.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.runId.localeCompare(b.runId))
      .map((r) => ({ ...r }));
  }

  clear(): void {
    this.records.clear();
    this.lastProgress.clear();
    this.parentMessageId = "root";
  }

  private prune(): void {
    if (this.records.size <= MAX_RECORDS) return;
    const removable = [...this.records.values()]
      .filter((r) => TERMINAL.has(r.status))
      .sort((a, b) => (a.endedAt || a.createdAt).localeCompare(b.endedAt || b.createdAt));
    while (this.records.size > MAX_RECORDS && removable.length) {
      const oldest = removable.shift()!;
      this.records.delete(oldest.runId);
      this.lastProgress.delete(oldest.runId);
    }
  }
}
