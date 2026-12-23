import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { configPaths, defaultDeviceLabel, loadConfig } from "../src/config.js";
import { projectFromEntries, projectOfCwd } from "../src/projects.js";
import { RemoteHost, type RemoteAnswerPayload, type RemoteHostStatus, type RemoteMessagePayload } from "../src/remote/host.js";
import { trimTranscriptEntries } from "../src/remote/transcript.js";

const REMOTE_ENTRY = "pi-remote-control";
const ALL_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
const SUMMARIZE_WORKING = "pi-summarize:working-message";
const SUMMARIZE_ACTIVITY = "pi-summarize:activity";
const ASK_USER_PROMPT = "ask-user-question:prompt";
const ASK_USER_ANSWER = "ask-user-question:answer";
const ASK_USER_ANSWER_RESULT = "ask-user-question:answer-result";
const ASK_USER_BLOCKED = "ask-user-question:blocked";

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
  let remoteCtx: ExtensionContext | undefined;
  let pendingQuestion: { toolCallId: string; questions: unknown[] } | undefined;
  let waitingDialog: string | undefined;
  let pendingRemoteClientMsgId: string | undefined;
  let liveParentId: string | null = null;
  let warnedConfig = false;

  const configuredUrl = () => config.serverUrl;

  const notify = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info") => {
    if (!ctx.hasUI) return;
    try {
      ctx.ui.notify(message, level);
    } catch {
      // Stale ctx during teardown.
    }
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
    const prevCtx = ctx ?? remoteCtx;
    remoteHost = undefined;
    remoteCtx = undefined;
    pendingQuestion = undefined;
    waitingDialog = undefined;
    pendingRemoteClientMsgId = undefined;
    liveParentId = null;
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
            },
          };
        },
        onMessage: async (payload: RemoteMessagePayload) => {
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
          pendingRemoteClientMsgId = payload.clientMessageId;
          try {
            pi.sendUserMessage(content as any, idle ? undefined : { deliverAs: mode === "steer" ? "steer" : "followUp" });
            notify(ctx, "Remote prompt received from pi-web.", "info");
            return { status: 200, body: { ok: true } };
          } catch (error) {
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
      if (sub === "status" || sub === "") {
        const state = remoteHost ? remoteHost.getStatus() : "off";
        const project = detectProject(ctx);
        const suffix = project ? `, project “${project}”` : "";
        notify(ctx, `Remote control: ${state} (device “${deviceLabel}”${suffix}). Use /remote on or /remote off.`, "info");
        return;
      }
      notify(ctx, "Usage: /remote [on|off|status]", "error");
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

  pi.on("session_start", async (_event, ctx) => onSessionReady(ctx));

  pi.on("agent_start", async (_event, ctx) => {
    if (!remoteHost) return;
    remoteHost.updateMeta(remoteStatePatch(ctx, { streaming: true }));
    remoteHost.pushEvent({ type: "turn_start" });
  });

  pi.on("before_agent_start", async (event) => {
    if (!remoteHost || (event as { messageType?: string }).messageType === "custom") return;
    const clientMessageId = pendingRemoteClientMsgId;
    pendingRemoteClientMsgId = undefined;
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
    if (role === "assistant") {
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

  pi.on("tool_execution_start", async (event) => {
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
  });

  pi.on("session_before_switch", async (_event, ctx) => {
    await stopRemoteHost(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    await stopRemoteHost(ctx);
  });
}
