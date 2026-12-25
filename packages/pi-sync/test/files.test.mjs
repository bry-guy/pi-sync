import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readRemoteFile } from "../dist/src/index.js";

test("readRemoteFile serves allowed files in cwd as base64 and blocks secrets, traversal, and oversized files", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sync-files-"));
  const work = join(root, "work");
  const outside = join(root, "outside");
  mkdirSync(join(work, "docs"), { recursive: true });
  mkdirSync(join(work, ".ssh"), { recursive: true });
  mkdirSync(outside, { recursive: true });

  const htmlPath = join(work, "docs", "report.html");
  const htmlContent = "<!doctype html><html><body><h1>Deck</h1></body></html>";
  writeFileSync(htmlPath, htmlContent, "utf8");
  writeFileSync(join(work, ".env"), "SECRET=1\n", "utf8");
  writeFileSync(join(work, ".env.local"), "SECRET=2\n", "utf8");
  writeFileSync(join(work, "fnox.toml"), "[secrets]\n", "utf8");
  writeFileSync(join(work, ".ssh", "id_ed25519"), "PRIVATE KEY\n", "utf8");
  writeFileSync(join(work, "big.bin"), Buffer.alloc(64, 7));
  const outsideFile = join(outside, "other.txt");
  writeFileSync(outsideFile, "nope\n", "utf8");
  symlinkSync(outsideFile, join(work, "escape.txt"));

  try {
    // 1. Absolute path inside cwd
    const okAbs = readRemoteFile(work, htmlPath, { allowedRoots: [work] });
    assert.equal(okAbs.status, 200);
    assert.equal(okAbs.body.name, "report.html");
    assert.equal(okAbs.body.mimeType, "text/html; charset=utf-8");
    assert.equal(okAbs.body.encoding, "base64");
    assert.equal(Buffer.from(okAbs.body.data, "base64").toString("utf8"), htmlContent);

    // 2. Relative path inside cwd
    const okRel = readRemoteFile(work, "docs/report.html", { allowedRoots: [work] });
    assert.equal(okRel.status, 200);
    assert.equal(okRel.body.name, "report.html");

    // 3. Outside allowed roots + symlink escape blocked
    assert.equal(readRemoteFile(work, outsideFile, { allowedRoots: [work] }).status, 403);
    assert.equal(readRemoteFile(work, "../outside/other.txt", { allowedRoots: [work] }).status, 403);
    assert.equal(readRemoteFile(work, "escape.txt", { allowedRoots: [work] }).status, 403);

    // 4. Sensitive credential files blocked even inside cwd
    for (const secret of [".env", ".env.local", "fnox.toml", ".ssh/id_ed25519"]) {
      const res = readRemoteFile(work, secret, { allowedRoots: [work] });
      assert.equal(res.status, 403, `expected 403 for ${secret}`);
      assert.equal(res.body.error, "file_forbidden");
    }

    // 5. Missing, directory, invalid, oversized
    assert.equal(readRemoteFile(work, "missing.html", { allowedRoots: [work] }).status, 404);
    assert.equal(readRemoteFile(work, "docs", { allowedRoots: [work] }).status, 400);
    assert.equal(readRemoteFile(work, "", { allowedRoots: [work] }).status, 400);
    assert.equal(readRemoteFile(work, "big.bin", { allowedRoots: [work], maxBytes: 32 }).status, 413);

    // 6. Intentional repo symlink pointing inside user's home (e.g. facts -> ~/.local/share/...) is allowed,
    //    while a symlink pointing to a sensitive file inside home is still blocked.
    const fakeHome = join(root, "fakehome");
    mkdirSync(join(fakeHome, ".local", "share", "facts"), { recursive: true });
    mkdirSync(join(fakeHome, ".ssh"), { recursive: true });
    writeFileSync(join(fakeHome, ".local", "share", "facts", "deck.html"), htmlContent, "utf8");
    writeFileSync(join(fakeHome, ".ssh", "id_ed25519"), "SECRET KEY\n", "utf8");
    symlinkSync(join(fakeHome, ".local", "share", "facts"), join(work, "facts"));
    symlinkSync(join(fakeHome, ".ssh", "id_ed25519"), join(work, "key-link.txt"));

    const viaSymlink = readRemoteFile(work, join(work, "facts", "deck.html"), { homeDir: fakeHome });
    assert.equal(viaSymlink.status, 200);
    assert.equal(viaSymlink.body.name, "deck.html");
    assert.equal(readRemoteFile(work, join(work, "key-link.txt"), { homeDir: fakeHome }).status, 403);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
