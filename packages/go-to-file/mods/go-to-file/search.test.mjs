import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { events, functionsFrom, view } from "../../../../docs/tests/mod-view.mjs";
import * as match from "./match.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "go-to-file-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// Run the actual shell pipeline locally while passing a machine name to
// exercise the remote limits. Count the bytes it would send over SSH.
async function list(cwd, on, terms, env = process.env) {
  let bytes;
  const exec = async (command, args, options) => {
    const res = spawnSync(command, args, { cwd: options.cwd, env, encoding: "utf8", timeout: options.timeout });
    if (res.error) throw res.error;
    bytes = Buffer.byteLength(res.stdout);
    return { code: res.status, stdout: res.stdout, stderr: res.stderr };
  };
  const ops = functionsFrom(new URL("./ops.js", import.meta.url), { exec, match }, ["list"]);
  const result = await ops.list(cwd, on, terms);
  assert.equal(result.error, undefined, result.error);
  return { ...result, bytes };
}

test("remote inventory is bounded, while local inventory can list the whole project", async t => {
  const root = fixture(t);
  for (let i = 0; i < 90; i++) writeFileSync(join(root, `file-${i}`), "");
  const remote = await list(root, "remote");
  assert.equal(remote.paths.length, 64);
  assert.equal(remote.cut, true);
  assert.ok(remote.bytes <= 48 * 1024);
  const local = await list(root, null);
  assert.equal(local.paths.length, 90);
  assert.equal(local.cut, false);
});

test("remote search preserves strong matches within the byte cap", async t => {
  const root = fixture(t);
  for (let i = 0; i < 320; i++) {
    const dir = join(root, String(i).padStart(3, "0") + "x".repeat(220));
    mkdirSync(dir);
    writeFileSync(join(dir, "r-e-a-d-m-e.md"), "");
  }
  writeFileSync(join(root, "README.md"), "");
  const found = await list(root, "remote", ["readme.md"]);
  assert.ok(found.bytes <= 48 * 1024);
  assert.equal(found.cut, true);
  assert.ok(found.paths.length <= 256);
  assert.ok(found.paths.every(path => path.endsWith(".md")), "no truncated filenames");
  const ranked = match.rank(match.index(found.paths), ["readme.md"]);
  assert.equal(found.paths[ranked.rows[0]], "README.md");
});

test("remote search preserves a Unicode case-insensitive filename behind the candidate cap", async t => {
  const root = fixture(t);
  // Force enumeration to put every fuzzy match before the literal match.
  const config = join(root, "rg.conf");
  writeFileSync(config, "--sort=path\n");
  const env = { ...process.env, RIPGREP_CONFIG_PATH: config };
  mkdirSync(join(root, "a-fuzzy"));
  mkdirSync(join(root, "z-nested"));
  for (let i = 0; i < 320; i++) writeFileSync(join(root, "a-fuzzy", `α-β-${i}.txt`), "");
  writeFileSync(join(root, "z-nested", "ΑΒ.txt"), "");
  const found = await list(root, "remote", ["αβ.txt"], env);
  assert.equal(found.cut, true);
  assert.equal(found.paths.length, 256);
  const ranked = match.rank(match.index(found.paths), ["αβ.txt"]);
  assert.equal(found.paths[ranked.rows[0]], "z-nested/ΑΒ.txt");
});

test("a small remote Git project keeps its scope, ignore rules and literal search", async t => {
  const root = fixture(t), src = join(root, "src");
  mkdirSync(src);
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: root }).status, 0);
  writeFileSync(join(root, ".gitignore"), "ignored.txt\n");
  writeFileSync(join(root, "ignored.txt"), "");
  writeFileSync(join(src, "sample$name[1].txt"), "");
  const inventory = await list(src, "remote");
  assert.equal(resolve(inventory.root), root);
  assert.equal(inventory.cut, false);
  assert.deepEqual(inventory.paths, [".gitignore", "src/sample$name[1].txt"]);
  const found = await list(src, "remote", ["sample$name[1].txt"]);
  assert.deepEqual(found.paths, ["src/sample$name[1].txt"]);
  assert.deepEqual((await list(src, "remote", ["missing-file"])).paths, []);
});

test("old replies do not replace the current query, and changing the line reuses results", async () => {
  const inflight = [], timers = [];
  const ops = { list: (_root, _on, terms) => new Promise(resolve => inflight.push({ terms, resolve })) };
  const popup = view(new URL("./main.js", import.meta.url), { match, ops });
  const { cx, settle } = events();
  cx.timer = { after: (_delay, fn) => timers.push(fn) };
  let text = "old";
  Object.assign(popup, {
    input: { value: () => text }, ix: match.index([]), on: "remote", cut: true, turn: 0,
    at: 0, lately: [], late: new Set(), scroll: { scroll_to_item() {} },
  });
  popup.ask(cx);
  text = "new";
  popup.typed(cx);
  timers.shift()(cx);
  assert.equal(inflight.length, 1);
  inflight[0].resolve({ error: "outdated request timed out" });
  // Let the VM-hosted view consume the reply and start its queued request.
  await new Promise(resolve => setImmediate(resolve));
  assert.notEqual(popup.error, "outdated request timed out");
  assert.deepEqual(inflight[1].terms, ["new"]);
  text = "new:2:5";
  popup.typed(cx);
  assert.equal(timers.length, 0);
  inflight[1].resolve({ paths: ["new.txt"], cut: false });
  await settle();
  assert.equal(popup.rows[0].path, "new.txt");
});
