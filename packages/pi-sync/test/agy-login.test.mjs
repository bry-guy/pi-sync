import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgyLogin } from "../dist/src/remote/agy-login.js";

/** A stand-in agy: "good" signs in, any other code fails; both echo the code, as a terminal prompt may. */
function fakeAgy(t, { url = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fake-agy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "agy");
  writeFileSync(bin, `#!/bin/sh
if [ "$2" = "--status" ]; then
  [ -f "${dir}/signed-in" ] && { echo "Signed in as me@example.com (Google OAuth)."; exit 0; }
  echo "Not signed in."; exit 1
fi
echo $$ > "${dir}/pid"
${url ? `echo "Open this URL:"; echo "  https://accounts.google.com/o/oauth2/auth?state=x"; echo "Paste the code:"` : ""}
read code
echo "got $code"
[ "$code" = good ] && { touch "${dir}/signed-in"; exit 0; }
exit 1
`, { mode: 0o755 });
  const alive = () => { try { process.kill(Number(readFileSync(join(dir, "pid"), "utf8")), 0); return true; } catch { return false; } };
  return { bin, alive };
}
const until = async (check) => { for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20)); };
const settled = (login, id) => until(() => login.state(id).body.state !== "checking");

test("agy sign-in: status, URL, code, and completion", async (t) => {
  const login = new AgyLogin({ bin: fakeAgy(t).bin });
  assert.deepEqual((await login.status()).body, { installed: true, signedIn: false });
  const { status, body } = await login.start();
  assert.equal(status, 200);
  assert.equal(body.url, "https://accounts.google.com/o/oauth2/auth?state=x");
  assert.equal(login.code(body.loginId, "two\nlines").status, 400);
  assert.equal(login.code("other", "good").status, 409);
  assert.deepEqual(login.code(body.loginId, " good ").body, { state: "checking" });
  assert.equal(login.code(body.loginId, "good").status, 409, "a code is sent once");
  await settled(login, body.loginId);
  assert.deepEqual(login.state(body.loginId).body, { state: "complete" });
  assert.deepEqual((await login.status()).body, { installed: true, signedIn: true, account: "me@example.com" });
});

test("agy sign-in: a refused code fails without repeating it", async (t) => {
  const login = new AgyLogin({ bin: fakeAgy(t).bin });
  const { body } = await login.start();
  login.code(body.loginId, "sekret");
  await settled(login, body.loginId);
  assert.deepEqual(login.state(body.loginId), { status: 200, body: { state: "error" } });
});

test("agy sign-in: abandoned, replaced and expired sign-ins stop agy", async (t) => {
  const agy = fakeAgy(t);
  const login = new AgyLogin({ bin: agy.bin });
  const first = (await login.start()).body.loginId;
  assert.equal(agy.alive(), true);
  login.cancel(first);
  assert.equal(login.state(first).body.state, "cancelled");
  await until(() => !agy.alive());
  assert.equal(agy.alive(), false);

  const second = (await login.start()).body.loginId;
  const third = (await login.start()).body.loginId;
  assert.equal(login.state(second).status, 404);
  assert.equal(login.state(third).body.state, "waiting_code");
  login.stop();
  await until(() => !agy.alive());
  assert.equal(agy.alive(), false);

  const brief = new AgyLogin({ bin: agy.bin, flowTimeoutMs: 300 });
  const id = (await brief.start()).body.loginId;
  await until(() => brief.state(id).body.state === "error");
  assert.equal(brief.state(id).body.state, "error");
});

test("agy sign-in: a missing agy and one that offers no URL are reported", async (t) => {
  const missing = new AgyLogin({ bin: "/nonexistent/agy" });
  assert.deepEqual((await missing.status()).body, { installed: false, signedIn: false });
  assert.equal((await missing.start()).body.error, "agy_not_installed");
  const quiet = new AgyLogin({ bin: fakeAgy(t, { url: false }).bin, urlTimeoutMs: 200 });
  assert.equal((await quiet.start()).body.error, "agy_no_url");
});
