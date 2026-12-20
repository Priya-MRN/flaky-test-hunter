import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "@future-agi/omega-core";
import { createSandboxTools } from "../tools.js";
import { OUTPUT_CAP_CHARS, findGit, gitCandidates, gitExecutable } from "../src/tools/exec.js";

const context = {} as ToolExecutionContext;
let root: string;
let outside: string;
let tools: Map<string, ToolDefinition>;

async function call(name: string, input: JsonObject): Promise<JsonObject> {
  const definition = tools.get(name);
  assert.ok(definition, `tool ${name} exists`);
  return (await definition.execute(input, context)) as JsonObject;
}

async function put(relative: string, content: string | Buffer): Promise<void> {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

const nodeTest = (body: string) => `import test from "node:test";\n${body}\n`;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "fth-sandbox-")));
  outside = await realpath(await mkdtemp(path.join(os.tmpdir(), "fth-outside-")));
  await writeFile(path.join(outside, "secret.txt"), "outside secret");
  tools = new Map(createSandboxTools({ root }).map((definition) => [definition.name, definition]));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe("terminal_exec", () => {
  test("runs node --test and returns the exit code (0 and non-zero)", async () => {
    await put("test/pass.test.js", nodeTest('test("ok", () => {});'));
    await put("test/fail.test.js", nodeTest('test("bad", () => { throw new Error("boom"); });'));
    const pass = await call("terminal_exec", { command: "node", args: ["--test", "test/pass.test.js"] });
    assert.equal(pass.exitCode, 0);
    assert.equal(pass.timedOut, false);
    const fail = await call("terminal_exec", { command: "node", args: ["--test", "test/fail.test.js"] });
    assert.equal(fail.exitCode, 1, "a failing suite is a normal result, not a throw");
    for (const key of ["exitCode", "signal", "timedOut", "durationMs", "stdout", "stderr", "truncated"]) assert.ok(key in fail, key);
  });

  test("refuses commands outside the allowlist", async () => {
    for (const input of [
      { command: "rm", args: ["-rf", "."] },
      { command: "powershell", args: ["-Command", "Get-ChildItem"] },
      { command: "node", args: ["-e", "console.log(1)"] },
      { command: "node", args: ["--test", "--eval", "console.log(1)"] },
      { command: "node", args: ["--test", "../outside.test.js"] },
      { command: "git", args: ["push"] },
      { command: "git", args: ["diff", "--output=pwned.txt"] },
      { command: "git", args: ["diff", "--no-index", "a", "b"] }
    ]) {
      await assert.rejects(call("terminal_exec", input), /not allowed|outside|Not found/, JSON.stringify(input));
    }
  });

  test("shell metacharacters are passed literally and cannot inject", async () => {
    execFileSync(gitExecutable(), ["init", "-q"], { cwd: root });
    const marker = path.join(root, "pwned.txt");
    for (const payload of [
      "x; node -e \"require('fs').writeFileSync('pwned.txt','1')\"",
      "x && node -e \"require('fs').writeFileSync('pwned.txt','1')\"",
      "x | node -e \"require('fs').writeFileSync('pwned.txt','1')\"",
      "$(node -e \"require('fs').writeFileSync('pwned.txt','1')\")"
    ]) {
      const result = await call("terminal_exec", { command: "git", args: ["status", "--short", "--", payload] });
      assert.equal(typeof result.exitCode, "number");
      assert.equal(existsSync(marker), false, `payload ran: ${payload}`);
      await assert.rejects(call("terminal_exec", { command: "node", args: ["--test", payload] }), /Not found|not allowed/);
    }
  });

  test("enforces the timeout and kills the process", async () => {
    await put("test/sleep.test.js", nodeTest('test("sleeps", async () => { await new Promise((r) => setTimeout(r, 60000)); });'));
    const result = await call("terminal_exec", { command: "node", args: ["--test", "test/sleep.test.js"], timeoutMs: 1500 });
    assert.equal(result.timedOut, true);
    assert.ok((result.durationMs as number) < 15_000, `took ${result.durationMs} ms`);
  });

  test("caps output and sets truncated", async () => {
    await put("test/loud.test.js", nodeTest('test("loud", () => { console.log("x".repeat(50000)); });'));
    const result = await call("terminal_exec", { command: "node", args: ["--test", "test/loud.test.js"] });
    assert.equal(result.truncated, true);
    assert.ok((result.stdout as string).length <= OUTPUT_CAP_CHARS);
  });

  test("does not pass secrets in the child env", async () => {
    process.env.SECRET_TOKEN = "planted-secret-value-123";
    try {
      await put("test/env.test.js", nodeTest('test("env", () => { console.log("SECRET_TOKEN=" + (process.env.SECRET_TOKEN ?? "absent")); });'));
      const result = await call("terminal_exec", { command: "node", args: ["--test", "test/env.test.js"] });
      const output = `${result.stdout}${result.stderr}`;
      assert.ok(output.includes("SECRET_TOKEN=absent"), output);
      assert.ok(!output.includes("planted-secret-value-123"));
    } finally {
      delete process.env.SECRET_TOKEN;
    }
  });
});

describe("git resolution", () => {
  test("honours GIT_EXE when it is the absolute path of an existing file", async () => {
    const fake = path.join(root, process.platform === "win32" ? "git.exe" : "git");
    await writeFile(fake, "");
    assert.equal(findGit({ GIT_EXE: fake }), fake);
    assert.equal(findGit({ GIT_EXE: ` ${fake} ` }), fake);
  });

  test("refuses a relative or missing GIT_EXE", () => {
    for (const value of ["git", "bin/git", ".\\git.exe"]) {
      assert.throws(() => findGit({ GIT_EXE: value }, process.platform, () => true), /GIT_EXE .* must be the absolute path/, value);
    }
    assert.throws(() => findGit({ GIT_EXE: path.join(root, "missing-git") }), /must be the absolute path of an existing file/);
  });

  test("falls back to fixed absolute locations without a PATH lookup", () => {
    const windowsEnv = { ProgramFiles: "C:\\Apps", "ProgramFiles(x86)": "C:\\Apps86", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", PATH: "C:\\planted" };
    assert.deepEqual(gitCandidates(windowsEnv, "win32"), [
      "C:\\Apps\\Git\\cmd\\git.exe",
      "C:\\Apps\\Git\\bin\\git.exe",
      "C:\\Apps86\\Git\\cmd\\git.exe",
      "C:\\Users\\u\\AppData\\Local\\Programs\\Git\\cmd\\git.exe"
    ]);
    const localGit = "C:\\Users\\u\\AppData\\Local\\Programs\\Git\\cmd\\git.exe";
    assert.equal(findGit(windowsEnv, "win32", (file) => file === localGit), localGit);
    assert.deepEqual(gitCandidates({ ProgramFiles: "relative\\dir" }, "win32"), []);
    assert.equal(findGit({ PATH: "/planted" }, "linux", (file) => file === "/usr/local/bin/git"), "/usr/local/bin/git");
    assert.throws(() => findGit({}, "darwin", () => false), /set GIT_EXE/);
  });

  test("the resolved git is absolute and resolved once", () => {
    assert.ok(path.isAbsolute(gitExecutable()), gitExecutable());
    assert.equal(gitExecutable(), gitExecutable());
  });
});

describe("terminal_read", () => {
  test("reads a text file and truncates at maxBytes", async () => {
    await put("src/a.js", "export const a = 1;\n");
    const result = await call("terminal_read", { path: "src/a.js" });
    assert.equal(result.content, "export const a = 1;\n");
    assert.equal(result.truncated, false);
    const short = await call("terminal_read", { path: "src/a.js", maxBytes: 6 });
    assert.equal(short.content, "export");
    assert.equal(short.truncated, true);
  });

  test("refuses escapes and secret files", async () => {
    await put(".env", "TOKEN=x");
    await put(".env.local", "TOKEN=x");
    await put("certs/server.key", "KEY");
    for (const requested of ["../secret.txt", path.join(outside, "secret.txt"), ".env", ".env.local", "certs/server.key", ".git/config"]) {
      await assert.rejects(call("terminal_read", { path: requested }), /Refused/, requested);
    }
  });

  test("refuses a junction or symlink that points outside", async (t) => {
    try {
      await symlink(outside, path.join(root, "link"), "junction");
    } catch {
      t.skip("cannot create a junction or symlink here");
      return;
    }
    await assert.rejects(call("terminal_read", { path: "link/secret.txt" }), /outside the sandbox/);
  });

  test("gives a clear error for a missing file", async () => {
    await assert.rejects(call("terminal_read", { path: "src/missing.js" }), /Not found: "src\/missing.js"/);
  });

  test("refuses binary files", async () => {
    await put("src/blob.js", Buffer.from([0x41, 0x00, 0x42]));
    await assert.rejects(call("terminal_read", { path: "src/blob.js" }), /binary/);
  });
});

describe("terminal_list", () => {
  test("lists entries and skips node_modules, .git and secret files", async () => {
    await put("src/a.js", "1");
    await put("node_modules/pkg/index.js", "1");
    await put(".git/HEAD", "ref");
    await put(".env", "x");
    const result = await call("terminal_list", {});
    const paths = (result.entries as JsonObject[]).map((entry) => entry.path);
    assert.deepEqual(paths, ["src", "src/a.js"]);
    assert.deepEqual((result.entries as JsonObject[])[1], { path: "src/a.js", type: "file", size: 1 });
  });

  test("respects depth and refuses escapes", async () => {
    await put("a/b/c/d.js", "1");
    const shallow = await call("terminal_list", { path: ".", depth: 1 });
    assert.deepEqual((shallow.entries as JsonObject[]).map((entry) => entry.path), ["a"]);
    await assert.rejects(call("terminal_list", { path: "../" }), /Refused/);
    await assert.rejects(call("terminal_list", { path: outside }), /Refused/);
    await assert.rejects(call("terminal_list", { depth: 6 }), /depth/);
  });
});

describe("terminal_write", () => {
  test("writes atomically and returns hashes", async () => {
    const first = await call("terminal_write", { path: "src/fix.js", content: "one", reason: "test" });
    assert.equal(first.path, "src/fix.js");
    assert.equal(first.bytesWritten, 3);
    assert.equal(first.previousSha256, null);
    const second = await call("terminal_write", { path: "src/fix.js", content: "two", reason: "test" });
    assert.equal(second.previousSha256, first.newSha256);
    assert.notEqual(second.newSha256, first.newSha256);
    assert.equal(await readFile(path.join(root, "src/fix.js"), "utf8"), "two");
    const { readdir } = await import("node:fs/promises");
    assert.deepEqual(await readdir(path.join(root, "src")), ["fix.js"], "no temp files left");
  });

  test("refuses paths outside the root or outside src/ and test/", async () => {
    for (const requested of ["../x.js", path.join(outside, "x.js"), "lib/x.js", "x.js", "src/x.sh", "src/.env", "test/id.key", "src/node_modules/x.js"]) {
      await assert.rejects(call("terminal_write", { path: requested, content: "1", reason: "test" }), /Refused/, requested);
    }
    assert.equal(existsSync(path.join(outside, "x.js")), false);
  });

  test("annotations require approval on every call", () => {
    const write = tools.get("terminal_write");
    assert.equal(write?.annotations?.approval?.mode, "always");
    assert.equal(write?.annotations?.destructive, true);
    assert.equal(write?.annotations?.risk, "high");
    assert.equal(tools.get("terminal_exec")?.annotations?.approval?.mode, "never");
  });
});
