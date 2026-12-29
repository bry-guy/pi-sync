import { execFile as execFileCb } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { encodeSessionDir, listProjects, projectFromEntries, projectOfCwd } from "../projects.js";
import type {
  HistorySessionSummary,
  MachineHistoryPayload,
  MachineMeta,
  MachineProject,
  MachineResumePayload,
  MachineSpawnPayload,
  MachineTranscriptPayload,
} from "../protocol.js";
import type { RemoteHostStatus, RemoteReply } from "./host.js";
import { trimTranscriptEntries } from "./transcript.js";

const execFile = promisify(execFileCb);

const MAX_JSONL_BYTES = 8 * 1024 * 1024;
const PROJECT_NAME_RE = /^[a-zA-Z0-9._-]+$/;

export interface SpawnTarget {
  cwd: string;
  sessionFile: string;
  sessionId: string;
  project?: string;
  label?: string;
  piBin: string;
  herdrBin: string;
}

export interface SpawnedHandle {
  paneId?: string;
  tabId?: string;
  workspaceId?: string;
}

export type SessionSpawner = (target: SpawnTarget) => Promise<SpawnedHandle>;

export interface MachineHostDaemonOptions {
  baseUrl: string;
  token?: string;
  hostId?: string;
  device: string;
  agentDir: string;
  projectsDir?: string;
  homeDir?: string;
  allowSpawn?: boolean;
  allowHome?: boolean;
  allowedDirs?: string[];
  piBin?: string;
  herdrBin?: string;
  pollWaitSec?: number;
  projectRefreshMs?: number;
  fetch?: typeof globalThis.fetch;
  spawner?: SessionSpawner;
  onStatus?: (status: RemoteHostStatus) => void;
  env?: NodeJS.ProcessEnv;
}

interface ParsedSessionCache {
  mtimeMs: number;
  size: number;
  summary: HistorySessionSummary | null;
}

interface IndexedSession {
  filePath: string;
  summary: HistorySessionSummary;
}

interface MachineCommand {
  reqId: string;
  type: string;
  payload?: unknown;
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isWithinDir(target: string, root: string): boolean {
  const realTarget = safeRealpath(target);
  const realRoot = safeRealpath(root);
  return realTarget === realRoot || realTarget.startsWith(realRoot + sep);
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string" && text.trim()) parts.push(text.trim());
    }
  }
  return parts.join(" ");
}

function clipText(text: string, max = 120): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1)}…`;
}

/**
 * Reconstructs the active branch of JSONL entries from leaf back to root, matching pi's SessionManager.getBranch().
 */
export function resolveSessionBranch(entries: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const byId = new Map<string, Record<string, unknown>>();
  let leaf: Record<string, unknown> | undefined;
  for (const entry of entries) {
    if (entry.type === "session") continue;
    if (typeof entry.id === "string" && entry.id) {
      byId.set(entry.id, entry);
      leaf = entry;
    }
  }
  if (!leaf) return entries.filter((e) => e.type !== "session");
  const chain: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  let cur: Record<string, unknown> | undefined = leaf;
  while (cur) {
    const id = typeof cur.id === "string" ? cur.id : "";
    if (id && seen.has(id)) break;
    if (id) seen.add(id);
    chain.push(cur);
    const parentId: string = typeof cur.parentId === "string" ? cur.parentId : "";
    cur = parentId ? byId.get(parentId) : undefined;
  }
  chain.reverse();
  return chain;
}

export function buildHerdrPaneCommand(piBin: string, sessionFile: string): string {
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  return `${quote(piBin || "pi")} --session ${quote(sessionFile)}`;
}

/** Default spawner: launches `pi --session <file>` inside a real Herdr tab/pane with remote control enabled. */
export async function spawnInHerdr(target: SpawnTarget): Promise<SpawnedHandle> {
  const herdr = target.herdrBin || "herdr";
  const label = target.label || target.project || basename(target.cwd) || "pi";

  // Find an existing workspace matching the project/label if any.
  let workspaceId: string | undefined;
  try {
    const { stdout } = await execFile(herdr, ["workspace", "list"], { timeout: 5_000 });
    const parsed = JSON.parse(stdout) as { result?: { workspaces?: Array<{ workspace_id?: string; label?: string }> } };
    const workspaces = parsed?.result?.workspaces ?? [];
    const matched = workspaces.find((w) => w.label && w.label === (target.project || label));
    if (matched?.workspace_id) workspaceId = matched.workspace_id;
  } catch {
    // If workspace listing fails, workspace create below will surface the real error.
  }

  let tabId: string | undefined;
  let paneId: string | undefined;

  if (workspaceId) {
    const { stdout } = await execFile(
      herdr,
      [
        "tab",
        "create",
        "--workspace",
        workspaceId,
        "--cwd",
        target.cwd,
        "--label",
        label,
        "--env",
        "PI_SYNC_REMOTE_CONTROL=on",
        "--no-focus",
      ],
      { timeout: 10_000 },
    );
    const parsed = JSON.parse(stdout) as {
      result?: { tab?: { tab_id?: string }; root_pane?: { pane_id?: string } };
    };
    tabId = parsed?.result?.tab?.tab_id;
    paneId = parsed?.result?.root_pane?.pane_id;
  } else {
    const { stdout } = await execFile(
      herdr,
      [
        "workspace",
        "create",
        "--cwd",
        target.cwd,
        "--label",
        label,
        "--env",
        "PI_SYNC_REMOTE_CONTROL=on",
        "--no-focus",
      ],
      { timeout: 10_000 },
    );
    const parsed = JSON.parse(stdout) as {
      result?: { workspace?: { workspace_id?: string }; tab?: { tab_id?: string }; root_pane?: { pane_id?: string } };
    };
    workspaceId = parsed?.result?.workspace?.workspace_id;
    tabId = parsed?.result?.tab?.tab_id;
    paneId = parsed?.result?.root_pane?.pane_id;
  }

  if (!paneId) {
    throw new Error("Herdr did not return a pane_id for the new tab.");
  }

  // Pass the command as one shell-quoted string so herdr's own global --session flag does not swallow pi's --session arg.
  await execFile(herdr, ["pane", "run", paneId, buildHerdrPaneCommand(target.piBin || "pi", target.sessionFile)], {
    timeout: 10_000,
  });
  return { workspaceId, tabId, paneId };
}

/**
 * Outbound machine host daemon (`pi-sync-host`) for a single machine (e.g. tau, macbookpro).
 * Connects outbound to pi-syncd and serves History, read-only Transcripts, and allowlisted Spawn/Resume in Herdr.
 */
export class MachineHostDaemon {
  readonly hostId: string;
  readonly device: string;
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly agentDir: string;
  private readonly sessionsDir: string;
  private readonly homeDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly allowSpawn: boolean;
  private readonly allowHome: boolean;
  private readonly configuredAllowedDirs: string[];
  private readonly piBin: string;
  private readonly herdrBin: string;
  private readonly pollWaitSec: number;
  private readonly projectRefreshMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly spawner: SessionSpawner;
  private readonly onStatus?: (status: RemoteHostStatus) => void;

  private stopped = false;
  private registered = false;
  private status: RemoteHostStatus = "connecting";
  private pollAbort?: AbortController;
  private loopPromise?: Promise<void>;
  private refreshTimer?: ReturnType<typeof setInterval>;
  private cache = new Map<string, ParsedSessionCache>();
  private lastProjectsJson = "";
  private lastRegisteredAt = 0;

  constructor(options: MachineHostDaemonOptions) {
    this.hostId = options.hostId || `machine-${randomUUID()}`;
    this.device = options.device;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.homeDir = options.homeDir || homedir();
    this.agentDir = resolve(options.agentDir);
    this.sessionsDir = join(this.agentDir, "sessions");
    this.env = {
      ...(options.env ?? process.env),
      ...(options.projectsDir ? { PI_PROJECTS_DIR: options.projectsDir } : {}),
    };
    this.allowSpawn = Boolean(options.allowSpawn);
    this.allowHome = options.allowHome !== false;
    this.configuredAllowedDirs = (options.allowedDirs ?? []).map((d) => resolve(d.replace(/^~(?=\/|$)/, this.homeDir)));
    this.piBin = options.piBin || "pi";
    this.herdrBin = options.herdrBin || "herdr";
    this.pollWaitSec = Math.min(20, Math.max(1, options.pollWaitSec ?? 20));
    this.projectRefreshMs = Math.max(5_000, options.projectRefreshMs ?? 60_000);
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.spawner = options.spawner ?? spawnInHerdr;
    this.onStatus = options.onStatus;
  }

  getStatus(): RemoteHostStatus {
    return this.status;
  }

  start(): void {
    if (this.loopPromise || this.stopped) return;
    this.loopPromise = this.runLoop();
    this.refreshTimer = setInterval(() => {
      if (!this.registered || this.stopped) return;
      const projects = this.currentProjects();
      const json = JSON.stringify(projects);
      if (json !== this.lastProjectsJson || Date.now() - this.lastRegisteredAt >= 5 * 60_000) {
        void this.registerOnce().catch(() => {
          this.registered = false;
        });
      }
    }, this.projectRefreshMs);
    this.refreshTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    this.pollAbort?.abort();
    const wasRegistered = this.registered;
    this.registered = false;
    if (wasRegistered) {
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 1_500);
      timer.unref?.();
      try {
        await this.fetchImpl(`${this.baseUrl}/v1/remote/host/machine?hostId=${encodeURIComponent(this.hostId)}`, {
          method: "DELETE",
          headers: this.headers(),
          signal: abort.signal,
        });
      } catch {
        // Best-effort unregister; server TTL cleans up.
      } finally {
        clearTimeout(timer);
      }
    }
    await this.loopPromise?.catch(() => undefined);
  }

  /** Exposed for direct unit testing and diagnostics. */
  async handleCommand(cmd: MachineCommand): Promise<RemoteReply> {
    try {
      switch (cmd.type) {
        case "machine_history":
          return this.handleHistory((cmd.payload ?? {}) as MachineHistoryPayload);
        case "machine_transcript":
          return this.handleTranscript((cmd.payload ?? {}) as MachineTranscriptPayload);
        case "machine_spawn":
          return await this.handleSpawn((cmd.payload ?? {}) as MachineSpawnPayload);
        case "machine_resume":
          return await this.handleResume((cmd.payload ?? {}) as MachineResumePayload);
        default:
          return { status: 400, body: { error: "unknown_command", message: `Unsupported command "${cmd.type}".` } };
      }
    } catch (error) {
      return { status: 500, body: { error: "host_error", message: error instanceof Error ? error.message : String(error) } };
    }
  }

  private currentProjects(): MachineProject[] {
    return listProjects(this.env, this.homeDir);
  }

  private allowedDirectories(): string[] {
    const dirs = new Set<string>();
    for (const d of this.configuredAllowedDirs) {
      if (existsSync(d)) dirs.add(safeRealpath(d));
    }
    for (const p of this.currentProjects()) {
      if (p.path && existsSync(p.path)) dirs.add(safeRealpath(p.path));
    }
    if (this.allowHome && existsSync(this.homeDir)) {
      dirs.add(safeRealpath(this.homeDir));
    }
    return [...dirs];
  }

  private isAllowedDir(dir: string): boolean {
    if (!dir || !existsSync(dir)) return false;
    try {
      if (!statSync(dir).isDirectory()) return false;
    } catch {
      return false;
    }
    const allowed = this.allowedDirectories();
    return allowed.some((root) => isWithinDir(dir, root));
  }

  private indexSessions(): IndexedSession[] {
    if (!existsSync(this.sessionsDir)) return [];
    const out: IndexedSession[] = [];
    const seenPaths = new Set<string>();

    const scanDir = (dir: string, depth: number) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          // Skip subagent task transcripts (`<session-stem>/tasks/*.jsonl`).
          if (depth < 1 && entry.name !== "tasks") scanDir(full, depth + 1);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
        if (!isWithinDir(full, this.sessionsDir)) continue;
        seenPaths.add(full);
        const summary = this.summarizeFile(full);
        if (summary) out.push({ filePath: full, summary });
      }
    };

    scanDir(this.sessionsDir, 0);
    for (const cachedPath of this.cache.keys()) {
      if (!seenPaths.has(cachedPath)) this.cache.delete(cachedPath);
    }
    out.sort((a, b) => b.summary.updatedAt.localeCompare(a.summary.updatedAt));
    return out;
  }

  private summarizeFile(filePath: string): HistorySessionSummary | null {
    let st;
    try {
      st = statSync(filePath);
    } catch {
      return null;
    }
    const cached = this.cache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.summary;
    }

    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      return null;
    }

    const lines = raw.split(/\r?\n/);
    let sessionId = "";
    let cwd = "";
    let createdAt = "";
    let title = "";
    let model = "";
    let project = "";
    let messageCount = 0;
    let firstUser = "";
    let lastPreview = "";
    let lastTs = "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof entry.timestamp === "string" && entry.timestamp) lastTs = entry.timestamp;
      if (entry.type === "session") {
        if (typeof entry.id === "string") sessionId = entry.id;
        if (typeof entry.cwd === "string") cwd = entry.cwd;
        if (typeof entry.timestamp === "string") createdAt = entry.timestamp;
        continue;
      }
      if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
        title = entry.name.trim();
        continue;
      }
      if (entry.type === "model_change") {
        const provider = typeof entry.provider === "string" ? entry.provider : "";
        const modelId = typeof entry.modelId === "string" ? entry.modelId : "";
        if (modelId) model = provider ? `${provider}/${modelId}` : modelId;
        continue;
      }
      if (entry.type === "custom" && entry.customType === "pi-project") {
        const data = entry.data as { name?: unknown } | undefined;
        if (typeof data?.name === "string" && data.name.trim()) project = data.name.trim();
        continue;
      }
      if (entry.type === "message" && entry.message && typeof entry.message === "object") {
        const msg = entry.message as { role?: string; content?: unknown; provider?: string; model?: string };
        if (msg.role === "user" || msg.role === "assistant") {
          messageCount++;
          const txt = extractText(msg.content);
          if (msg.role === "user" && !firstUser && txt) firstUser = clipText(txt, 80);
          if (txt) lastPreview = clipText(txt, 140);
          if (msg.role === "assistant" && typeof msg.model === "string" && msg.model) {
            model = typeof msg.provider === "string" && msg.provider ? `${msg.provider}/${msg.model}` : msg.model;
          }
        }
      }
    }

    if (!sessionId || messageCount === 0) {
      this.cache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, summary: null });
      return null;
    }

    if (!project && cwd) {
      project = projectOfCwd(cwd, this.env, this.homeDir)?.name ?? "";
    }

    const summary: HistorySessionSummary = {
      sessionId,
      device: this.device,
      cwd,
      ...(project ? { project } : {}),
      title: title || firstUser || "Untitled session",
      ...(model ? { model } : {}),
      ...(createdAt ? { createdAt } : {}),
      updatedAt: lastTs || new Date(st.mtimeMs).toISOString(),
      messageCount,
      ...(lastPreview ? { preview: lastPreview } : {}),
    };
    this.cache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, summary });
    return summary;
  }

  private handleHistory(payload: MachineHistoryPayload): RemoteReply {
    const projectFilter = typeof payload.project === "string" ? payload.project.trim() : "";
    const query = typeof payload.q === "string" ? payload.q.trim().toLowerCase() : "";
    const limit = Math.min(500, Math.max(1, Number(payload.limit) || 100));

    const indexed = this.indexSessions();
    const sessions: HistorySessionSummary[] = [];
    for (const { summary } of indexed) {
      if (projectFilter && summary.project !== projectFilter) continue;
      if (query) {
        const hay = `${summary.title ?? ""} ${summary.cwd} ${summary.project ?? ""} ${summary.preview ?? ""}`.toLowerCase();
        if (!hay.includes(query)) continue;
      }
      sessions.push(summary);
      if (sessions.length >= limit) break;
    }
    return { status: 200, body: { device: this.device, sessions } };
  }

  private handleTranscript(payload: MachineTranscriptPayload): RemoteReply {
    const sessionId = typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
    if (!sessionId) {
      return { status: 400, body: { error: "invalid_request", message: "sessionId is required." } };
    }
    const found = this.indexSessions().find((item) => item.summary.sessionId === sessionId);
    if (!found || !isWithinDir(found.filePath, this.sessionsDir)) {
      return { status: 404, body: { error: "session_not_found", message: `Session "${sessionId}" was not found on ${this.device}.` } };
    }

    const raw = readFileSync(found.filePath, "utf8");
    const parsed: Array<Record<string, unknown>> = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        parsed.push(JSON.parse(trimmed) as Record<string, unknown>);
      } catch {
        // Ignore corrupt/truncated trailing line.
      }
    }
    const branch = resolveSessionBranch(parsed);
    const project = found.summary.project ?? projectFromEntries(branch as Array<{ type?: string; customType?: string; data?: Record<string, unknown> }>);
    const trimmed = trimTranscriptEntries(branch);
    return {
      status: 200,
      body: {
        sessionId: found.summary.sessionId,
        device: this.device,
        cwd: found.summary.cwd,
        ...(project ? { project } : {}),
        title: found.summary.title ?? null,
        model: found.summary.model ?? null,
        streaming: false,
        archived: true,
        entries: trimmed.entries,
        ...(trimmed.truncated
          ? { truncated: true, omittedEntries: trimmed.omittedEntries, totalEntries: trimmed.totalEntries }
          : {}),
      },
    };
  }

  private async handleSpawn(payload: MachineSpawnPayload): Promise<RemoteReply> {
    if (!this.allowSpawn) {
      return { status: 403, body: { error: "spawn_disabled", message: `Spawning sessions is disabled on ${this.device}.` } };
    }

    let targetCwd = "";
    let projectName: string | undefined;
    let projectId: string | undefined;

    if (typeof payload.project === "string" && payload.project.trim()) {
      const reqProject = payload.project.trim();
      if (!PROJECT_NAME_RE.test(reqProject) || reqProject === "." || reqProject === "..") {
        return { status: 400, body: { error: "invalid_project", message: "Invalid project name." } };
      }
      const match = this.currentProjects().find((p) => p.name === reqProject);
      if (!match?.path) {
        return { status: 404, body: { error: "project_not_found", message: `Project "${reqProject}" is not registered on ${this.device}.` } };
      }
      targetCwd = match.path;
      projectName = match.name;
      projectId = projectOfCwd(targetCwd, this.env, this.homeDir)?.id;
    } else if (typeof payload.cwd === "string" && payload.cwd.trim()) {
      targetCwd = resolve(payload.cwd.trim().replace(/^~(?=\/|$)/, this.homeDir));
    } else if (this.allowHome) {
      targetCwd = this.homeDir;
    } else {
      const first = this.allowedDirectories()[0];
      if (!first) {
        return { status: 403, body: { error: "cwd_not_allowed", message: "No allowed spawn directories are configured." } };
      }
      targetCwd = first;
    }

    if (!this.isAllowedDir(targetCwd)) {
      return { status: 403, body: { error: "cwd_not_allowed", message: `Directory "${targetCwd}" is not in the allowlist on ${this.device}.` } };
    }
    targetCwd = safeRealpath(targetCwd);
    if (!projectName) {
      const ref = projectOfCwd(targetCwd, this.env, this.homeDir);
      projectName = ref?.name;
      projectId = ref?.id;
    }

    const sessionId = randomUUID();
    const nowIso = new Date().toISOString();
    const targetDir = join(this.sessionsDir, encodeSessionDir(targetCwd));
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const sessionFile = join(targetDir, `${Date.now()}_${sessionId}.jsonl`);

    if (typeof payload.jsonl === "string" && payload.jsonl.trim()) {
      if (Buffer.byteLength(payload.jsonl, "utf8") > MAX_JSONL_BYTES) {
        return { status: 413, body: { error: "payload_too_large", message: "Graduated transcript exceeds 8 MiB limit." } };
      }
      const rawLines = payload.jsonl.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (rawLines.length === 0) {
        return { status: 400, body: { error: "invalid_jsonl", message: "Graduated transcript is empty." } };
      }
      let header: Record<string, unknown>;
      try {
        header = JSON.parse(rawLines[0]!) as Record<string, unknown>;
      } catch {
        return { status: 400, body: { error: "invalid_jsonl", message: "First JSONL line is not valid JSON." } };
      }
      if (header.type !== "session") {
        return { status: 400, body: { error: "invalid_jsonl", message: "First JSONL line must be a session header." } };
      }
      const rewrittenHeader = { ...header, version: header.version ?? 3, id: sessionId, cwd: targetCwd, timestamp: header.timestamp ?? nowIso };
      const outLines: string[] = [JSON.stringify(rewrittenHeader)];
      let lastId: string | null = null;
      for (let i = 1; i < rawLines.length; i++) {
        let parsedLine: Record<string, unknown>;
        try {
          parsedLine = JSON.parse(rawLines[i]!) as Record<string, unknown>;
        } catch {
          return { status: 400, body: { error: "invalid_jsonl", message: `Invalid JSON at line ${i + 1}.` } };
        }
        if (typeof parsedLine.id === "string" && parsedLine.id) lastId = parsedLine.id;
        outLines.push(JSON.stringify(parsedLine));
      }
      if (projectName) {
        const entryId = randomUUID().slice(0, 8);
        outLines.push(
          JSON.stringify({
            type: "custom",
            id: entryId,
            parentId: lastId,
            timestamp: nowIso,
            customType: "pi-project",
            data: { projectId: projectId ?? "", name: projectName, rel: "" },
          }),
        );
      }
      writeFileSync(sessionFile, `${outLines.join("\n")}\n`, { mode: 0o600 });
    } else {
      const header = { type: "session", version: 3, id: sessionId, timestamp: nowIso, cwd: targetCwd };
      const lines = [JSON.stringify(header)];
      if (projectName) {
        lines.push(
          JSON.stringify({
            type: "custom",
            id: randomUUID().slice(0, 8),
            parentId: null,
            timestamp: nowIso,
            customType: "pi-project",
            data: { projectId: projectId ?? "", name: projectName, rel: "" },
          }),
        );
      }
      writeFileSync(sessionFile, `${lines.join("\n")}\n`, { mode: 0o600 });
    }

    const label = typeof payload.label === "string" && payload.label.trim() ? payload.label.trim().slice(0, 64) : undefined;
    const handle = await this.spawner({
      cwd: targetCwd,
      sessionFile,
      sessionId,
      project: projectName,
      label,
      piBin: this.piBin,
      herdrBin: this.herdrBin,
    });

    return {
      status: 201,
      body: {
        ok: true,
        sessionId,
        device: this.device,
        cwd: targetCwd,
        project: projectName ?? null,
        ...handle,
      },
    };
  }

  private async handleResume(payload: MachineResumePayload): Promise<RemoteReply> {
    if (!this.allowSpawn) {
      return { status: 403, body: { error: "spawn_disabled", message: `Resuming sessions is disabled on ${this.device}.` } };
    }
    const sessionId = typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
    if (!sessionId) {
      return { status: 400, body: { error: "invalid_request", message: "sessionId is required." } };
    }
    const found = this.indexSessions().find((item) => item.summary.sessionId === sessionId);
    if (!found || !isWithinDir(found.filePath, this.sessionsDir)) {
      return { status: 404, body: { error: "session_not_found", message: `Session "${sessionId}" was not found on ${this.device}.` } };
    }

    let targetCwd = found.summary.cwd;
    if (!targetCwd || !this.isAllowedDir(targetCwd)) {
      if (found.summary.project) {
        const match = this.currentProjects().find((p) => p.name === found.summary.project);
        if (match?.path && this.isAllowedDir(match.path)) targetCwd = match.path;
      }
    }
    if (!targetCwd || !this.isAllowedDir(targetCwd)) {
      return { status: 403, body: { error: "cwd_not_allowed", message: `Session directory "${found.summary.cwd}" is not allowed on ${this.device}.` } };
    }
    targetCwd = safeRealpath(targetCwd);

    const handle = await this.spawner({
      cwd: targetCwd,
      sessionFile: found.filePath,
      sessionId: found.summary.sessionId,
      project: found.summary.project,
      label: found.summary.title ? clipText(found.summary.title, 40) : undefined,
      piBin: this.piBin,
      herdrBin: this.herdrBin,
    });

    return {
      status: 200,
      body: {
        ok: true,
        sessionId: found.summary.sessionId,
        device: this.device,
        cwd: targetCwd,
        project: found.summary.project ?? null,
        ...handle,
      },
    };
  }

  private setStatus(next: RemoteHostStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.onStatus?.(next);
  }

  private headers(json = false): Record<string, string> {
    const out: Record<string, string> = {};
    if (json) out["content-type"] = "application/json";
    if (this.token) out.authorization = `Bearer ${this.token}`;
    return out;
  }

  private async registerOnce(): Promise<"ok" | "disabled" | "retry"> {
    const projects = this.currentProjects();
    this.lastProjectsJson = JSON.stringify(projects);
    const meta: MachineMeta = {
      hostId: this.hostId,
      device: this.device,
      capabilities: {
        history: true,
        spawn: this.allowSpawn,
        resume: this.allowSpawn,
      },
      projects,
    };
    const res = await this.fetchImpl(`${this.baseUrl}/v1/remote/host/machine`, {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify(meta),
      signal: fetchSignal(this.pollAbort, 15_000),
    });
    if (res.status === 404) return "disabled";
    if (!res.ok) return "retry";
    this.lastRegisteredAt = Date.now();
    return "ok";
  }

  private async postReply(reqId: string, reply: RemoteReply): Promise<void> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/v1/remote/host/reply`, {
        method: "POST",
        headers: this.headers(true),
        body: JSON.stringify({
          hostId: this.hostId,
          reqId,
          status: reply.status,
          body: reply.body,
        }),
      });
      if (res.status === 413) {
        await this.fetchImpl(`${this.baseUrl}/v1/remote/host/reply`, {
          method: "POST",
          headers: this.headers(true),
          body: JSON.stringify({
            hostId: this.hostId,
            reqId,
            status: 413,
            body: { error: "payload_too_large", message: "Remote reply exceeded relay size limit." },
          }),
        });
      }
    } catch {
      // Controller RPC will time out if unreachable.
    }
  }

  private async runLoop(): Promise<void> {
    let backoffMs = 500;
    let reRegisteredAfterGone = false;
    while (!this.stopped) {
      this.pollAbort = new AbortController();
      try {
        if (!this.registered) {
          const outcome = await this.registerOnce();
          if (outcome === "disabled") {
            this.setStatus("disabled");
            await sleep(30_000, this.pollAbort.signal);
            continue;
          }
          if (outcome !== "ok") {
            this.setStatus("offline");
            await sleep(backoffMs, this.pollAbort.signal);
            backoffMs = Math.min(15_000, backoffMs * 2);
            continue;
          }
          this.registered = true;
          backoffMs = 500;
          this.setStatus("online");
        }

        const pollTimeoutMs = (this.pollWaitSec + 15) * 1000;
        const pollStartedAt = Date.now();
        const res = await this.fetchImpl(
          `${this.baseUrl}/v1/remote/host/poll?hostId=${encodeURIComponent(this.hostId)}&wait=${this.pollWaitSec}`,
          { method: "GET", headers: this.headers(), signal: fetchSignal(this.pollAbort, pollTimeoutMs) },
        );
        if (res.status === 404) {
          this.registered = false;
          this.setStatus("disabled");
          await sleep(30_000, this.pollAbort.signal);
          continue;
        }
        if (res.status === 410) {
          this.registered = false;
          if (!reRegisteredAfterGone) {
            reRegisteredAfterGone = true;
            continue;
          }
          this.setStatus("offline");
          await sleep(backoffMs, this.pollAbort.signal);
          backoffMs = Math.min(15_000, backoffMs * 2);
          continue;
        }
        if (!res.ok) {
          this.registered = false;
          this.setStatus("offline");
          await sleep(backoffMs, this.pollAbort.signal);
          backoffMs = Math.min(15_000, backoffMs * 2);
          continue;
        }
        reRegisteredAfterGone = false;
        backoffMs = 500;
        // If wall-clock time jumped (e.g. laptop sleep/wake), re-register on the next iteration in case the relay reaped us.
        if (Date.now() - pollStartedAt > pollTimeoutMs) {
          this.registered = false;
        }
        const data = (await res.json()) as { commands?: MachineCommand[] };
        for (const cmd of data.commands ?? []) {
          void this.handleCommand(cmd).then((reply) => this.postReply(cmd.reqId, reply));
        }
      } catch {
        if (this.stopped) break;
        this.registered = false;
        this.setStatus("offline");
        await sleep(backoffMs, this.pollAbort.signal);
        backoffMs = Math.min(15_000, backoffMs * 2);
      }
    }
  }
}

function fetchSignal(abort: AbortController | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return abort ? AbortSignal.any([abort.signal, timeout]) : timeout;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise) => {
    if (signal?.aborted) return resolvePromise();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    // Keep the timer ref'd so the standalone pi-sync-host process does not exit with code 0 during reconnect backoff;
    // stop() aborts the signal and clears the timer immediately.
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
