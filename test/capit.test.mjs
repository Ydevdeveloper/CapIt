import net from "node:net";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { editOpenCodeConfig } from "../src/install/installer.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { parseUserInput } from "../src/shared/parser.mjs";
import { computeEffectiveTokens, DEFAULT_CONFIG } from "../src/shared/config.mjs";
import { formatTokensCompact, formatDurationCompact } from "../src/shared/format.mjs";
import { BudgetManager } from "../src/daemon/budget.mjs";

test("parses token caps across K/M/B/T suffixes, underscores, and English words", () => {
  const cases = [
    ["use 150k tokens to research caching", 150_000],
    ["now build the car in 15 minutes, token cap 500K", 500_000],
    ["1mil token cap", 1_000_000],
    ["you have maximum 1 million tokens", 1_000_000],
    ["use 1.5M tokens", 1_500_000],
    ["cap at 2.5B tokens", 2_500_000_000],
    ["limit to 1T tokens", 1_000_000_000_000],
    ["budget of 2 trillion tokens", 2_000_000_000_000],
    ["use half a million tokens", 500_000],
    ["quarter million token cap", 250_000],
    ["use two hundred fifty thousand tokens", 250_000],
    ["one and a half million token limit", 1_500_000],
    ["use 1_000_000 tokens", 1_000_000],
  ];
  for (const [prompt, expected] of cases) {
    assert.equal(parseUserInput(prompt).maxTokens, expected, `Failed on: ${prompt}`);
  }
});

test("parses time caps across seconds, minutes, hours, words, and compounds", () => {
  const cases = [
    ["you only have 15 minutes to refactor auth", 15 * 60_000],
    ["build this in 15 minutes, token cap 500K", 15 * 60_000],
    ["you have half an hour to finish", 30 * 60_000],
    ["quarter of an hour cap", 15 * 60_000],
    ["one and a half hours limit", 90 * 60_000],
    ["in 1h 30m finish this", 90 * 60_000],
    ["for ninety seconds", 90_000],
  ];
  for (const [prompt, expected] of cases) {
    assert.equal(parseUserInput(prompt).maxTimeMs, expected, `Failed on: ${prompt}`);
  }
});

test("parses /capit slash commands", () => {
  assert.equal(parseUserInput("/capit").command, "show");
  assert.equal(parseUserInput("/capit hide").command, "hide");
  assert.equal(parseUserInput("/capit stop").command, "stop");
});

test("computes effective tokens weighting cache reads at 10%", () => {
  const eff = computeEffectiveTokens(
    { uncachedInput: 10_000, cacheWrite: 5_000, cacheRead: 100_000, output: 2_000, reasoning: 1_000 },
    DEFAULT_CONFIG
  );
  assert.equal(eff, 28_000);
});

test("formats compact tokens up to trillions and durations cleanly", () => {
  assert.equal(formatTokensCompact(150_000), "150k");
  assert.equal(formatTokensCompact(1_000_000), "1M");
  assert.equal(formatTokensCompact(1_500_000_000), "1.5B");
  assert.equal(formatTokensCompact(2_000_000_000_000), "2T");
  assert.equal(formatDurationCompact(90_000), "01:30");
  assert.equal(formatDurationCompact(3_665_000), "1:01:05");
});

test("enforces silent-until-5% warning, 100% hard cancel, and idempotent cap merging", () => {
  const bm = new BudgetManager(DEFAULT_CONFIG, null);
  bm.clearAllCaps();

  const started = bm.startCap("antigravity", {
    sessionId: "test-sess",
    maxTokens: 100_000,
    maxTimeMs: 600_000,
    currentSessionTokens: 50_000,
    promptKey: "use 100k tokens in 10 minutes",
    source: "hook",
  });
  assert.equal(started.reused, false);
  const origStart = started.cap.startTimeMs;

  // Duplicate background wakeup must NOT reset timer or baseline
  const dup = bm.startCap("antigravity", {
    sessionId: "test-sess",
    maxTokens: 100_000,
    currentSessionTokens: 80_000,
    promptKey: "use 100k tokens in 10 minutes",
    source: "hook",
  });
  assert.equal(dup.reused, true);
  assert.equal(dup.cap.startTimeMs, origStart);
  assert.equal(dup.cap.baselineTokens, 50_000);

  // 94% used -> completely silent
  const r94 = bm.evaluateForAi("antigravity", { current: { id: "test-sess", tokens: 144_000 } });
  assert.equal(r94.notifyAi, false);
  assert.equal(r94.hardStop, false);

  // 95% used (5% remaining) -> warn ONCE
  const r95 = bm.evaluateForAi("antigravity", { current: { id: "test-sess", tokens: 145_000 } });
  assert.equal(r95.status, "warn_5pct");
  assert.equal(r95.notifyAi, true);
  assert.equal(r95.hardStop, false);

  // 97% used -> do not spam
  const r97 = bm.evaluateForAi("antigravity", { current: { id: "test-sess", tokens: 147_000 } });
  assert.equal(r97.notifyAi, false);

  // 100% used -> hard stop
  const r100 = bm.evaluateForAi("antigravity", { current: { id: "test-sess", tokens: 150_000 } });
  assert.equal(r100.status, "exceeded");
  assert.equal(r100.hardStop, true);

  bm.markStopped("antigravity", { sessionId: "test-sess", clearCap: true });
  assert.equal(bm.getCap("antigravity"), null);
});

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "capit-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test("session caps survive restart and checks cannot consume another session's warning", t => {
  const file = path.join(tempHome(t), "state.json");
  let bm = new BudgetManager(DEFAULT_CONFIG, file);
  for (const sessionId of ["a", "b"]) {
    bm.startCap("codex", { sessionId, maxTokens: 1000, currentSessionTokens: 200 });
  }
  bm = new BudgetManager(DEFAULT_CONFIG, file);
  const data = { current: { id: "b", tokens: 1150 } };
  assert.equal(bm.evaluateForAi("codex", data, { sessionId: "c" }).hasCap, false);
  assert.equal(bm.evaluateForAi("codex", data, { sessionId: "a" }).metrics.usedTokens, 0);
  assert.equal(bm.evaluateForAi("codex", data).notifyAi, true);
  bm.markStopped("codex", { sessionId: "b" });
  assert.equal(bm.getCap("codex", "b"), null);
  assert.equal(bm.getCap("codex", "a").warned5Pct, false);
  bm.recordHeartbeat("codex", { sessionId: "uncapped" });
  assert.deepEqual(bm.sessionCandidates("codex"), ["a", "uncapped"]);
  bm.markStopped("codex", { sessionId: "uncapped" });
  assert.deepEqual(bm.sessionCandidates("codex"), ["a"]);
});

test("Antigravity preserves the warning for invocation and terminates immediately at the cap", () => {
  const bm = new BudgetManager(DEFAULT_CONFIG, null);
  bm.startCap("antigravity", { sessionId: "s", maxTokens: 1000 });
  const check = (source, tokens) =>
    bm.evaluateForAi("antigravity", { current: { id: "s", tokens } }, { source });
  assert.equal(check("pre_tool", 950).notifyAi, false);
  assert.equal(check("pre_invocation", 960).notifyAi, true);
  assert.equal(check("pre_invocation", 970).notifyAi, false);
  assert.equal(check("pre_invocation", 1000).terminateTurn, true);
});

test("distinguishes minute and million shorthand without dropping explicit units", () => {
  for (const [prompt, tokens, ms] of [
    ["10m cap", null, 600000], ["10M cap", 10000000, null],
    ["token cap 10m", 10000000, null], ["cap 10m tokens", 10000000, null],
    ["10m cap, use 1M tokens", 1000000, 600000],
    ["/capit 10M cap", 10000000, null],
  ]) {
    const result = parseUserInput(prompt);
    assert.deepEqual([result.maxTokens, result.maxTimeMs], [tokens, ms], prompt);
  }
});

test("installer leaves existing unreadable JSON content untouched", t => {
  const home = tempHome(t);
  fs.mkdirSync(path.join(home, ".claude"));
  const file = path.join(home, ".claude.json");
  const installer = new URL("../src/install/installer.mjs", import.meta.url);
  for (const raw of ['{"settings":', "null", "[]"]) {
    fs.writeFileSync(file, raw);
    const result = spawnSync(process.execPath, ["--input-type=module", "-e",
      'import { installAllHarnesses } from "' + installer.href + '"; installAllHarnesses();'],
      { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /readJsonSafe/);
    assert.equal(fs.readFileSync(file, "utf8"), raw);
  }
});

test("OpenCode install/uninstall keeps JSONC comments, other servers and custom capit entries", () => {
  const raw = '{ // "mcp": {}\n "mcp": { "other": {"url":"https://example.org"}, }, }';
  const installed = editOpenCodeConfig(raw);
  assert.match(installed, /CAPIT_HARNESS/);
  assert.equal(editOpenCodeConfig(installed), installed);
  assert.equal(editOpenCodeConfig(installed, true), raw);
  const custom = '{"mcp":{"capit":{"command":["custom"]}}}';
  assert.equal(editOpenCodeConfig(custom, true), custom);
  assert.throws(() => editOpenCodeConfig('{"mcp": {'));
});

test("running daemon routes concurrent checks, discovery and stops by session", { timeout: 10000 }, async t => {
  const home = tempHome(t);
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const cli = fileURLToPath(new URL("../bin/capit.mjs", import.meta.url));
  const daemon = spawn(process.execPath, [cli, "daemon"], {
    env: { ...process.env, HOME: home, USERPROFILE: home, CAPIT_PORT: String(port) },
  });
  try {
    await Promise.race([once(daemon.stdout, "data"), once(daemon, "exit").then(() => {
      throw new Error("Daemon failed to start");
    })]);
    const base = "http://127.0.0.1:" + port + "/api/";
    assert.equal((await (await fetch(base + "health")).json()).pid, daemon.pid);
    const post = async (route, sessionId, extras = {}) => {
      const res = await fetch(base + route, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ harness: "opencode", sessionId, summonWidget: false, ...extras }),
      });
      return res.json();
    };
    const manual = await post("cap/start", null, { harness: "codex", source: "manual", maxTimeMs: 10 });
    assert.equal(manual.cap.sessionId, null);
    await new Promise(resolve => setTimeout(resolve, 25));
    const claimed = await post("cap/check", "first", { harness: "codex", source: "pre_tool" });
    assert.equal(claimed.hardStop, true);
    assert.equal(claimed.metrics.id, manual.cap.id);
    assert.equal((await post("cap/check", "other", { harness: "codex" })).hasCap, false);
    for (const harness of ["antigravity", "claude", "codex"]) {
      await post("cap/start", "blocked", { harness, maxTimeMs: 1 });
      const deny = runHook(home, port, harness, "some_capit_report", "blocked");
      assert.equal(deny.decision, harness === "antigravity" ? "deny" : "block");
      for (const tool of ["capit_stop", "mcp__capit__capit_check"]) {
        assert.ok([undefined, "allow"].includes(runHook(home, port, harness, tool, "blocked").decision));
      }
    }
    for (const session of ["a", "b"]) {
      assert.equal((await post("cap/start", session, { maxTimeMs: 60000 })).ok, true);
    }
    assert.deepEqual((await post("opencode/sessions")).sessions, ["a", "b"]);
    assert.match((await post("cap/check", null, { source: "mcp" })).error, /session_id/);
    assert.equal((await post("cap/check", "c")).hasCap, false);
    assert.equal((await post("session/stop", "a", { capId: "stale" })).cleared, false);
    assert.equal((await post("cap/check", "a")).metrics.sessionId, "a");
    await post("cap/stop", "a");
    assert.equal((await post("cap/check", "a")).hasCap, false);
    assert.equal((await post("cap/check", "b")).metrics.sessionId, "b");
  } finally {
    if (daemon.exitCode === null && !daemon.signalCode) {
      const closed = once(daemon, "close");
      daemon.kill();
      await closed;
    }
  }
});

async function loadPlugin(t, home) {
  const { stripTypeScriptTypes } = await import("node:module");
  if (!stripTypeScriptTypes) return t.skip("Requires Node with TypeScript stripping");
  fs.mkdirSync(path.join(home, ".config", "opencode"), { recursive: true });
  const installed = runInstaller(home, "install");
  const source = fs.readFileSync(installed.opencode.pluginDest, "utf8")
    .replace('import { define } from "@opencode-ai/plugin/v2/promise";', "const define = x => x;")
    .replaceAll("os.homedir()", () => JSON.stringify(home));
  return import("data:text/javascript," + encodeURIComponent(stripTypeScriptTypes(source) +
    "\nexport { parseCapFromText };"));
}

test("OpenCode watcher retries failed interrupts before acknowledging cancellation", async t => {
  const plugin = await loadPlugin(t, tempHome(t));
  if (!plugin) return;
  assert.equal(plugin.parseCapFromText("10m cap").maxTokens, null);
  assert.equal(plugin.parseCapFromText("10M cap").maxTimeMs, null);
  assert.equal(plugin.parseCapFromText("/capit stop").command, "stop");
  assert.equal(plugin.parseCapFromText("task ".repeat(100) + "10m cap and 2M cap").maxTokens, 2000000);
  const timers = new Map();
  t.mock.method(globalThis, "setInterval", (fn, ms) => { timers.set(ms, fn); return ms; });
  t.mock.method(globalThis, "clearInterval", ms => timers.delete(ms));
  t.after(() => { delete globalThis.__capitEnforcerTimer; });
  let now = 1000, attempts = 0, stops = 0;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async url => {
    if (url.endsWith("/sessions")) return Response.json({ sessions: ["s"] });
    if (url.endsWith("/stop")) {
      stops++;
      return Response.json({ cleared: true });
    }
    return Response.json({ hasCap: true, hardStop: true, metrics: { id: "x", sessionId: "s" } });
  });
  await plugin.default.setup({ session: { interrupt: async () => {
    if (++attempts <= 2) throw new Error("temporary failure");
    return true;
  } } });
  await timers.get(1500)();
  for (const time of [1000, 3000, 4000]) {
    now = time;
    timers.get(1000)();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stops, time === 4000 ? 1 : 0);
  }
  assert.equal(attempts, 3);
  assert.equal(timers.has(1000), false);
});

test("installed OpenCode plugin warns once on outage and retries strict interruptions", async t => {
  const home = tempHome(t);
  fs.mkdirSync(path.join(home, ".capit"));
  const plugin = await loadPlugin(t, home);
  if (!plugin) return;
  const timers = new Map();
  t.mock.method(globalThis, "setInterval", (fn, ms) => { timers.set(ms, fn); return ms; });
  t.mock.method(globalThis, "clearInterval", ms => timers.delete(ms));
  t.after(() => { delete globalThis.__capitEnforcerTimer; });
  t.mock.method(globalThis, "fetch", async url => {
    if (url.endsWith("/sessions")) return Response.json({ sessions: ["s"] });
    throw new Error("offline");
  });
  const warnings = [];
  let interrupts = 0;
  await plugin.default.setup({ session: {
    synthetic: async ({ text }) => warnings.push(text),
    interrupt: async () => { interrupts++; return true; },
  } });
  await timers.get(1500)();
  for (const strictMode of [false, true, true]) {
    fs.writeFileSync(path.join(home, ".capit", "config.json"), JSON.stringify({ strictMode }));
    timers.get(1000)();
    await new Promise(resolve => setImmediate(resolve));
    if (!strictMode) assert.equal(interrupts, 0);
  }
  assert.equal(interrupts, 2);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /CapIt offline/);
});

test("a manual cap survives restart and a later prompt cannot reset its timer", t => {
  const state = path.join(tempHome(t), "state.json");
  const first = new BudgetManager(DEFAULT_CONFIG, state);
  const { cap } = first.startCap("codex", { source: "manual", maxTimeMs: 10000, maxTokens: 5000 });
  const restored = new BudgetManager(DEFAULT_CONFIG, state);
  const next = restored.startCap("codex", { sessionId: "new", maxTimeMs: 20000, maxTokens: 1000 });
  assert.equal(next.cap.id, cap.id);
  assert.equal(next.cap.startTimeMs, cap.startTimeMs);
  assert.equal(next.cap.maxTimeMs, 10000);
  assert.equal(next.cap.maxTokens, 1000);
  assert.equal(new BudgetManager(DEFAULT_CONFIG, state).getCap("codex", "new").id, cap.id);
});

function runHook(home, port, harness, name, sessionId = "test") {
  const hook = fileURLToPath(new URL("../src/hooks/capit-hook.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [hook, "--harness", harness, "--event", "pre_tool"], {
    encoding: "utf8", timeout: 4000,
    env: { ...process.env, HOME: home, USERPROFILE: home, CAPIT_PORT: String(port) },
    input: JSON.stringify({ session_id: sessionId, tool_name: name,
      toolCall: { name, args: { ServerName: "capit" } } }),
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout || "{}");
}

test("long prompts retain late limits and distinguish changes after character 400", () => {
  const start = "Review the following code. ".repeat(150);
  const a = parseUserInput(start + "Use 150k tokens and finish in 15m");
  assert.equal(a.maxTokens, 150000);
  assert.equal(a.maxTimeMs, 900000);
  assert.notEqual(a.promptKey, parseUserInput(start + "Use 100k tokens").promptKey);
  assert.ok(a.promptKey.length < 100);
});

test("explicit units override shorthand and media durations do not set deadlines", () => {
  for (const [prompt, tokens, ms] of [
    ["time cap 10M", null, 600000],
    ["10m cap and 2M cap", 2000000, 600000],
    ["2M cap and 10m cap", 2000000, 600000],
    ["use 1M tokens, finish in 15m", 1000000, 900000],
    ["Explain what happens in 10 minutes of this video", null, null],
    ["Summarize in 10 minutes of the podcast, finish in 5m", null, 300000],
  ]) {
    const parsed = parseUserInput(prompt);
    assert.deepEqual([parsed.maxTokens, parsed.maxTimeMs], [tokens, ms], prompt);
  }
});

function runInstaller(home, command) {
  const cli = fileURLToPath(new URL("../bin/capit.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [cli, command], {
    encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("uninstall before install and repeated upgrades preserve custom files, hooks and servers", t => {
  const home = tempHome(t);
  const files = [".claude/commands/capit.md", ".claude/skills/capit/SKILL.md",
    ".config/opencode/plugins/capit.ts", ".config/opencode/commands/capit.md"];
  const hook = { hooks: [{ type: "command", command: "node MyCapItReport.js" }] };
  const custom = { command: "my-custom-server" };
  const write = (name, data) => {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  };
  const read = name => fs.readFileSync(path.join(home, name), "utf8");
  for (const file of files) write(file, "custom");
  write(".claude/settings.json", JSON.stringify({ hooks: { PreToolUse: [hook] } }));
  write(".claude.json", JSON.stringify({ mcpServers: { capit: custom } }));
  for (const command of ["uninstall", "install", "install", "uninstall"]) {
    runInstaller(home, command);
    for (const file of files) assert.equal(read(file), "custom");
    assert.deepEqual(JSON.parse(read(".claude.json")).mcpServers.capit, custom);
    const entries = JSON.parse(read(".claude/settings.json")).hooks.PreToolUse;
    assert.deepEqual(entries[0], hook);
    assert.equal(entries.length, command === "install" ? 2 : 1);
  }
});

test("installer removes unchanged artifacts and preserves edits after installation", t => {
  const home = tempHome(t);
  const dir = path.join(home, ".config", "opencode");
  fs.mkdirSync(dir, { recursive: true });
  runInstaller(home, "install");
  const plugin = path.join(dir, "plugins", "capit.ts");
  const command = path.join(dir, "commands", "capit.md");
  assert.match(fs.readFileSync(plugin, "utf8"), /file:.*parser\.mjs/);
  fs.appendFileSync(plugin, "// customization");
  runInstaller(home, "uninstall");
  assert.equal(fs.existsSync(command), false);
  assert.equal(fs.existsSync(plugin), true);
});

test("unavailable daemon warns by default and strict mode denies ordinary tools", t => {
  const home = tempHome(t);
  const config = path.join(home, ".capit", "config.json");
  fs.mkdirSync(path.dirname(config));
  // Port zero cannot be a live daemon listener.
  for (const strictMode of [false, true]) {
    fs.writeFileSync(config, JSON.stringify({ strictMode, port: 0 }));
    for (const harness of ["antigravity", "claude", "codex"]) {
      const output = runHook(home, 0, harness, "shell");
      assert.match(JSON.stringify(output), /CapIt offline/);
      if (strictMode) assert.equal(output.decision, harness === "antigravity" ? "deny" : "block");
      else assert.ok([undefined, "allow"].includes(output.decision));
    }
  }
});

test("prompt text from older clients is hashed on start and when restoring state", t => {
  const file = path.join(tempHome(t), "state.json");
  const manager = new BudgetManager(DEFAULT_CONFIG, file);
  const text = "synthetic test prompt containing a unique marker";
  const start = { sessionId: "test", maxTokens: 10000, promptKey: text, source: "hook" };
  const original = manager.startCap("codex", start).cap;
  const key = parseUserInput(text).promptKey;
  assert.equal(original.promptKey, key);
  assert.ok(!fs.readFileSync(file, "utf8").includes(text));
  fs.writeFileSync(file, JSON.stringify({ caps: { codex: { ...original, promptKey: text } } }));
  const restored = new BudgetManager(DEFAULT_CONFIG, file);
  assert.equal(restored.getCap("codex", "test").promptKey, key);
  assert.ok(!fs.readFileSync(file, "utf8").includes(text));
  assert.equal(restored.startCap("codex", { ...start, promptKey: key }).cap.id, original.id);
});

test("OpenCode debug logging is opt-in and omits raw host errors and function bodies", async t => {
  const home = tempHome(t);
  const plugin = await loadPlugin(t, home);
  if (!plugin) return;
  const log = path.join(home, ".capit", "opencode-plugin.log");
  const original = process.env.CAPIT_DEBUG;
  t.after(() => {
    if (original === undefined) delete process.env.CAPIT_DEBUG;
    else process.env.CAPIT_DEBUG = original;
    clearInterval(globalThis.__capitEnforcerTimer);
    delete globalThis.__capitEnforcerTimer;
  });
  const ctx = { event: { subscribe() { throw Error("private-test-marker"); } } };
  delete process.env.CAPIT_DEBUG;
  await plugin.default.setup(ctx);
  assert.equal(fs.existsSync(log), false);
  process.env.CAPIT_DEBUG = "1";
  await plugin.default.setup(ctx);
  const data = fs.readFileSync(log, "utf8");
  assert.match(data, /Failed subscribing/);
  assert.doesNotMatch(data, /private-test-marker|subscribe\(\)/);
});
