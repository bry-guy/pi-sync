import type { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AuthInteraction } from "@earendil-works/pi-ai";
import type { RemoteMessagePayload, RemoteReply } from "./host.js";

const PROVIDER = "openai-codex";
const DEVICE_URL = "https://auth.openai.com/codex/device";
const LEASE_MS = 45_000;
const FLOW_MS = 15 * 60_000;

interface Login {
  id: string;
  controller: AbortController;
  state: "pending" | "complete" | "error" | "cancelled";
  error?: "login_expired" | "login_failed" | "login_unsupported";
  userCode?: string;
  deadline: number;
  timer?: ReturnType<typeof setTimeout>;
}

type LoginLocally = (interaction: AuthInteraction) => Promise<unknown>;
const ok = (body: object): RemoteReply => ({ status: 200, body });
const error = (status: number, error: string): RemoteReply => ({ status, body: { error } });

export async function loginCodexOnMachine(
  createRuntime: () => Promise<Pick<ModelRuntime, "login">>,
  registry: Pick<ModelRegistry, "refresh">,
  interaction: AuthInteraction,
): Promise<void> {
  const runtime = await createRuntime();
  const { signal } = interaction;
  signal?.throwIfAborted();
  await runtime.login(PROVIDER, "oauth", interaction);
  signal?.throwIfAborted();
  await registry.refresh({ providers: [PROVIDER], allowNetwork: false, signal });
}

export class ProviderLogin {
  private active?: Login;

  constructor(private readonly loginLocally: LoginLocally, private readonly leaseMs = LEASE_MS, private readonly flowMs = FLOW_MS) {}

  handle(payload: RemoteMessagePayload, hostId: string, idle: boolean): RemoteReply {
    if (payload.loginHostId !== hostId) return error(409, "login_host_changed");
    const id = payload.loginId;
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) return error(400, "invalid_login_id");
    if (payload.op === "provider_login_start") {
      if (payload.providerId !== PROVIDER) return error(400, "unsupported_provider");
      if (this.active?.id === id) return this.view(this.active);
      if (this.active?.state === "pending") return error(409, "login_active");
      if (!idle) return error(409, "session_busy");
      const login: Login = { id, controller: new AbortController(), state: "pending", deadline: Date.now() + this.flowMs };
      this.active = login;
      this.renew(login);
      void this.run(login);
      return this.view(login);
    }
    const login = this.active;
    if (!login || login.id !== id) return error(404, "login_not_found");
    if (payload.op === "provider_login_cancel") this.finish(login, "cancelled");
    else if (payload.op === "provider_login_state") this.renew(login);
    else return error(400, "unknown_login_op");
    return this.view(login);
  }

  stop(): void {
    if (this.active) this.finish(this.active, "cancelled");
    this.active = undefined;
  }

  private async run(login: Login): Promise<void> {
    const { signal } = login.controller;
    try {
      await this.loginLocally({
        signal,
        prompt: async prompt => {
          signal.throwIfAborted();
          if (prompt.type === "select" && prompt.options.some(option => option.id === "device_code")) return "device_code";
          this.finish(login, "error", "login_unsupported");
          throw new Error("login_unsupported");
        },
        notify: event => {
          if (signal.aborted || event.type !== "device_code") return;
          if (event.verificationUri !== DEVICE_URL || !/^[A-Z0-9]{4,6}-[A-Z0-9]{4,6}$/.test(event.userCode)) {
            this.finish(login, "error", "login_unsupported");
            return;
          }
          login.userCode = event.userCode;
        },
      });
      this.finish(login, login.userCode ? "complete" : "error", login.userCode ? undefined : "login_unsupported");
    } catch {
      this.finish(login, "error", "login_failed");
    }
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
    login.userCode = undefined;
    clearTimeout(login.timer);
    if (state !== "complete") login.controller.abort();
  }

  private view(login: Login): RemoteReply {
    return ok({
      state: login.state,
      ...(login.error ? { error: login.error } : {}),
      ...(login.userCode ? { deviceCode: { verificationUri: DEVICE_URL, userCode: login.userCode } } : {}),
    });
  }
}
