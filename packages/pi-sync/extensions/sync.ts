import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { ModelRuntime, resolveModelScopeWithDiagnostics, SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { configPaths, defaultDeviceLabel, loadConfig } from "../src/config.js";
import { projectFromEntries, projectOfCwd } from "../src/projects.js";
import { RemoteHost, type RemoteAnswerPayload, type RemoteHostStatus, type RemoteMessagePayload } from "../src/remote/host.js";
import { AgyLogin } from "../src/remote/agy-login.js";
import { listLoginProvidersOnMachine, loginProviderOnMachine, ProviderLogin } from "../src/remote/provider-login.js";
import { MachineUsage } from "../src/remote/usage.js";
import { readRemoteFile } from "../src/remote/files.js";
import { RemoteSubagentTracker, SUBAGENT_CHANNELS } from "../src/remote/subagents.js";
import { trimTranscriptEntries } from "../src/remote/transcript.js";

const REMOTE_ENTRY = "pi-remote-control";
const ALL_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
// Channel names belong to the packages that emit them (pi-summarize, @juicesharp/rpiv-ask-user-question);
// a wrong name fails silently.
const SUMMARIZE_WORKING = "pi-summarize:working";
const SUMMARIZE_ACTIVITY = "pi-summarize:activity";
const ASK_USER_PROMPT = "rpiv:ask-user:prompt";
const ASK_USER_ANSWER = "rpiv:ask-user:answer";
const ASK_USER_ANSWER_RESULT = "rpiv:ask-user:answer-result";
const ASK_USER_BLOCKED = "rpiv:ask-user:blocked";

// Built-in commands a remote controller can run. pi doesn't dispatch built-ins from
// sendUserMessage, so each one is mapped onto an extension API below.
const REMOTE_BUILTINS = [
  { name: "reload", description: "Reload extensions, skills, prompts, and resources", source: "pi" },
  { name: "compact", description: "Manually compact the session context", argumentHint: "[instructions]", source: "pi" },
  { name: "name", description: "Set the session display name", argumentHint: "<name>", source: "pi" },
  { name: "model", description: "Select model", argumentHint: "<provider/model>", source: "pi" },
  { name: "session", description: "Show session info and stats", source: "pi" },
] as const;

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && typeof block === "object" && (block as { type?: string }).type === "text" ? String((block as { text?: unknown }).text ?? "") : ""))
    .filter(Boolean)
    .join(" ");
}

function conversationTitle(ctx: ExtensionContext): string | undefined {
  const branch = ctx.sessionManager.getBranch() as Array<{
    type?: string;
    name?: string;
    message?: { role?: string; content?: unknown };
  }>;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
      return entry.name.trim();
    }
  }
  for (const entry of branch) {
    if (entry?.type === "message" && entry.message?.role === "user") {
      const text = extractMessageText(entry.message.content).replace(/\s+/g, " ").trim();
      if (text) return text.length > 80 ? `${text.slice(0, 79)}…` : text;
    }
  }
  return undefined;
}

export default function piSyncExtension(pi: ExtensionAPI): void {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const config = loadConfig(configPaths(agentDir));
  const deviceLabel = config.deviceLabel || defaultDeviceLabel(agentDir);

  let remoteHost: RemoteHost | undefined;
  let providerLogin: ProviderLogin | undefined;
  const agyLogin = new AgyLogin();
  const machineUsage = new MachineUsage({
    token: async (provider) => remoteCtx?.modelRegistry.getApiKeyForProvider(provider),
  });
  let remoteCtx: ExtensionContext | undefined;
  let pendingQuestion: { toolCallId: string; questions: unknown[] } | undefined;
  let waitingDialog: string | undefined;
  let pendingRemoteClientMsgId: string | undefined;
  let liveParentId: string | null = null;
  const subagents = new RemoteSubagentTracker();
  let warnedConfig = false;
  let restoreNotify: (() => void) | undefined;
  let ownNotice = false;
  // Steering and follow-up messages sent from pi-web while a turn runs. pi doesn't expose its queue,
  // so the controller's queued bubbles come from this list until pi delivers each message.
  let remoteQueue: Array<{ text: string; mode: "steer" | "followUp"; clientMessageId?: string }> = [];
  // before_agent_start already reported the prompt that starts a run; its message_start is a repeat.
  let promptReported = false;

  const pushQueue = () => {
    remoteHost?.pushEvent({
      type: "queue_update",
      steering: remoteQueue.filter((item) => item.mode === "steer").map((item) => item.text),
      followUp: remoteQueue.filter((item) => item.mode === "followUp").map((item) => item.text),
    });
  };

  /** Removes the queued remote message pi just delivered, so its pending bubble can resolve by id. */
  const takeQueued = (text: string) => {
    const index = remoteQueue.findIndex((item) => item.text.trim() === text.trim());
    if (index < 0) return undefined;
    const [item] = remoteQueue.splice(index, 1);
    pushQueue();
    return item;
  };

  const configuredUrl = () => config.serverUrl;

  const notify = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info") => {
    if (!ctx.hasUI) return;
    ownNotice = true;
    try {
      ctx.ui.notify(message, level);
    } catch {
      // Stale ctx during teardown.
    } finally {
      ownNotice = false;
    }
  };

  // ctx.ui is the runner's single UI object, so wrapping notify here also sees
  // other extensions' notices (for example /agy doctor output) and mirrors them
  // to the controller. pi-sync's own status notices stay local.
  const forwardNotices = (ctx: ExtensionContext) => {
    restoreNotify?.();
    restoreNotify = undefined;
    const ui = ctx.ui as { notify?: (message: string, level?: string) => void };
    const original = ui.notify;
    if (typeof original !== "function") return;
    const wrapped = function (this: unknown, message: string, level?: string) {
      if (!ownNotice && remoteHost) {
        remoteHost.pushEvent({ type: "notify", message: String(message ?? ""), level: level || "info" });
      }
      return original.call(this, message, level);
    };
    try {
      ui.notify = wrapped;
    } catch {
      return;
    }
    restoreNotify = () => {
      if (ui.notify === wrapped) ui.notify = original;
    };
  };

  const modelLabel = (ctx: ExtensionContext): string | undefined => {
    const model = ctx.model as { provider?: string; id?: string } | undefined;
    if (!model?.id) return undefined;
    return model.provider ? `${model.provider}/${model.id}` : model.id;
  };

  const thinkingLevelsFor = (ctx: ExtensionContext): string[] => {
    const model = ctx.model as { reasoning?: boolean } | undefined;
    return model?.reasoning === false ? ["off"] : [...ALL_THINKING_LEVELS];
  };

  const detectProject = (ctx: ExtensionContext): string | undefined => {
    const branch = ctx.sessionManager.getBranch() as Array<{ type?: string; customType?: string; data?: Record<string, unknown> }>;
    return projectFromEntries(branch) ?? projectOfCwd(ctx.cwd)?.name;
  };

  const contextSnapshot = (ctx: ExtensionContext) => {
    const model = (ctx.model ?? {}) as { contextWindow?: number; provider?: string; id?: string };
    const usageHint = ctx.getContextUsage?.();
    const window = Number(model.contextWindow ?? usageHint?.contextWindow) || null;
    const branch = ctx.sessionManager.getBranch() as Array<{
      type?: string;
      message?: { role?: string; usage?: { input?: number; cacheRead?: number; cacheWrite?: number } };
    }>;
    const lastAssistant = [...branch]
      .reverse()
      .find((entry) => entry?.type === "message" && entry.message?.role === "assistant" && entry.message?.usage);
    const usage = lastAssistant?.message?.usage;
    const input = Number(usage?.input) || 0;
    const cacheRead = Number(usage?.cacheRead) || 0;
    const cacheWrite = Number(usage?.cacheWrite) || 0;
    const used = usage
      ? input + cacheRead + cacheWrite
      : typeof usageHint?.tokens === "number"
        ? usageHint.tokens
        : null;
    return {
      window,
      used,
      remaining: window && used != null ? Math.max(0, window - used) : null,
      percent: window && used != null ? Math.min(100, Math.round((used / window) * 100)) : null,
      input,
      cacheRead,
      cacheWrite,
      model: modelLabel(ctx) ?? null,
    };
  };

  const remoteStatePatch = (ctx: ExtensionContext, extra: Record<string, unknown> = {}) => {
    const project = detectProject(ctx);
    return {
      ...(project ? { project } : {}),
      title: conversationTitle(ctx),
      model: modelLabel(ctx),
      thinkingLevel: String(pi.getThinkingLevel?.() ?? "off"),
      thinkingLevels: thinkingLevelsFor(ctx),
      context: contextSnapshot(ctx),
      ...extra,
    };
  };

  const remotePreference = (ctx: ExtensionContext): boolean | undefined => {
    const marker = [...ctx.sessionManager.getBranch()]
      .reverse()
      .find((entry) => entry.type === "custom" && (entry as { customType?: string }).customType === REMOTE_ENTRY) as { data?: { enabled?: unknown } } | undefined;
    return typeof marker?.data?.enabled === "boolean" ? marker.data.enabled : undefined;
  };

  const setRemoteStatus = (ctx: ExtensionContext | undefined, status?: RemoteHostStatus) => {
    if (!ctx?.hasUI) return;
    try {
      const label = status === "online"
        ? "remote: on"
        : status === "offline"
          ? "remote: offline"
          : status === "connecting"
            ? "remote: connecting"
            : undefined;
      ctx.ui.setStatus("pi-remote", label);
    } catch {
      // Stale ctx during teardown.
    }
  };

  const stopRemoteHost = async (ctx?: ExtensionContext) => {
    const active = remoteHost;
    agyLogin.stop();
    providerLogin?.stop();
    providerLogin = undefined;
    machineUsage.stop();
    const prevCtx = ctx ?? remoteCtx;
    remoteHost = undefined;
    remoteCtx = undefined;
    pendingQuestion = undefined;
    waitingDialog = undefined;
    pendingRemoteClientMsgId = undefined;
    remoteQueue = [];
    promptReported = false;
    liveParentId = null;
    restoreNotify?.();
    restoreNotify = undefined;
    setRemoteStatus(prevCtx, undefined);
    if (active) await active.stop().catch(() => undefined);
  };

  const shouldRemoteControl = (ctx: ExtensionContext): boolean => {
    if (!configuredUrl() || !ctx.hasUI || process.env.PI_ROLE) return false;
    const pref = remotePreference(ctx);
    if (pref === false) return false;
    if (pref === true) return true;
    return config.remoteControl;
  };

  const answerAskUser = (payload: RemoteAnswerPayload): Promise<{ status: number; body: unknown }> => {
    const body = (payload.body && typeof payload.body === "object" ? payload.body : {}) as Record<string, unknown>;
    const toolCallId = typeof body.toolCallId === "string" && body.toolCallId
      ? body.toolCallId
      : pendingQuestion?.toolCallId;
    if (!toolCallId) {
      return Promise.resolve({ status: 409, body: { error: "stale_extension_ui_request", message: "No open questionnaire on this host." } });
    }
    const verdictId = randomUUID();
    return new Promise((resolve) => {
      let settled = false;
      const done = (status: number, resBody: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        resolve({ status, body: resBody });
      };
      const unsubscribe = pi.events.on(ASK_USER_ANSWER_RESULT, (raw: unknown) => {
        const res = raw as { ok?: boolean; code?: string; reason?: string; requestId?: string };
        if (res?.requestId !== verdictId) return;
        if (res.ok) done(200, { ok: true });
        else {
          const status = res.code === "not_found" ? 409 : 400;
          done(status, { error: res.code || "invalid_answer", message: res.reason || "Answer was rejected." });
        }
      });
      const timer = setTimeout(() => done(504, { error: "answer_timeout", message: "Timed out waiting for questionnaire verdict." }), 3_000);
      timer.unref?.();
      pi.events.emit(ASK_USER_ANSWER, {
        toolCallId,
        requestId: verdictId,
        ...(body.cancel === true || body.cancelled === true ? { cancel: true } : {}),
        ...(Array.isArray(body.answers) ? { answers: body.answers } : {}),
        ...(typeof body.globalNote === "string" ? { globalNote: body.globalNote } : {}),
      });
    });
  };

  const remoteCommands = () => {
    const result: Array<{ name: string; description?: string; argumentHint?: string; source: string }> = REMOTE_BUILTINS.map((c) => ({ ...c }));
    const seen = new Set(result.map((c) => c.name));
    for (const command of pi.getCommands()) {
      if (seen.has(command.name)) continue;
      seen.add(command.name);
      result.push({ name: command.name, ...(command.description ? { description: command.description } : {}), source: String(command.source) });
    }
    return result;
  };

  /** The `enabledModels` setting as it is on disk now. pi resolves ctx.scopedModels once at session start, so it goes stale. */
  const enabledModelsNow = async (ctx: ExtensionContext) => {
    // --models overrides the setting for the life of the process.
    if (process.argv.some((arg) => arg === "--models" || arg.startsWith("--models="))) return [];
    try {
      const patterns = SettingsManager.create(ctx.cwd, agentDir, { projectTrusted: ctx.isProjectTrusted() }).getEnabledModels();
      if (!patterns?.length) return [];
      const catalog = { getAvailable: async () => ctx.modelRegistry.getAvailable() };
      const { scopedModels } = await resolveModelScopeWithDiagnostics(
        patterns,
        catalog as unknown as Parameters<typeof resolveModelScopeWithDiagnostics>[1],
      );
      return scopedModels.map((entry) => entry.model);
    } catch {
      return [];
    }
  };

  /** The models this session can use: the enabled set, else its scoped set, else everything available. */
  const remoteModels = async (ctx: ExtensionContext) => {
    const enabled = await enabledModelsNow(ctx);
    const scoped = enabled.length ? enabled : (ctx.scopedModels ?? []).map((entry) => entry.model);
    const models = scoped.length ? scoped : ctx.modelRegistry.getAvailable();
    const seen = new Set<string>();
    const result: Array<{ id: string; provider: string; label: string }> = [];
    for (const model of ctx.model ? [...models, ctx.model] : models) {
      const id = `${model.provider}/${model.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      result.push({ id, provider: model.provider, label: model.name || model.id });
    }
    return result;
  };

  const sessionSummary = (ctx: ExtensionContext) => {
    const context = contextSnapshot(ctx);
    const lines = [
      `Device: ${deviceLabel}`,
      `Directory: ${ctx.cwd}`,
      `Session: ${ctx.sessionManager.getSessionId()}`,
      `Model: ${modelLabel(ctx) ?? "none"} (thinking ${String(pi.getThinkingLevel?.() ?? "off")})`,
      context.percent != null ? `Context: ${context.percent}% of ${context.window} tokens` : "Context: unknown",
      `Entries: ${ctx.sessionManager.getBranch().length}`,
    ];
    const file = ctx.sessionManager.getSessionFile?.();
    if (file) lines.push(`File: ${file}`);
    return lines.join("\n");
  };

  const runRemoteCommand = async (ctx: ExtensionContext, payload: RemoteMessagePayload) => {
    const text = typeof payload.text === "string" ? payload.text.trim() : "";
    const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!match) return { status: 400, body: { error: "invalid_slash_command", message: "Commands start with /." } };
    const [, name, rawArgs = ""] = match;
    const args = rawArgs.trim();
    const idle = ctx.isIdle();
    const busy = { status: 409, body: { error: "command_busy", message: `Wait for the current response to finish before running /${name}.` } };
    switch (name) {
      case "reload":
        if (!idle) return busy;
        // Reply first: the reload tears down this extension and its relay connection.
        setTimeout(() => {
          try {
            pi.sendUserMessage("/remote reload", { expandPromptTemplates: true });
          } catch {
            // The session ended before the reload ran.
          }
        }, 150);
        return { status: 200, body: { action: "notice", title: "Reload", message: `Reloading on ${deviceLabel}. The session reconnects in a few seconds.` } };
      case "compact":
        if (!idle) return busy;
        ctx.compact(args ? { customInstructions: args } : undefined);
        return { status: 200, body: { action: "notice", title: "Compact", message: "Compaction started." } };
      case "name":
        if (!args) return { status: 400, body: { error: "command_usage", message: "Usage: /name <name>" } };
        pi.setSessionName(args);
        return { status: 200, body: { action: "notice", title: "Name", message: `Session renamed to “${args}”.` } };
      case "model":
        return { status: 200, body: { action: "model-picker" } };
      case "session":
        return { status: 200, body: { action: "notice", title: "Session", message: sessionSummary(ctx) } };
    }
    const command = pi.getCommands().find((c) => c.name === name);
    if (!command) {
      return { status: 400, body: { error: "unknown_slash_command", message: `/${name} isn't available remotely on ${deviceLabel}.` } };
    }
    if (command.source === "extension") {
      // Extension commands run outside a turn, so pi only accepts them while idle.
      if (!idle) return busy;
      pi.sendUserMessage(text, { expandPromptTemplates: true });
      return { status: 200, body: { action: "notice", title: `/${name}`, message: `Ran /${name} on ${deviceLabel}.` } };
    }
    // Skills and prompt templates expand into a prompt, so they queue like a message.
    const mode = payload.mode === "steer" || payload.mode === "followUp" ? payload.mode : "prompt";
    if (!idle && mode === "prompt") return busy;
    pi.sendUserMessage(text, idle ? { expandPromptTemplates: true } : { expandPromptTemplates: true, deliverAs: mode === "steer" ? "steer" : "followUp" });
    return { status: 200, body: { action: "notice", notice: false, message: "" } };
  };

  const unsavedMessage = (host: RemoteHost, ctx: ExtensionContext) => {
    const message = host.streamingMessage();
    if (!message || (message.ended && ctx.sessionManager.getLeafId?.() !== message.parentId)) return null;
    return { seq: message.seq, parentId: message.parentId, text: message.text, thinking: message.thinking };
  };

  const startRemoteHost = async (ctx: ExtensionContext) => {
    await stopRemoteHost(ctx);
    const url = configuredUrl();
    if (!url || !ctx.hasUI) return;
    const sessionId = ctx.sessionManager.getSessionId();
    remoteCtx = ctx;
    forwardNotices(ctx);
    const login = providerLogin = new ProviderLogin((providerId, authType, interaction) => loginProviderOnMachine(
      () => ModelRuntime.create({ refreshOnCreate: false, signal: interaction.signal }),
      ctx.modelRegistry,
      providerId,
      authType,
      interaction,
    ));
    const host: RemoteHost = new RemoteHost({
      baseUrl: url,
      token: process.env.PI_SYNC_TOKEN?.trim() || undefined,
      meta: {
        sessionId,
        device: deviceLabel,
        cwd: ctx.cwd,
        ...remoteStatePatch(ctx),
        streaming: !ctx.isIdle(),
        ...(pendingQuestion ? { pendingQuestion } : {}),
        ...(waitingDialog ? { waitingDialog } : {}),
      },
      onStatus: (status) => {
        if (remoteHost !== host) return;
        setRemoteStatus(ctx, status);
      },
      handlers: {
        onTranscript: () => {
          const trimmed = trimTranscriptEntries(ctx.sessionManager.getBranch());
          return {
            status: 200,
            body: {
              sessionId,
              device: deviceLabel,
              cwd: ctx.cwd,
              ...remoteStatePatch(ctx),
              model: modelLabel(ctx) ?? null,
              streaming: !ctx.isIdle(),
              pendingQuestion: pendingQuestion ?? null,
              waitingDialog: waitingDialog ?? null,
              entries: trimmed.entries,
              ...(trimmed.truncated
                ? { truncated: true, omittedEntries: trimmed.omittedEntries, totalEntries: trimmed.totalEntries }
                : {}),
              streamingMessage: unsavedMessage(host, ctx),
              subagents: subagents.snapshot(),
            },
          };
        },
        onMessage: async (payload: RemoteMessagePayload) => {
          if (payload.op === "commands") return { status: 200, body: { commands: remoteCommands() } };
          if (payload.op === "models") return { status: 200, body: { models: await remoteModels(ctx) } };
          if (payload.op === "provider_login_providers") {
            const providers = await listLoginProvidersOnMachine(
              () => ModelRuntime.create({ refreshOnCreate: false }),
              async () => {
                const statusReply = await agyLogin.status();
                if (statusReply.status !== 200 || !statusReply.body || typeof statusReply.body !== "object") return null;
                const body = statusReply.body as { installed?: unknown; signedIn?: unknown; account?: unknown };
                return {
                  installed: body.installed === true,
                  signedIn: body.signedIn === true,
                  ...(typeof body.account === "string" ? { account: body.account } : {}),
                };
              },
            );
            return { status: 200, body: { providers } };
          }
          if (
            payload.op === "provider_login_start" ||
            payload.op === "provider_login_state" ||
            payload.op === "provider_login_input" ||
            payload.op === "provider_login_cancel"
          ) {
            return login.handle(payload, host.hostId, remoteHost === host && ctx.isIdle());
          }
          if (payload.op === "agy_status") return agyLogin.status();
          if (payload.op === "agy_login") return agyLogin.start();
          if (payload.op === "agy_code") return agyLogin.code(payload.loginId, payload.code);
          if (payload.op === "agy_login_state") return agyLogin.state(payload.loginId);
          if (payload.op === "agy_cancel") return agyLogin.cancel(payload.loginId);
          if (payload.op === "usage") return machineUsage.report(payload.refresh === true);
          if (payload.op === "command") return runRemoteCommand(ctx, payload);
          if (payload.op === "read_file") return readRemoteFile(ctx.cwd, payload.path);
          const text = typeof payload.text === "string" ? payload.text : "";
          const images = Array.isArray(payload.images) ? payload.images : [];
          if (!text.trim() && images.length === 0) {
            return { status: 400, body: { error: "empty_message", message: "Message text or image is required." } };
          }
          const idle = ctx.isIdle();
          const mode = payload.mode === "steer" || payload.mode === "followUp" ? payload.mode : "prompt";
          if (!idle && mode === "prompt") {
            return { status: 409, body: { error: "session_busy", message: "Session is currently running a turn." } };
          }
          const content = images.length > 0
            ? [...(text ? [{ type: "text" as const, text }] : []), ...(images as any[])]
            : text;
          const queued = idle ? undefined : { text, mode: mode === "steer" ? "steer" as const : "followUp" as const, clientMessageId: payload.clientMessageId };
          if (queued) remoteQueue.push(queued);
          else pendingRemoteClientMsgId = payload.clientMessageId;
          try {
            pi.sendUserMessage(content as any, queued ? { deliverAs: queued.mode } : undefined);
            if (queued) pushQueue();
            notify(ctx, "Remote prompt received from pi-web.", "info");
            return { status: 200, body: { ok: true } };
          } catch (error) {
            if (queued) remoteQueue = remoteQueue.filter((item) => item !== queued);
            pendingRemoteClientMsgId = undefined;
            return { status: 409, body: { error: "send_failed", message: error instanceof Error ? error.message : String(error) } };
          }
        },
        onStop: () => {
          ctx.abort();
          return { status: 200, body: { ok: true } };
        },
        onAnswerQuestion: (payload) => answerAskUser(payload),
        onSetThinking: (payload) => {
          const requested = typeof payload?.level === "string" ? payload.level.trim() : "off";
          if (!ALL_THINKING_LEVELS.includes(requested as (typeof ALL_THINKING_LEVELS)[number])) {
            return { status: 400, body: { error: "invalid_thinking_level", message: `Unsupported thinking level "${requested}".` } };
          }
          pi.setThinkingLevel(requested as ReturnType<ExtensionAPI["getThinkingLevel"]>);
          const level = String(pi.getThinkingLevel());
          const levels = thinkingLevelsFor(ctx);
          remoteHost?.updateMeta({ thinkingLevel: level, thinkingLevels: levels });
          remoteHost?.pushEvent({ type: "session_meta", thinkingLevel: level, thinkingLevels: levels });
          return { status: 200, body: { level, levels, supported: levels.length > 1 } };
        },
        onSetModel: async (payload) => {
          const ref = typeof payload?.model === "string" ? payload.model.trim() : "";
          const slash = ref.indexOf("/");
          const candidate = slash > 0 ? ctx.modelRegistry.find(ref.slice(0, slash), ref.slice(slash + 1)) : undefined;
          if (!candidate) {
            return { status: 400, body: { error: "model_unavailable", message: `Model "${ref}" is not available on ${deviceLabel}.` } };
          }
          const ok = await pi.setModel(candidate);
          if (!ok) {
            return { status: 400, body: { error: "model_unavailable", message: `Could not switch to model "${ref}" on ${deviceLabel}.` } };
          }
          const patch = remoteStatePatch(ctx);
          remoteHost?.updateMeta(patch);
          remoteHost?.pushEvent({ type: "session_meta", ...patch });
          return { status: 200, body: { ok: true, model: patch.model } };
        },
        onClose: () => {
          if (!ctx.isIdle()) {
            return {
              status: 409,
              body: { error: "session_streaming", message: "Stop the current response before closing this session." },
            };
          }
          notify(ctx, "Closing session from pi-web…", "info");
          setTimeout(() => ctx.shutdown(), 100);
          return { status: 200, body: { ok: true } };
        },
      },
    });
    remoteHost = host;
    host.start();
  };

  pi.events.on(SUMMARIZE_WORKING, (raw: unknown) => {
    if (!remoteHost) return;
    const text = (raw as { text?: unknown })?.text;
    remoteHost.pushEvent({ type: "working_message", message: typeof text === "string" && text ? text : null });
  });

  pi.events.on(SUMMARIZE_ACTIVITY, (raw: unknown) => {
    if (!remoteHost || !remoteCtx) return;
    const data = (raw as { data?: Record<string, unknown> })?.data;
    if (!data || typeof data.text !== "string") return;
    const branch = remoteCtx.sessionManager.getBranch() as Array<{ id?: string; type?: string; customType?: string; timestamp?: string; data?: Record<string, unknown> }>;
    const matched = [...branch]
      .reverse()
      .find((entry) => entry.type === "custom" && entry.customType === "pi-summarize" && entry.data?.at === data.at && entry.data?.text === data.text);
    const entry = matched ?? { id: randomUUID(), type: "custom", customType: "pi-summarize", timestamp: new Date().toISOString(), data };
    remoteHost.pushEvent({ type: "summary", entry });
  });

  pi.events.on(ASK_USER_PROMPT, (raw: unknown) => {
    const payload = raw as { toolCallId?: string; questions?: unknown[] };
    if (!payload?.toolCallId || !Array.isArray(payload.questions)) return;
    pendingQuestion = { toolCallId: payload.toolCallId, questions: payload.questions };
    waitingDialog = undefined;
    if (remoteHost) {
      remoteHost.updateMeta({ pendingQuestion, waitingDialog: "" });
      remoteHost.pushEvent({ type: "ask_user_prompt", toolCallId: payload.toolCallId, questions: payload.questions });
    }
  });

  pi.events.on(ASK_USER_BLOCKED, (raw: unknown) => {
    const payload = raw as { active?: boolean; toolCallId?: string };
    if (payload?.active !== false) return;
    if (pendingQuestion && (!payload.toolCallId || pendingQuestion.toolCallId === payload.toolCallId)) {
      const closedId = pendingQuestion.toolCallId;
      pendingQuestion = undefined;
      if (remoteHost) {
        remoteHost.updateMeta({ pendingQuestion: null });
        remoteHost.pushEvent({ type: "ask_user_cleared", toolCallId: closedId });
      }
    }
  });

  for (const channel of SUBAGENT_CHANNELS) {
    const eventType = channel.slice("subagents:".length);
    pi.events.on(channel, (raw: unknown) => {
      const data = subagents.applyEvent(eventType, raw);
      if (data && remoteHost) {
        remoteHost.pushEvent({ type: "subagent_activity", eventType, data });
      }
    });
  }

  pi.registerCommand("remote", {
    description: "Enable, disable, or inspect remote control for this session",
    handler: async (args, ctx) => {
      const [sub = "status"] = args.trim().split(/\s+/);
      if (sub === "on") {
        const url = configuredUrl();
        if (!url) {
          notify(ctx, "Set serverUrl in pi-sync.json (or PI_SYNC_SERVER_URL) before using /remote.", "error");
          return;
        }
        pi.appendEntry(REMOTE_ENTRY, { enabled: true });
        await startRemoteHost(ctx);
        notify(ctx, `Remote control enabled for this session on “${deviceLabel}”.`, "info");
        return;
      }
      if (sub === "off") {
        await stopRemoteHost(ctx);
        pi.appendEntry(REMOTE_ENTRY, { enabled: false });
        notify(ctx, "Remote control disabled for this session.", "info");
        return;
      }
      if (sub === "reload") {
        // Lets a remote controller reach pi's built-in reload, which needs a command context.
        await ctx.reload();
        return;
      }
      if (sub === "status" || sub === "") {
        const state = remoteHost ? remoteHost.getStatus() : "off";
        const project = detectProject(ctx);
        const suffix = project ? `, project “${project}”` : "";
        notify(ctx, `Remote control: ${state} (device “${deviceLabel}”${suffix}). Use /remote on or /remote off.`, "info");
        return;
      }
      notify(ctx, "Usage: /remote [on|off|status|reload]", "error");
    },
  });

  const onSessionReady = (ctx: ExtensionContext) => {
    if (!warnedConfig && config.problems.length > 0) {
      warnedConfig = true;
      notify(ctx, `pi-sync config: ${config.problems.join("; ")}`, "warning");
    }
    if (shouldRemoteControl(ctx)) void startRemoteHost(ctx);
    else void stopRemoteHost(ctx);
  };

  pi.on("session_start", async (_event, ctx) => {
    subagents.captureParent(ctx.sessionManager.getLeafId?.());
    onSessionReady(ctx);
  });

  pi.on("agent_start", async (_event, ctx) => {
    subagents.captureParent(ctx.sessionManager.getLeafId?.());
    if (!remoteHost) return;
    remoteHost.updateMeta(remoteStatePatch(ctx, { streaming: true }));
    remoteHost.pushEvent({ type: "turn_start" });
  });

  pi.on("before_agent_start", async (event) => {
    if (!remoteHost || (event as { messageType?: string }).messageType === "custom") return;
    // A follow-up can start its own run; it then arrives here rather than as a mid-run message.
    const clientMessageId = pendingRemoteClientMsgId ?? takeQueued(event.prompt ?? "")?.clientMessageId;
    pendingRemoteClientMsgId = undefined;
    promptReported = true;
    remoteHost.pushEvent({
      type: "user_message",
      text: event.prompt ?? "",
      images: event.images ?? [],
      ...(clientMessageId ? { clientMessageId } : {}),
      at: Date.now(),
    });
  });

  pi.on("message_start", async (event, ctx) => {
    if (!remoteHost) return;
    const role = (event as { message?: { role?: string } }).message?.role;
    if (role === "user") {
      if (promptReported) {
        promptReported = false;
        return;
      }
      // A steering or follow-up message pi delivered mid-run, from pi-web or the local terminal.
      const content = (event as { message?: { content?: unknown } }).message?.content;
      const text = extractMessageText(content);
      const images = Array.isArray(content) ? content.filter((block) => (block as { type?: string })?.type === "image") : [];
      const queued = takeQueued(text);
      remoteHost.pushEvent({
        type: "user_message",
        text,
        images,
        ...(queued?.clientMessageId ? { clientMessageId: queued.clientMessageId } : {}),
        at: Date.now(),
      });
      return;
    }
    if (role === "assistant") {
      promptReported = false;
      liveParentId = ctx.sessionManager.getLeafId?.() ?? null;
      remoteHost.pushEvent({ type: "message_start", role: "assistant", parentId: liveParentId });
    }
  });

  pi.on("message_update", async (event) => {
    if (!remoteHost) return;
    const e = (event as { assistantMessageEvent?: { type?: string; delta?: string } }).assistantMessageEvent;
    const parent = liveParentId ? { parentId: liveParentId } : {};
    if (e?.type === "text_delta" && e.delta) remoteHost.pushEvent({ type: "text_delta", delta: e.delta, ...parent });
    else if (e?.type === "thinking_delta" && e.delta) remoteHost.pushEvent({ type: "thinking_delta", delta: e.delta, ...parent });
  });

  pi.on("message_end", async (event) => {
    if (!remoteHost) return;
    const role = (event as { message?: { role?: string } }).message?.role;
    if (role === "assistant") {
      liveParentId = null;
      remoteHost.pushEvent({ type: "message_end", role: "assistant" });
    }
  });

  pi.on("tool_execution_start", async (event, ctx) => {
    subagents.captureParent(ctx.sessionManager.getLeafId?.());
    if (!remoteHost) return;
    const e = event as { toolCallId?: string; toolName?: string; args?: unknown };
    remoteHost.pushEvent({ type: "tool_start", toolId: e.toolCallId, name: e.toolName, args: e.args });
  });

  pi.on("tool_execution_end", async (event) => {
    if (!remoteHost) return;
    const e = event as { toolCallId?: string; toolName?: string; isError?: boolean; result?: unknown };
    remoteHost.pushEvent({ type: "tool_end", toolId: e.toolCallId, name: e.toolName, ok: !e.isError, result: e.result });
  });

  pi.on("ui_prompt_start", async (event) => {
    if (!remoteHost || pendingQuestion) return;
    const title = typeof (event as { title?: unknown })?.title === "string" ? (event as { title: string }).title : "Waiting for input on local terminal";
    waitingDialog = title;
    remoteHost.updateMeta({ waitingDialog: title });
    remoteHost.pushEvent({ type: "waiting_dialog", title });
  });

  pi.on("ui_prompt_end", async () => {
    if (!remoteHost || !waitingDialog) return;
    waitingDialog = undefined;
    remoteHost.updateMeta({ waitingDialog: "" });
    remoteHost.pushEvent({ type: "waiting_dialog", title: "" });
  });

  const emitMeta = (ctx: ExtensionContext) => {
    if (!remoteHost) return;
    const patch = remoteStatePatch(ctx);
    remoteHost.updateMeta(patch);
    remoteHost.pushEvent({ type: "session_meta", ...patch });
  };

  pi.on("session_info_changed", async (_event, ctx) => emitMeta(ctx));
  pi.on("model_select", async (_event, ctx) => emitMeta(ctx));
  pi.on("thinking_level_select", async (_event, ctx) => emitMeta(ctx));
  pi.on("turn_end", async (_event, ctx) => emitMeta(ctx));

  pi.on("agent_settled", async (_event, ctx) => {
    if (!remoteHost) return;
    const patch = remoteStatePatch(ctx, { streaming: false });
    remoteHost.updateMeta(patch);
    remoteHost.pushEvent({ type: "session_meta", ...patch });
    remoteHost.pushEvent({ type: "turn_end", ok: true });
    // Settled means pi delivered or dropped everything queued (for example after a stop).
    promptReported = false;
    if (remoteQueue.length) {
      remoteQueue = [];
      pushQueue();
    }
  });

  pi.on("session_before_switch", async (_event, ctx) => {
    subagents.clear();
    await stopRemoteHost(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    subagents.clear();
    await stopRemoteHost(ctx);
  });
}
