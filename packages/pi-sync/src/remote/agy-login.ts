import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { RemoteReply } from "./host.js";

const URL_PATTERN = /https:\/\/accounts\.google\.com\/\S+(?=\s)/;
const ANSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[0-_]/g;
const SIGNED_IN_AS = /signed in as\s+([^\s(]+)/i;
const MAX_OUTPUT = 64_000;

type LoginState = "waiting_code" | "checking" | "complete" | "error" | "cancelled";

interface Flow {
  id: string;
  child: ChildProcess;
  state: LoginState;
  timer: NodeJS.Timeout;
}

export interface AgyLoginOptions {
  bin?: string;
  /** How long agy may take to print its sign-in URL. Must stay below the relay's 15 s RPC timeout. */
  urlTimeoutMs?: number;
  /** An unfinished sign-in is stopped after this long. */
  flowTimeoutMs?: number;
}

const stripAnsi = (text: string) => text.replace(ANSI_PATTERN, "");
const failure = (status: number, error: string, message: string): RemoteReply => ({ status, body: { error, message } });

/**
 * Signs this machine's agy CLI in to Google for a remote controller. agy prints a URL and reads the code back, which
 * takes a person minutes, so a sign-in spans several short requests: start, code, then state until it settles.
 * agy's output can echo the code, so replies never include it.
 */
export class AgyLogin {
  private flow: Flow | undefined;
  private readonly bin: string;
  private readonly urlTimeoutMs: number;
  private readonly flowTimeoutMs: number;

  constructor(options: AgyLoginOptions = {}) {
    this.bin = options.bin ?? process.env.AGY_BIN ?? "agy";
    this.urlTimeoutMs = options.urlTimeoutMs ?? 10_000;
    this.flowTimeoutMs = options.flowTimeoutMs ?? 10 * 60_000;
  }

  status(timeoutMs = 10_000): Promise<RemoteReply> {
    return new Promise((resolve) => {
      let output = "";
      const child = spawn(this.bin, ["login", "--status"], { stdio: ["ignore", "pipe", "pipe"] });
      const reply = (installed: boolean, signedIn: boolean) => {
        clearTimeout(timer);
        const account = signedIn ? stripAnsi(output).match(SIGNED_IN_AS)?.[1] : undefined;
        resolve({ status: 200, body: { installed, signedIn, ...(account ? { account } : {}) } });
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(failure(504, "agy_timeout", "agy did not report its sign-in status in time."));
      }, timeoutMs);
      const append = (chunk: Buffer) => { output = (output + chunk).slice(-MAX_OUTPUT); };
      child.stdout.on("data", append);
      child.stderr.on("data", append);
      child.on("error", (error: NodeJS.ErrnoException) => reply(error.code !== "ENOENT", false));
      child.on("close", (code) => reply(true, code === 0));
    });
  }

  /** Starts a sign-in, replacing any unfinished one, and replies with the URL to open. */
  start(): Promise<RemoteReply> {
    this.stop();
    return new Promise((resolve) => {
      const child = spawn(this.bin, ["login", "--no-browser"], { stdio: ["pipe", "pipe", "pipe"], detached: true });
      const flow: Flow = {
        id: randomUUID(),
        child,
        state: "waiting_code",
        timer: setTimeout(() => this.settle(flow, "error"), this.flowTimeoutMs),
      };
      flow.timer.unref?.();
      this.flow = flow;
      let output = "";
      let offered = false;
      const refuse = (error: string, message: string, status = 502) => {
        clearTimeout(urlTimer);
        this.settle(flow, "error");
        resolve(failure(status, error, message));
      };
      const urlTimer = setTimeout(() => refuse("agy_no_url", "agy did not offer a Google sign-in."), this.urlTimeoutMs);
      const onOutput = (chunk: Buffer) => {
        if (offered) return;
        output = (output + chunk).slice(-MAX_OUTPUT);
        const url = stripAnsi(output).match(URL_PATTERN)?.[0];
        if (!url) return;
        offered = true;
        clearTimeout(urlTimer);
        resolve({ status: 200, body: { loginId: flow.id, url } });
      };
      child.stdout?.on("data", onOutput);
      child.stderr?.on("data", onOutput);
      child.stdin?.on("error", () => {});
      child.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") refuse("agy_not_installed", "agy is not installed on this machine.", 409);
        else refuse("agy_failed", "Could not start agy.");
      });
      child.on("close", (code) => {
        if (!offered) refuse("agy_no_url", "agy exited without offering a Google sign-in.");
        else this.settle(flow, code === 0 ? "complete" : "error");
      });
    });
  }

  code(loginId: unknown, code: unknown): RemoteReply {
    const flow = this.find(loginId);
    if (!flow || flow.state !== "waiting_code") return failure(409, "stale_login", "This sign-in is no longer waiting for a code.");
    const text = typeof code === "string" ? code.trim() : "";
    if (!text || /[\r\n]/.test(text)) return failure(400, "invalid_code", "Paste the authorization code Google shows.");
    flow.state = "checking";
    flow.child.stdin?.end(`${text}\n`);
    return { status: 200, body: { state: flow.state } };
  }

  state(loginId: unknown): RemoteReply {
    const flow = this.find(loginId);
    return flow ? { status: 200, body: { state: flow.state } } : failure(404, "no_such_login", "No such sign-in on this machine.");
  }

  cancel(loginId: unknown): RemoteReply {
    const flow = this.find(loginId);
    if (flow) this.settle(flow, "cancelled");
    return { status: 200, body: { ok: true } };
  }

  /** Stops an unfinished sign-in, so agy never outlives the session. */
  stop(): void {
    if (this.flow) this.settle(this.flow, "cancelled");
  }

  private find(loginId: unknown): Flow | undefined {
    return typeof loginId === "string" && this.flow?.id === loginId ? this.flow : undefined;
  }

  private settle(flow: Flow, state: LoginState): void {
    if (flow.state !== "waiting_code" && flow.state !== "checking") return;
    flow.state = state;
    clearTimeout(flow.timer);
    if (flow.child.pid && flow.child.exitCode === null) {
      // agy leads its own process group (detached).
      try { process.kill(-flow.child.pid, "SIGTERM"); } catch { /* already gone */ }
    }
  }
}
