import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, withDaemon } from "./fixture.mjs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { forEachLineLowMem } from "../src/daemon/trackers/stream-lines.mjs";
import { parseUserInput } from "../src/shared/parser.mjs";

function codexRecord(id, tokens) {
  return [
    { type: "session_meta", payload: { id } },
    { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: tokens } } } },
  ].map(row => JSON.stringify({ timestamp: new Date().toISOString(), ...row })).join("\n") + "\n";
}

function claudeRecord(requestId, tokens, length = 12) {
  return JSON.stringify({
    sessionId: "s", requestId, type: "assistant", timestamp: new Date().toISOString(),
    message: { content: [{ type: "text", text: "a".repeat(length) }], usage: { input_tokens: tokens } },
  }) + "\n";
}

test("Codex measures only new tokens and blocks at 100%", t =>
  withDaemon(t, ({ write, hook }) => {
    const file = ".codex/sessions/s.jsonl";
    write(file, codexRecord("s", 4000));
    hook("codex", "user_prompt", "s", { prompt: "Use 1000 tokens" });
    write(file, codexRecord("s", 4900));
    assert.deepEqual(hook("codex", "pre_tool", "s", { tool_name: "Bash" }), {});
    write(file, codexRecord("s", 5000));
    assert.equal(hook("codex", "pre_tool", "s", { tool_name: "Bash" }).decision, "block");
  }));

test("a Claude warning leaves approval to the host, then blocks at the cap", t =>
  withDaemon(t, ({ write, hook }) => {
    const file = ".claude/projects/project/s.jsonl";
    const first = claudeRecord("first", 1200);
    write(file, first);
    hook("claude", "user_prompt", "s", { prompt: "Use 1000 tokens" });
    const check = () => hook("claude", "pre_tool", "s", { tool_name: "Write" });
    write(file, first + claudeRecord("second", 950));
    const warning = check();
    assert.match(warning.hookSpecificOutput.additionalContext, /warning/i);
    assert.equal(warning.hookSpecificOutput.permissionDecision, undefined);
    assert.equal(warning.decision, undefined);
    assert.deepEqual(check(), {});
    write(file, first + claudeRecord("second", 1000));
    assert.equal(check().hookSpecificOutput.permissionDecision, "deny");
  }));

for (const claim of ["heartbeat", "cap/start", "cap/check"]) {
  test("manual cap claimed via " + claim + " excludes history without resetting its timer", t =>
    withDaemon(t, async ({ write, post }) => {
      const file = write(".codex/sessions/resumed.jsonl", codexRecord("resumed", 50000));
      const old = new Date(Date.now() - 3600000);
      fs.utimesSync(file, old, old);
      const { cap } = await post("cap/start", { harness: "codex", source: "manual", maxTokens: 1000 });
      assert.equal(cap.sessionId, null);
      const session = { harness: "codex", sessionId: "resumed" };
      await post(claim, { ...session, source: "hook", maxTokens: 2000 });
      fs.writeFileSync(file, codexRecord("resumed", 50100));
      const check = await post("cap/check", { ...session, source: "pre_tool" });
      assert.equal(check.metrics.id, cap.id);
      assert.equal(check.metrics.startTimeMs, cap.startTimeMs);
      assert.equal(check.metrics.maxTokens, 1000);
      assert.deepEqual([check.metrics.usedTokens, check.hardStop], [100, false]);
    }));
}

test("MCP asks for an ID when unresolved and accepts a known session", t =>
  withDaemon(t, async ({ mcp, post, state }) => {
    const reply = mcp("capit_start", { max_tokens: 1000 });
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /session_id/);
    assert.equal((await state()).harnesses.codex.current, null);
    const session = { harness: "codex", sessionId: "first" };
    await post("heartbeat", session);
    assert.equal(mcp("capit_start", { max_tokens: 1000 }).isError, false);
    assert.equal((await post("cap/check", session)).hasCap, true);
  }));

test("Claude counts usage after a 600 KiB content field", t =>
  withDaemon(t, async ({ write, post }) => {
    const file = ".claude/projects/example/s.jsonl";
    const first = claudeRecord("a", 100);
    write(file, first);
    const session = { harness: "claude", sessionId: "s" };
    await post("cap/start", { ...session, source: "hook", maxTokens: 1000 });
    write(file, first + claudeRecord("b", 1300, 600 * 1024));
    const check = await post("cap/check", { ...session, source: "pre_tool" });
    assert.deepEqual([check.metrics.usedTokens, check.hardStop], [1300, true]);
  }));

test("oversized log records handle escapes, nested arrays, UTF-8 boundaries and EOF", t => {
  const { write } = fixture(t);
  const content = "😊\\\"[]".repeat(100000);
  const id = "sess-ş";
  const file = write("log.jsonl", [
    JSON.stringify({ padding: "x".repeat(65535 - '{"padding":"'.length) + "😊" }),
    JSON.stringify({ id, usage: { input_tokens: 7 }, content, output_tokens: 8 }),
    JSON.stringify({ content: [[{ value: content }]], id, usage: { input_tokens: 12 } }),
    JSON.stringify({ id, input_tokens: 99 }),
  ].join("\r\n"));
  const rows = [];
  forEachLineLowMem(file, line => rows.push(JSON.parse(line)));
  assert.ok(rows[0].padding.endsWith("😊"));
  assert.deepEqual(rows.slice(1).map(r => r.id), [id, id, id]);
  assert.deepEqual([rows[1].usage.input_tokens, rows[1].output_tokens, rows[2].usage.input_tokens,
    rows[3].input_tokens], [7, 8, 12, 99]);
});

test("OpenCode reads a resumed session before the database marks it busy", t =>
  withDaemon(t, async ({ write, post }) => {
    const db = new DatabaseSync(write(".local/share/opencode/opencode.db", ""));
    try {
      const now = Date.now();
      db.exec("CREATE TABLE session_v2 (id TEXT, title TEXT, tokens_input INTEGER, tokens_output INTEGER, " +
        "tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, " +
        "time_created INTEGER, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER)");
      const insert = db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, 0, 0, 0, 0, ?, ?, ?, ?)");
      insert.run("s", "Resumed", 50000, now - 120000, now - 30000, now - 60000, now - 30000);
      insert.run("other", "Busy", 90000, now - 100000, now, now - 3000, 0);
      const session = { harness: "opencode", sessionId: "s" };
      await post("cap/start", { ...session, source: "hook", maxTokens: 1000 });
      db.prepare("UPDATE session_v2 SET time_busy=?, time_updated=?, tokens_input=50100 WHERE id='s'")
        .run(Date.now(), Date.now());
      const c = await post("cap/check", { ...session, source: "pre_invocation" });
      assert.deepEqual([c.metrics.usedTokens, c.hardStop], [100, false]);
    } finally {
      db.close();
    }
  }));

test("Antigravity reads the initial count even when the status still says idle", t =>
  withDaemon(t, async ({ write, post }) => {
    const root = ".gemini/antigravity/";
    const db = new DatabaseSync(write(root + "conversation_summaries.db", ""));
    try {
      db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, status TEXT, " +
        "last_modified_time TEXT, not_fully_idle INTEGER, killed INTEGER)");
      db.prepare("INSERT INTO conversation_summaries VALUES ('s','Resumed','CASCADE_RUN_STATUS_IDLE',?,0,0)")
        .run(new Date().toISOString());
      const file = root + "brain/s/.system_generated/logs/transcript.jsonl";
      const row = n => JSON.stringify({ input_tokens: n, created_at: new Date().toISOString() }) + "\n";
      const old = row(50000);
      write(file, old);
      const session = { harness: "antigravity", sessionId: "s" };
      await post("cap/start", { ...session, source: "hook", maxTokens: 1000 });
      db.exec("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_RUNNING'");
      write(file, old + row(100));
      const c = await post("cap/check", { ...session, source: "pre_invocation" });
      assert.deepEqual([c.metrics.usedTokens, c.hardStop], [100, false]);
    } finally {
      db.close();
    }
  }));

for (const name of ["opencode.json", "opencode.jsonc"]) {
  test("OpenCode preserves other servers on install, reinstall and uninstall in " + name, t => {
    const { write, json } = fixture(t);
    const raw = '{"mcp":{"existing":{"type":"local","command":["other"]}}}';
    const file = write(".config/opencode/" + name, raw);
    for (let i = 0; i < 2; i++) {
      const report = json(["bin/capit.mjs", "install"]).opencode;
      assert.equal(report.mcpPatched, true);
      const { mcp } = JSON.parse(fs.readFileSync(file, "utf8"));
      assert.equal(mcp.capit.environment.CAPIT_HARNESS, "opencode");
      assert.deepEqual(mcp.existing.command, ["other"]);
    }
    json(["bin/capit.mjs", "uninstall"]);
    assert.equal(fs.readFileSync(file, "utf8"), raw);
  });
}

test("OpenCode never shadows a custom server in a second config file", t => {
  const { write, json } = fixture(t);
  const raw = '{"mcp":{"capit":{"command":["custom"]}}}';
  const file = write(".config/opencode/opencode.json", raw);
  const other = write(".config/opencode/opencode.jsonc", "{/* keep */}");
  const report = json(["bin/capit.mjs", "install"]).opencode;
  assert.equal(report.mcpPatched, false);
  assert.equal(report.pluginInstalled, true);
  json(["bin/capit.mjs", "uninstall"]);
  assert.equal(fs.readFileSync(file, "utf8"), raw);
  assert.equal(fs.readFileSync(other, "utf8"), "{/* keep */}");
});

test("Codex install preserves quoted, dotted and inline TOML declarations", t => {
  const { write, json } = fixture(t);
  for (const raw of [
    '[mcp_servers."capit"]\ncommand = "custom"\n',
    "[ 'mcp_servers' . 'capit' ]  # keep\ncommand = 'custom'\n",
    '[mcp_servers . capit]\ncommand = "custom"\n',
    '[mcp_servers]\n"capit".command = "custom"\n',
    'mcp_servers.capit = { command = "custom" }\n',
    'mcp_servers = { capit = { command = "custom" } }\n',
    '[mcp_servers."cap\\u0069t"]\ncommand = "custom"\n',
  ]) {
    const file = write(".codex/config.toml", raw);
    json(["bin/capit.mjs", "install"]);
    assert.equal(fs.readFileSync(file, "utf8"), raw);
    json(["bin/capit.mjs", "uninstall"]);
    assert.equal(fs.readFileSync(file, "utf8"), raw);
  }
  const file = write(".codex/config.toml", '# [mcp_servers.capit]\n[mcp_servers.other]\ncommand = "ok"\n');
  json(["bin/capit.mjs", "install"]);
  assert.match(fs.readFileSync(file, "utf8"), /^# BEGIN CAPIT MCP$/m);
});

test("missing meter is reported to CLI, MCP and hooks without disabling tracking", t =>
  withDaemon(t, async ({ run, mcp, hook, state }) => {
    const result = run(["bin/capit.mjs", "show"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /widget/i);
    assert.equal(mcp("capit_show").isError, true);
    const show = hook("codex", "user_prompt", "s", { prompt: "/capit" });
    assert.match(show.hookSpecificOutput.additionalContext, /widget binary missing/i);
    const start = mcp("capit_start", { max_tokens: 1000, session_id: "s" });
    assert.equal(start.isError, false);
    assert.match(start.content[0].text, /tracking continues/i);
    const snapshot = await state();
    assert.equal(snapshot.widgetVisible, false);
    assert.equal(snapshot.harnesses.codex.current.maxTokens, 1000);
  }));

test("custom threshold reports the actual amount left even after jumping past it", t =>
  withDaemon(t, async ({ write, post, state }) => {
    const session = { harness: "codex", sessionId: "s" };
    const file = ".codex/sessions/s.jsonl";
    write(file, codexRecord("s", 0));
    const start = await post("cap/start", { ...session, source: "hook", maxTokens: 1000 });
    assert.match(start.aiNotice, /80%/);
    assert.equal((await state()).warnFraction, 0.8);
    write(file, codexRecord("s", 800));
    const peek = await post("cap/check", { ...session, source: "pre_tool", consumeNotices: false });
    assert.equal(peek.metrics.remainingTokens, 200);
    assert.match(peek.message, /20%/);
    write(file, codexRecord("s", 830));
    const check = await post("cap/check", { ...session, source: "pre_tool" });
    assert.equal(check.notifyAi, true);
    assert.match(check.message, /17%/);
    assert.equal((await post("cap/check", session)).notifyAi, false);
  }, { warnFraction: 0.8 }));

for (const [prompt, tokens, minutes] of [
  ["Build the search page in 15 minutes, token cap 150k.", 150000, 15],
  ["Use 150k tokens in 10m", 150000, 10],
  ["Use 150k tokens and 10 minutes", 150000, 10],
  ["You have 10 minutes and 50k tokens", 50000, 10],
  ["Build a countdown timer for 60 seconds", null, null],
  ["1h 30m cap", null, 90],
  ["1 hour and 30 minutes max", null, 90],
  ["You have 1 hour and 30 minutes", null, 90],
  ["/capit 100k tokens", 100000, null],
  ["/capit 100,000 tokens", 100000, null],
  ["/capit 15m", null, 15],
  ["/capit 1h 30m", null, 90],
  ["Explain what happens in 1h 30m of this video", null, null],
  ["Explain what happens in 1h 30m of this video, finish in 8m", null, 8],
  ["The unit test fails after a timeout of 30 seconds", null, null],
  ["Timeout of 30 seconds", null, 0.5],
]) {
  test("parses prompt: " + prompt, () => {
    const parsed = parseUserInput(prompt);
    assert.deepEqual([parsed.maxTokens, parsed.maxTimeMs], [tokens, minutes === null ? null : minutes * 60000]);
  });
}

test("software limits, documentation and quoted commands never start a task budget", () => {
  for (const prompt of [
    "Implement a 10 second timeout for the API call",
    "Please fix our 60s timeout bug.",
    "There's a 10 minute limit on uploads. Remove it.",
    "Add an example of a 100k token cap to README.md",
    "Set the API timeout to 30 seconds.",
    "Change the request time limit to 2 minutes.",
    "Document the 5m cap on uploads.",
    "Explain the token limit of 150k for this model.",
    "The API has a 1M token limit.",
    "Add a unit test for a 10 minute timer.",
    "Write a test using the prompt \"You have 30 minutes and 5000 tokens\".",
    "Show `/capit 100k tokens` in the docs.",
    "The log says:\n```\n/capit 3m\nUse 2M tokens\n```",
    "For example, use 50k tokens to write a test.",
    "How does a 10m cap work?",
    "Add a 100k token cap to README.md",
    "The API rate limit is 60s.",
    "The login link expires in 15 minutes.",
    "Example: You have 5 minutes and 2K tokens.",
    "Show an example of how to use /capit 100k tokens",
    "For example, use 50k tokens and 10 minutes",
    "You have 8 days to finish.",
  ]) {
    const result = parseUserInput(prompt);
    assert.deepEqual([result.command, result.maxTimeMs, result.maxTokens], [null, null, null], prompt);
  }
});

test("real budgets still apply alongside an unrelated limit in the same prompt", () => {
  for (const [prompt, tokens, ms] of [
    ["Implement a 10 second timeout for the API call in 5 minutes", null, 300000],
    ["You have 20m to fix our 60s timeout bug.", null, 1200000],
    ["Add an example of a 100k token cap to README.md. Token cap 25k.", 25000, null],
    ["Document the 100k token cap and use 5k tokens for this task.", 5000, null],
    ["Write `/capit 10m` in the docs. You have 5m and 20k tokens.", 20000, 300000],
    ["Fix the parser in 15 minutes, token cap 150k.", 150000, 900000],
    ["Set a 30 second timer for yourself.", null, 30000],
    ["10 second timeout", null, 10000],
    ["Fix the parser, 100k token cap.", 100000, null],
    ["Fix the bug, 10m cap", null, 600000],
    ["Give yourself a 10 minute timer", null, 600000],
    ["You have 7 days to finish.", null, 604800000],
    ["/capit 15m", null, 900000],
  ]) {
    const result = parseUserInput(prompt);
    assert.deepEqual([result.maxTokens, result.maxTimeMs], [tokens, ms], prompt);
  }
});

test("a Codex request about software timeouts cannot create or replace a cap", t =>
  withDaemon(t, async ({ hook, post }) => {
    const session = { harness: "codex", sessionId: "timeout-test" };
    const prompt = text => hook("codex", "user_prompt", session.sessionId, { prompt: text });
    prompt("Implement a 10 second timeout for the API call");
    assert.equal((await post("cap/check", session)).hasCap, false);
    prompt("You have 5 minutes for this task.");
    const original = (await post("cap/check", session)).metrics;
    assert.equal(original.maxTimeMs, 300000);
    prompt("Please fix our 60s timeout bug.");
    prompt("Add an example of a 100k token cap to README.md");
    const current = (await post("cap/check", session)).metrics;
    assert.equal(current.id, original.id);
    assert.equal(current.maxTimeMs, 300000);
    assert.equal(current.maxTokens, null);
  }));

test("the daemon stays local and refuses browser requests from other origins", t =>
  withDaemon(t, async ({ base, run, post }) => {
    const check = run(["--input-type=module", "-e",
      'import { loadConfig } from "./src/shared/config.mjs"; console.log(loadConfig().host);']);
    assert.equal(check.stdout.trim(), "127.0.0.1");
    const response = await fetch(base + "state", { headers: { Origin: "https://example.invalid" } });
    assert.equal(response.status, 403);
    const result = await post("cap/start", { harness: "codex", sessionId: "local", maxTokens: 1000 });
    assert.equal(result.ok, true);
    const stop = await fetch(base + "cap/stop", {
      method: "POST", headers: { Origin: "null" }, body: "{}",
    });
    assert.equal(stop.status, 403);
    assert.equal((await post("cap/check", { harness: "codex", sessionId: "local" })).hasCap, true);
  }, { host: "example.invalid" }));

test("Codex installation explains the hook trust step and limits automatic starts to actual tasks", t => {
  const { write, json } = fixture(t);
  write(".codex/config.toml", "");
  const { codex } = json(["bin/capit.mjs", "install"]);
  assert.equal(codex.installed, true);
  assert.match(codex.nextStep, /\/hooks/);
  assert.match(codex.nextStep, /Settings > Hooks/);
  const config = JSON.parse(fs.readFileSync(codex.hooksPath, "utf8"));
  for (const name of ["UserPromptSubmit", "PreToolUse", "Stop"]) {
    assert.ok(config.hooks[name].some(entry => entry.hooks.some(h => h.command.includes("capit-hook.mjs"))));
  }
  assert.match(fs.readFileSync(codex.skillPath, "utf8"), /Ignore documentation examples/);
});

test("MCP cannot loosen, stop or resurrect user budgets and can only tighten", t =>
  withDaemon(t, async ({ hook, post, mcp }) => {
    const target = { harness: "codex", sessionId: "s" };
    const call = (tool, args) => mcp(tool, { harness: "codex", session_id: "s", ...args });
    hook("codex", "user_prompt", "s", { prompt: "You have 10 seconds to finish" });
    const check = () => post("cap/check", target);
    const original = (await check()).metrics;
    assert.equal(call("capit_start", { max_seconds: 120 }).isError, true);
    assert.equal(call("capit_stop").isError, true);
    assert.equal(call("capit_start", { max_seconds: 8, max_output_tokens: 40 }).isError, false);
    const next = (await check()).metrics;
    assert.equal(next.id, original.id);
    assert.equal(next.startTimeMs, original.startTimeMs);
    assert.equal(next.maxOutputTokens, 40);
    assert.equal(next.maxTimeMs, 8000);
    await post("cap/start", { ...target, source: "manual", maxTimeMs: 1 });
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal((await check()).hardStop, true);
    assert.equal(call("capit_stop").isError, true);
    assert.equal(call("capit_start", { max_tokens: 300 }).isError, true);
    assert.equal((await check()).hardStop, true);
    hook("codex", "user_prompt", "s", { prompt: "/capit stop" });
    assert.equal((await check()).hasCap, false);
  }));

test("MCP cannot replace an old user timer even after 90 seconds", async () => {
  const { BudgetManager } = await import("../src/daemon/budget.mjs");
  const manager = new BudgetManager({ warnFraction: 0.95 }, null);
  const first = manager.startCap("codex", { sessionId: "s", source: "hook", maxTokens: 200,
    startTimeMsOverride: Date.now() - 120000, currentSessionTokens: 1000 });
  const again = manager.startCap("codex", { sessionId: "s", source: "mcp", maxTokens: 900,
    forceNew: true, currentSessionTokens: 1150 });
  assert.equal(again.cap.id, first.cap.id);
  assert.equal(again.cap.maxTokens, 200);
  assert.equal(again.cap.baselineTokens, 1000);
});

test("reasoning, output, shorthand and small limits", () => {
  for (const [prompt, tokens, ms, reasoning, output] of [
    ["/capit 15m 50k tokens", 50000, 900000],
    ["/capit 50k tokens 15m", 50000, 900000],
    ["/capit 5s", null, 5000],
    ["/capit 100 tokens", 100, null],
    ["/capit reasoning 5000", null, null, 5000],
    ["/capit output 2000", null, null, undefined, 2000],
    ["/capit total 50000", 50000, null],
    ["/capit thinking 30s", null, 30000],
    ["Limit your thinking to 5 minutes", null, 300000],
    ["Do not think for more than 30 seconds", null, 30000],
    ["Do not spend more than 5000 tokens on this", 5000, null],
    ["You have 1000 reasoning tokens", null, null, 1000],
    ["/capit reasoning 1k output 400 20s", null, 20000, 1000, 400],
  ]) {
    const p = parseUserInput(prompt);
    assert.deepEqual([p.maxTokens, p.maxTimeMs, p.maxReasoningTokens, p.maxOutputTokens],
      [tokens, ms, reasoning, output], prompt);
  }
  assert.ok(parseUserInput("/capit 0s").error);
});

test("category counters start at baseline and stop on the first reported limit", t =>
  withDaemon(t, async ({ post, write, hook, state }) => {
    const record = (reasoning, output) => codexRecord("s", 600).replace('"input_tokens":600',
      '"input_tokens":600,"output_tokens":' + (reasoning + output) + ',"reasoning_output_tokens":' + reasoning);
    const file = ".codex/sessions/s.jsonl";
    write(file, record(1200, 800));
    hook("codex", "user_prompt", "s", { prompt: "/capit reasoning 100 output 50" });
    const check = () => post("cap/check", { harness: "codex", sessionId: "s" });
    write(file, record(1295, 810));
    const warning = await check();
    assert.equal(warning.notifyAi, true);
    assert.match(warning.message, /reasoning/);
    assert.equal(warning.metrics.usedOutputTokens, 10);
    assert.equal(warning.metrics.usedReasoningTokens, 95);
    assert.equal((await check()).notifyAi, false);
    write(file, record(1296, 850));
    assert.equal((await check()).hardStop, true);
    const snap = await state();
    assert.equal(snap.harnesses.codex.enforcement, "Tool blocking");
    assert.match(snap.harnesses.codex.current.categorySummary, /Output/);
    assert.equal(snap.harnesses.opencode.enforcement, "Monitoring only");
    assert.equal(snap.harnesses.antigravity.enforcement, "Next invocation");
  }));

test("named and persistent presets support overrides, opt out, and session isolation", t =>
  withDaemon(t, async ({ hook, post }) => {
    const check = id => post("cap/check", { harness: "codex", sessionId: id });
    hook("codex", "user_prompt", "a", { prompt: "Review my code" });
    assert.equal((await check("a")).metrics.maxTokens, 777);
    hook("codex", "user_prompt", "b", { prompt: "/capit deep" });
    assert.equal((await check("b")).metrics.maxTimeMs, 1800000);
    hook("codex", "user_prompt", "a", { prompt: "/capit unlimited" });
    assert.equal((await check("a")).hasCap, false);
    assert.equal((await check("b")).hasCap, true);
  }, { defaultPreset: "quick", presets: { quick: { maxTokens: 777 } } }));

test("launcher interrupts a real tool-free child and cleans up only its cap", t =>
  withDaemon(t, async ({ run, post }) => {
    const other = { harness: "codex", sessionId: "other" };
    await post("cap/start", { ...other, maxTokens: 500 });
    const args = ["bin/capit.mjs", "run", "--harness", "codex", "--budget", "1s", "--", process.execPath, "-e"];
    const result = run([...args, "console.log('started'); setTimeout(() => console.log('late'),6000)"]);
    assert.equal(result.status, 124, result.stderr);
    assert.equal(result.stdout.trim(), "started");
    assert.equal((await post("cap/check", other)).hasCap, true);
    assert.equal(run([...args, "process.exit(7)"]).status, 7);
  }));

test("launcher watches new reasoning usage even without a pre-tool call", t =>
  withDaemon(t, async ({ run, write, post }) => {
    const file = write(".codex/sessions/s.jsonl", codexRecord("s", 600));
    const next = codexRecord("s", 600).replace('"input_tokens":600',
      '"input_tokens":600,"output_tokens":60,"reasoning_output_tokens":55');
    const child = "require('fs').writeFileSync(process.argv[1],process.argv[2]);setTimeout(()=>{},6000)";
    const result = run(["bin/capit.mjs", "run", "--harness", "codex", "--session", "s",
      "--budget", "reasoning 50", "--", process.execPath, "-e", child, file, next]);
    assert.equal(result.status, 124, result.stderr);
    assert.match(result.stderr, /reasoning tokens/);
    assert.equal((await post("cap/check", { harness: "codex", sessionId: "s" })).hasCap, false);
  }));

test("Codex adapter targets its own thread and turn and retries a failed interrupt", async () => {
  const { watchCodexTurn } = await import("../src/shared/interrupt.mjs");
  const calls = [], notices = [], errors = [];
  let polls = 0;
  const dispose = watchCodexTurn({
    threadId: "s", turnId: "turn", intervalMs: 50,
    check: async () => ({ hasCap: true, hardStop: ++polls > 2, notifyAi: true, message: "finish",
      metrics: { id: "cap", sessionId: "s", harnessId: "codex" } }),
    request: async (...args) => { calls.push(args); if (calls.length === 1) throw Error("busy"); },
    onError: err => errors.push(err.message), onWarning: text => notices.push(text),
  });
  try {
    for (let i = 0; i < 40 && calls.length < 2; i++) await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(notices, ["finish"]);
    assert.deepEqual(errors, ["busy"]);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], ["turn/interrupt", { threadId: "s", turnId: "turn" }]);
  } finally { dispose(); }
});

test("streaming Claude adapter ignores other sessions and respects disposal", async () => {
  const { watchClaudeQuery } = await import("../src/shared/interrupt.mjs");
  let calls = 0, polls = 0;
  const controller = new AbortController();
  const options = { sessionId: "s", intervalMs: 50, signal: controller.signal,
    query: { interrupt: async () => { calls++; } },
    check: async () => ({ hasCap: true, hardStop: true,
      metrics: { id: "cap", sessionId: ++polls === 1 ? "other" : "s", harnessId: "claude" } }),
  };
  const dispose = watchClaudeQuery(options);
  try {
    await new Promise(r => setImmediate(r));
    assert.equal(calls, 0);
    for (let i = 0; i < 20 && !calls; i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(calls, 1);
    controller.abort();
    watchClaudeQuery(options);
    await new Promise(r => setImmediate(r));
    assert.equal(calls, 1);
  } finally { dispose(); }
});

test("launcher pairs a first inherited session and enforces its first tool-free token burst", t =>
  withDaemon(t, ({ run, write }) => {
    const file = write(".codex/sessions/s.jsonl", codexRecord("s", 500));
    const child = [
      "const cp = require('node:child_process')",
      "cp.execFileSync(process.execPath,['src/hooks/capit-hook.mjs','--harness','codex','--event','user_prompt'],{input:JSON.stringify({prompt:'review',session_id:'s'})})",
      "require('node:fs').writeFileSync(process.argv[1],process.argv[2])",
      "setTimeout(()=>{},6000)",
    ].join(";");
    const result = run(["bin/capit.mjs", "run", "--harness", "codex", "--budget", "100 tokens",
      "--", process.execPath, "-e", child, file, codexRecord("s", 610)]);
    assert.equal(result.status, 124, result.stderr);
    assert.match(result.stderr, /110 \/ 100 tokens/);
  }));

test("absent reasoning telemetry is visible instead of a false zero", t =>
  withDaemon(t, async ({ hook, write, state }) => {
    write(".codex/sessions/s.jsonl", codexRecord("s", 2500));
    hook("codex", "user_prompt", "s", { prompt: "/capit reasoning 500" });
    assert.match((await state()).harnesses.codex.current.categorySummary, /n\/a/);
  }));

test("ordinary words are not read as short durations or huge token limits", () => {
  for (const prompt of [
    "Build both\nBoth go in as drawn, with fewer but stronger posts. I test and update your game",
    "Use this for as long as you like", "Put it in a D shape", "Build the game in 3D", "Convert it in 2d",
    "Think about this for a second", "I'll be back in 10 minutes", "We launch in 5 minutes, check the page",
    "Limit to a T-shirt design", "Cap a B-tree node",
  ]) assert.equal(parseUserInput(prompt).hasCap, false, prompt);
  for (const [prompt, ms] of [["Finish in ten minutes", 600000], ["You have an hour", 3600000], ["Fix it in 5m", 300000],
    ["You have 3 days", 259200000], ["I need this in 5 minutes", 300000], ["Finish within a minute", 60000],
    ["max 30s", 30000], ["Do it in half an hour", 1800000]]) {
    assert.equal(parseUserInput(prompt).maxTimeMs, ms, prompt);
  }
  assert.equal(parseUserInput("Use half a million tokens").maxTokens, 500000);
});

test("off and on commands are recognized, but not in examples", () => {
  for (const text of ["/capit off", "/CapIt disable", "This is wrong. /capit off"]) assert.equal(parseUserInput(text).command, "off", text);
  for (const text of ["/capit on", "/capit enable"]) assert.equal(parseUserInput(text).command, "on", text);
  for (const text of ["Document /capit off", "Add `/capit off` to the page", "turn the lights off"]) {
    assert.notEqual(parseUserInput(text).command, "off", text);
  }
});

const gone = async base => {
  for (let i = 0; i < 50; i++) {
    try { await fetch(base + "health"); } catch { return true; }
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
};

// A fetch can reuse a connection to the daemon that just exited, so try again.
const daemonPid = async base => {
  for (let i = 0; ; i++) {
    try { return (await (await fetch(base + "health")).json()).pid; } catch (error) { if (i > 20) throw error; }
    await new Promise(r => setTimeout(r, 100));
  }
};

const end = async pid => {
  try { process.kill(pid); } catch { return; }
  for (let i = 0; i < 50; i++) {
    try { process.kill(pid, 0); } catch { break; }
    await new Promise(r => setTimeout(r, 100));
  }
  // Windows holds on to its folder a moment longer.
  await new Promise(r => setTimeout(r, 400));
};

test("/capit off frees a blocked session, stops the daemon and lasts until /capit on", t =>
  withDaemon(t, async ({ home, hook, run, base }) => {
    const off = path.join(home, ".capit", "off");
    const tool = { tool_name: "Bash" };
    hook("codex", "user_prompt", "s", { prompt: "/capit 1s" });
    await new Promise(r => setTimeout(r, 1100));
    assert.equal(hook("codex", "pre_tool", "s", tool).decision, "block");
    assert.equal(hook("codex", "pre_tool", "s", { tool_name: "capit_off" }).decision, "block", "The AI cannot switch off a spent budget");

    assert.match(hook("claude", "user_prompt", "c", { prompt: "/capit off" }).hookSpecificOutput.additionalContext, /CapIt is off/);
    assert.ok(fs.existsSync(off));
    assert.deepEqual(hook("codex", "pre_tool", "s", tool), {});
    assert.ok(await gone(base), "The daemon kept running");

    // Off beats strict mode, budgets in prompts and anything that starts the daemon.
    assert.deepEqual(hook("claude", "pre_tool", "c", tool), {});
    assert.deepEqual(hook("claude", "user_prompt", "c", { prompt: "You have 5 minutes" }), {});
    assert.equal(hook("antigravity", "pre_tool", "a").decision, "allow");
    assert.deepEqual(hook("antigravity", "pre_invocation", "a", { invocationNum: 0, prompt: "Use 100 tokens" }), {});
    assert.match(hook("claude", "user_prompt", "c", { prompt: "/capit 5m" }).hookSpecificOutput.additionalContext, /turned off/);
    assert.match(run(["bin/capit.mjs", "start"]).stderr, /turned off/);
    assert.ok(await gone(base));

    const on = hook("antigravity", "pre_invocation", "a", { invocationNum: 0, prompt: "/capit on" });
    assert.equal(on.terminationBehavior, "terminate");
    assert.ok(!fs.existsSync(off));
    const pid = await daemonPid(base);
    try {
      assert.deepEqual(hook("codex", "pre_tool", "s", tool), {}, "An old budget came back");
      hook("codex", "user_prompt", "n", { prompt: "/capit 5m" });
      assert.equal((await (await fetch(base + "state")).json()).harnesses.codex.current.maxTimeMs, 300000);
    } finally { await end(pid); }
  }, { strictMode: true }));

test("the AI and the command line can switch CapIt off and on", t =>
  withDaemon(t, async ({ home, mcp, run, base }) => {
    const off = path.join(home, ".capit", "off");
    assert.match(mcp("capit_off").content[0].text, /CapIt is off/);
    assert.ok(await gone(base));
    const start = mcp("capit_start", { max_minutes: 5, session_id: "s" });
    assert.match(start.content[0].text, /turned off/);
    assert.ok(fs.existsSync(off));
    assert.equal(mcp("capit_on").isError, false);
    const pid = await daemonPid(base);
    try {
      assert.equal(run(["bin/capit.mjs", "off"]).status, 0);
      assert.ok(await gone(base));
    } finally { await end(pid); }
  }));

test("a budget left behind by a stopped daemon does not return with /capit on", t =>
  withDaemon(t, async ({ post, hook, base }) => {
    await post("cap/start", { harness: "codex", sessionId: "s", source: "hook", maxTimeMs: 1 });
    const pid = await daemonPid(base);
    await end(pid);
    assert.ok(await gone(base));
    hook("codex", "user_prompt", "s", { prompt: "/capit off" });
    hook("codex", "user_prompt", "s", { prompt: "/capit on" });
    const next = await daemonPid(base);
    try { assert.deepEqual(hook("codex", "pre_tool", "s", { tool_name: "Bash" }), {}); } finally { await end(next); }
  }));

test("the OpenCode plugin switches CapIt off without reporting an outage", async t => {
  const f = fixture(t);
  f.write("plugin-test.mjs", `
    import fs from "node:fs"; import os from "node:os"; import path from "node:path";
    globalThis.fetch = async () => { throw Error("must stay silent"); };
    const plugin = (await import("./plugin.ts")).default;
    const said = [];
    const events = ["/capit off", "Use 100 tokens", "/capit 5m", "/capit on"].map(text => ({ type: "session.next.prompted", properties: { sessionID: "s", prompt: { text } } }));
    await plugin.setup({ session: { synthetic: async m => said.push(m.text), interrupt: async () => said.push("interrupted") },
      event: { subscribe: async function* () { yield* events; } } });
    await new Promise(r => setTimeout(r, 300));
    console.log(JSON.stringify({ said, off: fs.existsSync(path.join(os.homedir(), ".capit", "off")) }));
    process.exit(0);`);
  const source = fs.readFileSync(path.join(f.dir, "src/hooks/opencode-plugin.ts"), "utf8")
    .replace('import { define } from "@opencode-ai/plugin/v2/promise";', "const define = value => value;")
    .replace('"../shared/parser.mjs"', JSON.stringify(new URL("../src/shared/parser.mjs", import.meta.url).href));
  f.write("plugin.ts", source);
  const r = f.run(["--experimental-strip-types", path.join(f.home, "plugin-test.mjs")]);
  const { said, off } = JSON.parse(r.stdout || JSON.stringify({ error: r.stderr }));
  assert.equal(said.length, 3, r.stderr + said);
  assert.match(said[0], /off in every/);
  assert.match(said[1], /turned off/);
  assert.match(said[2], /capit_on/);
  assert.ok(off);
});
