import type { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AuthEvent, AuthInteraction, AuthPrompt, AuthType } from "@earendil-works/pi-ai";
import type { RemoteMessagePayload, RemoteReply } from "./host.js";

const CODEX_PROVIDER = "openai-codex";
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const LOGIN_ID_RE = /^[a-f0-9-]{36}$/;
const LEASE_MS = 45_000;
const FLOW_MS = 15 * 60_000;
const MAX_TEXT = 600;
const MAX_INPUT_VALUE = 4_096;
const MAX_NOTICES = 5;
const HEADLESS_SELECT: Readonly<Record<string, string>> = {
  "openai-codex": "device_code",
  anthropic: "copy_code",
};

export type PublicAuthNotification =
  | { type: "auth_url"; url: string; instructions: string }
  | { type: "device_code"; verificationUri: string; userCode: string; intervalSeconds?: number; expiresInSeconds?: number }
  | { type: "info"; message: string; links?: { url: string; label: string }[] }
  | { type: "progress"; message: string };

export interface PublicAuthPrompt {
  id: string;
  type: "text" | "secret" | "select" | "manual_code";
  message: string;
  placeholder?: string;
  options?: { id: string; label: string; description?: string }[];
}

export interface MachineLoginProvider {
  id: string;
  name: string;
  configured: boolean;
  sourceLabel: string | null;
  authMethods: { id: AuthType; label: string; subscription: boolean }[];
  installed?: boolean;
}

interface PendingPrompt {
  prompt: PublicAuthPrompt;
  resolve: (value: string) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

interface Login {
  id: string;
  providerId: string;
  authType: AuthType;
  controller: AbortController;
  state: "pending" | "complete" | "error" | "cancelled";
  error?: "login_expired" | "login_failed" | "login_unsupported";
  notification?: PublicAuthNotification;
  notices: PublicAuthNotification[];
  promptSequence: number;
  pendingPrompt?: PendingPrompt;
  deadline: number;
  timer?: ReturnType<typeof setTimeout>;
}

type LoginLocally = (providerId: string, authType: AuthType, interaction: AuthInteraction) => Promise<unknown>;
type AgyStatusSnapshot = { installed: boolean; signedIn: boolean; account?: string };

const ok = (body: Record<string, unknown>): RemoteReply => ({ status: 200, body });
const error = (status: number, code: string): RemoteReply => ({ status, body: { error: code } });

function clipped(value: unknown, max = MAX_TEXT): string {
  return String(value ?? "").slice(0, max);
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function sanitizeNotification(event: AuthEvent): { ok: true; value: PublicAuthNotification } | { ok: false } {
  if (!event || typeof event.type !== "string") return { ok: false };
  if (event.type === "auth_url") {
    const url = safeHttpUrl(event.url);
    if (!url) return { ok: false };
    return {
      ok: true,
      value: {
        type: "auth_url",
        url,
        instructions: clipped(event.instructions || "Complete authentication in your browser."),
      },
    };
  }
  if (event.type === "device_code") {
    const verificationUri = safeHttpUrl(event.verificationUri);
    const userCode = typeof event.userCode === "string" ? event.userCode.trim() : "";
    if (!verificationUri || !userCode || userCode.length > 64 || /\s/.test(userCode) || hasControlChar(userCode)) {
      return { ok: false };
    }
    return {
      ok: true,
      value: {
        type: "device_code",
        verificationUri,
        userCode,
        ...(Number.isFinite(event.intervalSeconds) ? { intervalSeconds: event.intervalSeconds } : {}),
        ...(Number.isFinite(event.expiresInSeconds) ? { expiresInSeconds: event.expiresInSeconds } : {}),
      },
    };
  }
  if (event.type === "info" || event.type === "progress") {
    const message = clipped(event.message);
    if (!message) return { ok: false };
    if (event.type === "info" && Array.isArray(event.links)) {
      const links = event.links.slice(0, 5).flatMap(link => {
        const url = safeHttpUrl(link?.url);
        return url ? [{ url, label: clipped(link?.label || "Open link", 100) }] : [];
      });
      return { ok: true, value: { type: "info", message, ...(links.length ? { links } : {}) } };
    }
    return { ok: true, value: { type: event.type, message } };
  }
  return { ok: false };
}

function sanitizePrompt(id: string, prompt: AuthPrompt): PublicAuthPrompt | null {
  if (!prompt || !["text", "secret", "select", "manual_code"].includes(prompt.type)) return null;
  const base: PublicAuthPrompt = {
    id,
    type: prompt.type,
    message: clipped(prompt.message),
  };
  if (prompt.type !== "select" && prompt.placeholder) {
    base.placeholder = clipped(prompt.placeholder, 300);
  }
  if (prompt.type === "select") {
    const options = (prompt.options || []).slice(0, 20).map(option => ({
      id: clipped(option.id, 120),
      label: clipped(option.label || option.id, 200),
      ...(option.description ? { description: clipped(option.description, 300) } : {}),
    }));
    if (!options.length) return null;
    base.options = options;
  }
  return base;
}

export async function loginProviderOnMachine(
  createRuntime: () => Promise<Pick<ModelRuntime, "login">>,
  registry: Pick<ModelRegistry, "refresh">,
  providerId: string,
  authType: AuthType,
  interaction: AuthInteraction,
): Promise<void> {
  const runtime = await createRuntime();
  const { signal } = interaction;
  signal?.throwIfAborted();
  await runtime.login(providerId, authType, interaction);
  signal?.throwIfAborted();
  await registry.refresh({ providers: [providerId], allowNetwork: false, signal });
}

export async function loginCodexOnMachine(
  createRuntime: () => Promise<Pick<ModelRuntime, "login">>,
  registry: Pick<ModelRegistry, "refresh">,
  interaction: AuthInteraction,
): Promise<void> {
  return loginProviderOnMachine(createRuntime, registry, CODEX_PROVIDER, "oauth", interaction);
}

export async function listLoginProvidersOnMachine(
  createRuntime: () => Promise<Pick<ModelRuntime, "getProviders" | "getProviderAuthStatus" | "checkAuth">>,
  getAgyStatus?: () => Promise<AgyStatusSnapshot | null>,
): Promise<MachineLoginProvider[]> {
  const runtime = await createRuntime();
  const agy = getAgyStatus ? await getAgyStatus().catch(() => null) : null;
  const providers: MachineLoginProvider[] = [];
  const seen = new Set<string>();
  for (const provider of runtime.getProviders()) {
    if (provider.id === "antigravity") {
      if (agy) {
        seen.add("antigravity");
        providers.push({
          id: "antigravity",
          name: provider.name || "Antigravity",
          configured: agy.signedIn,
          sourceLabel: agy.signedIn ? (agy.account || "Google OAuth") : null,
          authMethods: [{ id: "oauth", label: "Antigravity (Google)", subscription: true }],
          installed: agy.installed,
        });
      }
      continue;
    }
    const authMethods: MachineLoginProvider["authMethods"] = [];
    if (provider.auth?.oauth) {
      authMethods.push({
        id: "oauth",
        label: provider.auth.oauth.name || "OAuth",
        subscription: !!provider.auth.oauth.isSubscription,
      });
    }
    if (provider.auth?.apiKey?.login) {
      authMethods.push({
        id: "api_key",
        label: provider.auth.apiKey.name || "API key",
        subscription: false,
      });
    }
    if (!authMethods.length) continue;
    seen.add(provider.id);
    const status = runtime.getProviderAuthStatus(provider.id);
    const auth = await runtime.checkAuth(provider.id).catch(() => undefined);
    const sourceLabel = auth?.type === "oauth"
      ? (provider.auth.oauth?.name || "OAuth")
      : auth?.type === "api_key"
        ? (provider.auth.apiKey?.name || "API key")
        : (status?.label || null);
    providers.push({
      id: provider.id,
      name: provider.name || provider.id,
      configured: !!status?.configured || !!auth,
      sourceLabel,
      authMethods,
    });
  }
  if (agy && !seen.has("antigravity")) {
    providers.push({
      id: "antigravity",
      name: "Antigravity",
      configured: agy.signedIn,
      sourceLabel: agy.signedIn ? (agy.account || "Google OAuth") : null,
      authMethods: [{ id: "oauth", label: "Antigravity (Google)", subscription: true }],
      installed: agy.installed,
    });
  }
  return providers;
}

export class ProviderLogin {
  private active?: Login;

  constructor(private readonly loginLocally: LoginLocally, private readonly leaseMs = LEASE_MS, private readonly flowMs = FLOW_MS) {}

  handle(payload: RemoteMessagePayload, hostId: string, idle: boolean): RemoteReply {
    if (payload.loginHostId !== hostId) return error(409, "login_host_changed");
    const id = payload.loginId;
    if (typeof id !== "string" || !LOGIN_ID_RE.test(id)) return error(400, "invalid_login_id");
    if (payload.op === "provider_login_start") {
      const providerId = typeof payload.providerId === "string" ? payload.providerId.trim() : "";
      if (!providerId || !PROVIDER_ID_RE.test(providerId) || providerId === "antigravity") {
        return error(400, "unsupported_provider");
      }
      const authType: AuthType = payload.authType === undefined ? "oauth" : payload.authType;
      if (authType !== "oauth" && authType !== "api_key") {
        return error(400, "unsupported_auth_type");
      }
      if (this.active?.id === id) return this.view(this.active);
      if (this.active?.state === "pending") return error(409, "login_active");
      if (!idle) return error(409, "session_busy");
      const login: Login = {
        id,
        providerId,
        authType,
        controller: new AbortController(),
        state: "pending",
        notices: [],
        promptSequence: 0,
        deadline: Date.now() + this.flowMs,
      };
      this.active = login;
      this.renew(login);
      void this.run(login);
      return this.view(login);
    }
    const login = this.active;
    if (!login || login.id !== id) return error(404, "login_not_found");
    if (payload.op === "provider_login_cancel") {
      this.finish(login, "cancelled");
    } else if (payload.op === "provider_login_state") {
      this.renew(login);
    } else if (payload.op === "provider_login_input") {
      if (login.state !== "pending") return error(409, "login_not_pending");
      const pending = login.pendingPrompt;
      if (!pending || payload.promptId !== pending.prompt.id) return error(409, "prompt_not_found");
      if (typeof payload.value !== "string" || payload.value.length > MAX_INPUT_VALUE) {
        return error(400, "invalid_prompt_value");
      }
      if (pending.prompt.type === "select" && !pending.prompt.options?.some(option => option.id === payload.value)) {
        return error(400, "invalid_prompt_value");
      }
      this.renew(login);
      login.pendingPrompt = undefined;
      pending.cleanup();
      pending.resolve(payload.value);
    } else {
      return error(400, "unknown_login_op");
    }
    return this.view(login);
  }

  stop(): void {
    if (this.active) this.finish(this.active, "cancelled");
    this.active = undefined;
  }

  private async run(login: Login): Promise<void> {
    const { signal } = login.controller;
    try {
      await this.loginLocally(login.providerId, login.authType, {
        signal,
        prompt: prompt => this.waitForPrompt(login, prompt),
        notify: event => {
          if (signal.aborted) return;
          const sanitized = sanitizeNotification(event);
          if (!sanitized.ok) {
            if (event?.type === "device_code" || event?.type === "auth_url") {
              this.finish(login, "error", "login_unsupported");
            }
            return;
          }
          const note = sanitized.value;
          const isPrimary = note.type === "auth_url" || note.type === "device_code";
          const hasPrimary = login.notification?.type === "auth_url" || login.notification?.type === "device_code";
          if (isPrimary || !hasPrimary) {
            login.notification = note;
            return;
          }
          if (note.type === "progress") {
            const index = login.notices.findIndex(item => item.type === "progress");
            if (index >= 0) login.notices[index] = note;
            else login.notices.push(note);
          } else if (!login.notices.some(item => item.type === note.type && "message" in item && "message" in note && item.message === note.message)) {
            login.notices.push(note);
            if (login.notices.length > MAX_NOTICES) login.notices.shift();
          }
        },
      });
      this.finish(login, "complete");
    } catch {
      this.finish(login, "error", "login_failed");
    }
  }

  private waitForPrompt(login: Login, prompt: AuthPrompt): Promise<string> {
    const { signal } = login.controller;
    if (signal.aborted) return Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    if (prompt.signal?.aborted) return Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    const headless = login.authType === "oauth" ? HEADLESS_SELECT[login.providerId] : undefined;
    if (headless && prompt.type === "select" && prompt.options.some(option => option.id === headless)) {
      return Promise.resolve(headless);
    }
    const id = `p_${++login.promptSequence}`;
    const publicPrompt = sanitizePrompt(id, prompt);
    if (!publicPrompt) {
      this.finish(login, "error", "login_unsupported");
      return Promise.reject(new Error("login_unsupported"));
    }
    if (login.pendingPrompt) {
      const previous = login.pendingPrompt;
      login.pendingPrompt = undefined;
      previous.cleanup();
      previous.reject(Object.assign(new Error("superseded"), { name: "AbortError" }));
    }
    return new Promise<string>((resolve, reject) => {
      const abort = () => {
        if (login.pendingPrompt?.prompt.id === id) login.pendingPrompt = undefined;
        cleanup();
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      };
      const cleanup = () => {
        signal.removeEventListener("abort", abort);
        prompt.signal?.removeEventListener("abort", abort);
      };
      signal.addEventListener("abort", abort, { once: true });
      prompt.signal?.addEventListener("abort", abort, { once: true });
      login.pendingPrompt = { prompt: publicPrompt, resolve, reject, cleanup };
    });
  }

  private renew(login: Login): void {
    if (login.state !== "pending") return;
    clearTimeout(login.timer);
    const remaining = login.deadline - Date.now();
    if (remaining <= 0) {
      this.finish(login, "error", "login_expired");
      return;
    }
    login.timer = setTimeout(() => this.finish(login, "error", "login_expired"), Math.min(this.leaseMs, remaining));
    login.timer.unref?.();
  }

  private finish(login: Login, state: Login["state"], failure?: Login["error"]): void {
    if (login.state !== "pending") return;
    login.state = state;
    login.error = failure;
    login.notification = undefined;
    login.notices = [];
    const pending = login.pendingPrompt;
    login.pendingPrompt = undefined;
    if (pending) {
      pending.cleanup();
      pending.reject(Object.assign(new Error(state), { name: "AbortError" }));
    }
    clearTimeout(login.timer);
    if (state !== "complete") login.controller.abort();
  }

  private view(login: Login): RemoteReply {
    const deviceCode = login.notification?.type === "device_code"
      ? { verificationUri: login.notification.verificationUri, userCode: login.notification.userCode }
      : undefined;
    return ok({
      state: login.state,
      providerId: login.providerId,
      authType: login.authType,
      ...(login.error ? { error: login.error } : {}),
      ...(login.notification ? { notification: login.notification } : {}),
      ...(login.notices.length ? { notices: login.notices } : {}),
      ...(login.pendingPrompt ? { prompt: login.pendingPrompt.prompt } : {}),
      ...(deviceCode ? { deviceCode } : {}),
    });
  }
}
