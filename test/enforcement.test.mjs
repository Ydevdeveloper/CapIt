import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fixture, withDaemon } from "./fixture.mjs";
import { followFile } from "../src/daemon/trackers/follow.mjs";
import { parseUserInput } from "../src/shared/parser.mjs";

function claudeRow(sessionId, requestId, output) {
  return JSON.stringify({ sessionId, requestId, timestamp: new Date().toISOString(),
    message: { usage: { input_tokens: 0, output_tokens: output } } }) + "\n";
}

function rawRequest(base, options, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: new URL(base).port, ...options }, res => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("subagent usage counts toward the parent session's budget", t =>
  withDaemon(t, async ({ write, post }) => {
    const main = ".claude/projects/p/s.jsonl";
    const session = { harness: "claude", sessionId: "s" };
    write(main, claudeRow("s", "a", 50000));
    write(".claude/projects/p/s/subagents/agent-old.jsonl", claudeRow("s", "b", 700));
    await post("cap/start", { ...session, source: "hook", maxTokens: 10000 });
    write(main, claudeRow("s", "a", 50000) + claudeRow("s", "c", 9000));
    assert.equal((await post("cap/check", session)).metrics.usedTokens, 9000);
    write(".claude/projects/p/s/subagents/agent-new.jsonl", claudeRow("s", "d", 5000));
    write(".claude/projects/p/other/subagents/agent-x.jsonl", claudeRow("other", "e", 99000));
    const check = await post("cap/check", session);
    assert.equal(check.metrics.usedTokens, 14000);
    assert.equal(check.hardStop, true);
  }));

test("followed transcripts read only new lines and restart after a rewrite", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capit-follow-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "log.jsonl");
  let seen = 0;
  const read = deadline => followFile(file, fs.statSync(file), () => [], (rows, line) => {
    seen++;
    rows.push(JSON.parse(line).n);
  }, deadline);
  const row = n => JSON.stringify({ n, pad: "é".repeat(50) }) + "\n";

  fs.writeFileSync(file, row(1) + row(2));
  assert.deepEqual(read().acc, [1, 2]);
  fs.appendFileSync(file, row(3).slice(0, 20));
  assert.deepEqual(read().acc, [1, 2], "a half-written line waits");
  fs.appendFileSync(file, row(3).slice(20));
  assert.deepEqual(read().acc, [1, 2, 3]);
  fs.appendFileSync(file, row(4).trimEnd());
  assert.deepEqual(read().acc, [1, 2, 3, 4], "a complete last line needs no newline");
  fs.appendFileSync(file, "\n" + row(5));
  assert.deepEqual(read().acc, [1, 2, 3, 4, 5]);
  assert.equal(seen, 5);

  fs.writeFileSync(file, [9, 8, 7, 6, 5, 4].map(row).join(""));
  assert.deepEqual(read().acc, [9, 8, 7, 6, 5, 4]);

  // An expired deadline makes progress on each call and loses nothing.
  const many = Array.from({ length: 3000 }, (_, n) => n);
  fs.writeFileSync(file, many.map(row).join(""));
  let calls = 0, result;
  do { result = read(0); calls++; } while (!result.done && calls < 100);
  assert.ok(calls > 1);
  assert.deepEqual(result.acc, many);
});

test("malformed and cross-site requests cannot stop the daemon", t =>
  withDaemon(t, async ({ base }) => {
    assert.equal(await rawRequest(base, { path: "//" }), 400);
    for (const body of ["null", "[]", "5", "{", ""]) {
      for (const route of ["heartbeat", "cap/check", "session/stop", "widget/hide"]) {
        const status = await rawRequest(base, { path: "/api/" + route, method: "POST" }, body);
        assert.equal(status, 200, route + " " + body);
      }
    }
    // An unexpected type fails that request alone.
    await rawRequest(base, { path: "/api/cap/start", method: "POST" },
      JSON.stringify({ harness: { a: 1 }, sessionId: [1], maxTokens: 5, summonWidget: false }));
    const image = { path: "/api/state", headers: { "Sec-Fetch-Site": "cross-site" } };
    assert.equal(await rawRequest(base, image), 403);
    assert.equal((await fetch(base + "health")).status, 200);
  }));

test("a new prompt after an interrupted turn is not blocked by the spent budget", t =>
  withDaemon(t, async ({ hook, post }) => {
    const prompt = (id, text) => hook("claude", "user_prompt", id, { prompt: text });
    const denied = id => hook("claude", "pre_tool", id, { tool_name: "Read" })
      .hookSpecificOutput?.permissionDecision === "deny";
    prompt("a", "/capit 1s");
    prompt("b", "/capit 1s");
    prompt("c", "/capit 10m");
    await post("cap/start", { harness: "claude", sessionId: "d", source: "manual", maxTimeMs: 1 });
    await sleep(1100);
    assert.equal(denied("a"), true);

    prompt("a", "<task-notification>done</task-notification>");
    assert.equal(denied("a"), true, "a background result is not a new request");
    prompt("a", "Rename the file");
    assert.equal(denied("a"), false);

    prompt("b", "/capit 1s");
    const renewed = await post("cap/check", { harness: "claude", sessionId: "b", consumeNotices: false });
    assert.ok(renewed.metrics.elapsedMs < 1000, "repeating the command starts a new timer");

    prompt("c", "Rename the file");
    assert.equal((await post("cap/check", { harness: "claude", sessionId: "c" })).hasCap, true);
    prompt("d", "Rename the file");
    assert.equal(denied("d"), true, "a manual budget needs an explicit replacement");
  }));

test("a pending output budget excludes the history of a resumed session", t =>
  withDaemon(t, async ({ write, hook, post }) => {
    const file = write(".claude/projects/p/s.jsonl", claudeRow("s", "a", 50000));
    const old = new Date(Date.now() - 3600000);
    fs.utimesSync(file, old, old);
    const { cap } = await post("cap/start", { harness: "claude", source: "manual", maxOutputTokens: 1000 });
    assert.equal(cap.sessionId, null);
    hook("claude", "user_prompt", "s", { prompt: "Continue" });
    const check = await post("cap/check", { harness: "claude", sessionId: "s" });
    assert.equal(check.metrics.usedOutputTokens, 0);
    assert.equal(check.hardStop, false);
  }));

test("slow or missing hook input never skips a strict budget check", t =>
  withDaemon(t, async ({ dir, env, post }) => {
    await post("cap/start", { harness: "claude", sessionId: "s", source: "hook", maxTimeMs: 1 });
    await sleep(20);
    async function run(delay) {
      const child = spawn(process.execPath,
        ["src/hooks/capit-hook.mjs", "--harness", "claude", "--event", "pre_tool"], { cwd: dir, env });
      let out = "";
      child.stdout.on("data", data => { out += data; });
      child.stdin.on("error", () => {});
      const closed = once(child, "close");
      if (delay !== null) {
        await sleep(delay);
        child.stdin.end(JSON.stringify({ session_id: "s", tool_name: "Bash" }));
      }
      await closed;
      return JSON.parse(out).hookSpecificOutput;
    }
    const [slow, missing] = await Promise.all([run(700), run(null)]);
    assert.match(slow.permissionDecisionReason, /LIMIT REACHED/);
    assert.equal(missing.permissionDecision, "deny");
    assert.match(missing.permissionDecisionReason, /no readable input/);
  }, { strictMode: true }));

async function withStoppedDaemon(t, fn, config = {}) {
  const f = fixture(t);
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  f.env.CAPIT_PORT = String(port);
  f.write(".capit/config.json", config);
  const health = () => fetch(`http://127.0.0.1:${port}/api/health`)
    .then(res => res.json()).catch(() => null);
  async function stop() {
    const pid = (await health())?.pid;
    if (!pid) return;
    process.kill(pid);
    while (await health()) await sleep(20);
  }
  try {
    await fn({ ...f, health, stop });
  } finally {
    await stop();
    await sleep(200);
  }
}

test("a stopped daemon restarts on the next tool call and resumes the budget", t =>
  withStoppedDaemon(t, async ({ hook, health, stop }) => {
    const prompt = text => hook("claude", "user_prompt", "s", { prompt: text });
    const tool = () => hook("claude", "pre_tool", "s", { tool_name: "Read" });
    assert.deepEqual(prompt("Rename the file"), {});
    const first = await health();
    assert.equal(first?.ok, true, "an ordinary prompt starts it");

    prompt("/capit 2s");
    await stop();
    await sleep(2000);
    assert.equal(tool().hookSpecificOutput?.permissionDecision, "deny");
    assert.notEqual((await health()).pid, first.pid);
  }));

test("opening a coding tool starts the daemon", t =>
  withStoppedDaemon(t, async ({ json, health }) => {
    const reply = json(["src/mcp/server.mjs"], { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.equal(reply.result.serverInfo.name, "capit");
    for (let i = 0; i < 100 && !await health(); i++) await sleep(50);
    assert.equal((await health())?.ok, true);
  }));

test("autoStart false leaves a stopped daemon alone", t =>
  withStoppedDaemon(t, async ({ json, hook, health }) => {
    json(["src/mcp/server.mjs"], { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const output = hook("claude", "pre_tool", "s", { tool_name: "Read" });
    assert.match(output.hookSpecificOutput.additionalContext, /CapIt offline/);
    await sleep(500);
    assert.equal(await health(), null);
  }, { autoStart: false }));

test("settings saved with a byte order mark still apply", t => {
  const f = fixture(t);
  f.write(".capit/config.json", "\uFEFF" + JSON.stringify({ strictMode: true, port: 5555 }));
  const result = f.run(["--input-type=module", "-e",
    "import { loadConfig, getDaemonUrl } from './src/shared/config.mjs'; console.log(loadConfig().strictMode, getDaemonUrl())"]);
  assert.equal(result.stdout.trim(), "true http://127.0.0.1:5555");
});

test("the OpenCode plugin uses the configured daemon port", t => {
  const f = fixture(t);
  f.write(".capit/config.json", "\uFEFF" + JSON.stringify({ port: 5555 }));
  const source = fs.readFileSync(path.join(f.dir, "src/hooks/opencode-plugin.ts"), "utf8")
    .replace('import { define } from "@opencode-ai/plugin/v2/promise";', "const define = (x: any) => x;");
  fs.writeFileSync(path.join(f.dir, "src/hooks/plugin-test.ts"), source + "\nconsole.log(CAPIT_URL);\n");
  f.env.CAPIT_PORT = "6666";
  const result = f.run(["src/hooks/plugin-test.ts"]);
  assert.equal(result.stdout.trim(), "http://127.0.0.1:5555", result.stderr);
});

test("reinstalling from a new location replaces old entries and keeps custom ones", t => {
  const f = fixture(t);
  const custom = { hooks: [{ type: "command", command: "node my-hook.js" }] };
  f.write(".claude/settings.json", { hooks: { PreToolUse: [custom] } });
  f.write(".codex/config.toml", 'model = "x"\n');
  f.write(".gemini/antigravity/keep", "");
  f.write(".config/opencode/opencode.json", { mcp: { other: { type: "local", command: ["x"] } } });
  const files = [".claude/settings.json", ".claude.json", ".codex/config.toml", ".codex/hooks.json",
    ".gemini/config/mcp_config.json", ".gemini/config/hooks.json", ".config/opencode/opencode.json",
    ".config/opencode/plugins/capit.ts"];
  const read = name => fs.readFileSync(path.join(f.home, name), "utf8");
  const install = () => assert.equal(f.run(["bin/capit.mjs", "install"]).status, 0);
  install();
  const fresh = files.map(read);
  const checkout = path.basename(f.dir);
  for (const name of files) {
    assert.ok(read(name).includes(checkout), name);
    f.write(name, read(name).replaceAll(checkout, "old-checkout").replaceAll("/node.exe", "/v1/node.exe"));
  }
  install();
  files.forEach((name, i) => assert.equal(read(name), fresh[i], name));

  for (const name of files) f.write(name, read(name).replaceAll(checkout, "old-checkout"));
  assert.equal(f.run(["bin/capit.mjs", "uninstall"]).status, 0);
  for (const name of files.slice(0, -1)) assert.doesNotMatch(read(name), /old-checkout/, name);
  assert.equal(fs.existsSync(path.join(f.home, files.at(-1))), false);
  assert.deepEqual(JSON.parse(read(".claude/settings.json")).hooks.PreToolUse, [custom]);
  assert.ok(JSON.parse(read(".config/opencode/opencode.json")).mcp.other);
});

test("durations of software behavior do not start a budget", () => {
  for (const prompt of [
    "Make the homepage load in 2 seconds",
    "Make the banner fade out in 3 seconds",
    "Make the toast disappear in 3 seconds",
    "Build a page that loads in 2 seconds",
    "Refactor it so the tests run in 30 seconds",
    "Cache the results for 10 minutes",
    "Lock the account for 15 minutes",
    "Poll the queue for 30 seconds before giving up",
    "Users get logged out in 5 minutes, please fix it",
    "Fix the bug where users get logged out in 5 minutes",
    "The page crashes within 5 minutes",
    "Keep the prompt under 8k tokens",
  ]) assert.equal(parseUserInput(prompt).hasCap, false, prompt);
});

test("deadlines for the agent survive the behavior filter", () => {
  for (const [prompt, seconds] of [
    ["Do this in 10 minutes", 600],
    ["Make a landing page in 10 minutes", 600],
    ["Fix the page load bug in 5 minutes", 300],
    ["Fix the parser and the lexer in 15 minutes", 900],
    ["Build a script to parse logs in 10 minutes", 600],
    ["The bug is annoying, fix it in 5 minutes", 300],
    ["I need this done in 10 minutes", 600],
    ["Please refactor auth in 20 minutes", 1200],
    ["Research caching for 10 minutes", 600],
    ["Can you review my code for 5 minutes", 300],
  ]) assert.equal(parseUserInput(prompt).maxTimeMs, seconds * 1000, prompt);
  assert.equal(parseUserInput("Keep it under 8k tokens").maxTokens, 8000);
});

test("compound durations keep every part", () => {
  for (const [prompt, seconds, tokens = null] of [
    ["Finish in 1 minute 30 seconds", 90],
    ["Finish in 10m 30s", 630],
    ["/capit 1m30s", 90],
    ["Finish in 2 hours 5 minutes 10 seconds", 7510],
    ["You have 10m 30s and 50k tokens", 630, 50000],
    ["You have 10 minutes and 50k tokens", 600, 50000],
  ]) {
    const { maxTimeMs, maxTokens } = parseUserInput(prompt);
    assert.deepEqual([maxTimeMs, maxTokens], [seconds * 1000, tokens], prompt);
  }
});
