#!/usr/bin/env node
import { startDaemon } from "../src/daemon/server.mjs";
import { daemonFetch, ensureDaemonRunning, showWidget } from "../src/shared/daemon-client.mjs";
import { formatDurationCompact, formatDurationHuman, formatTokensCompact, formatTokensFull } from "../src/shared/format.mjs";
import { budgetFields, extractCaps, parseUserInput, PRESETS } from "../src/shared/parser.mjs";
import { loadConfig } from "../src/shared/config.mjs";
import { OFF_MESSAGE, STILL_OFF_MESSAGE, isOff, turnOff, turnOn } from "../src/shared/power.mjs";
import { runLimited } from "../src/shared/run.mjs";
import { installAllHarnesses, uninstallAllHarnesses } from "../src/install/installer.mjs";

const args = process.argv.slice(2);
const cmd = (args[0] || "start").toLowerCase();

function getFlag(name) {
  const idx = args.indexOf(name);
  if (idx !== -1 && args[idx + 1]) return args[idx + 1];
  return null;
}

async function main() {
  if (cmd === "off" || cmd === "disable") {
    turnOff();
    console.log(OFF_MESSAGE);
    return;
  }

  // Also the Start menu shortcut, so opening CapIt by hand always works.
  if (cmd === "on" || cmd === "enable") {
    const { running, message } = await turnOn();
    const widget = running ? await showWidget(null) : null;
    console.log(message);
    if (widget && !widget.ok) console.error("The meter did not open:", widget.message);
    if (!running) process.exitCode = 1;
    return;
  }

  if (isOff() && ["daemon", "start", "show", "widget", "hide", "run", "cap", "stop", "clear", "status"].includes(cmd)) {
    throw Error(STILL_OFF_MESSAGE);
  }

  if (cmd === "daemon") {
    startDaemon();
    return;
  }

  if (cmd === "install") {
    const res = installAllHarnesses();
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "uninstall") {
    const res = uninstallAllHarnesses();
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "start" || cmd === "show" || cmd === "widget") {
    const ok = await ensureDaemonRunning();
    if (!ok) {
      console.error("Failed to start CapIt daemon.");
      process.exit(1);
    }
    const result = await showWidget(getFlag("--harness"), getFlag("--mode"));
    if (result.ok) console.log(result.message);
    else {
      console.error("Could not summon widget:", result.message);
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "hide") {
    await daemonFetch("/api/widget/hide", { method: "POST", body: {} });
    console.log("CapIt meter hidden (background tracking stays active).");
    return;
  }

  if (cmd === "presets") {
    console.log(JSON.stringify({ ...PRESETS, ...loadConfig().presets }, null, 2));
    return;
  }

  if (cmd === "run" || cmd === "cap") {
    const boundary = args.indexOf("--");
    const command = boundary < 0 ? [] : args.splice(boundary).slice(1);
    const preset = getFlag("--preset");
    const input = preset || getFlag("--budget") || args[1] || "";
    const spec = parseUserInput("/capit " + input, loadConfig());
    const harness = getFlag("--harness") || "antigravity";
    if (!["antigravity", "claude", "codex", "opencode"].includes(harness)) throw Error("Unknown harness");
    if (cmd === "run") {
      process.exitCode = await runLimited(harness, getFlag("--session"), spec, command);
      return;
    }
    if (spec.command === "stop") {
      await ensureDaemonRunning();
      const result = await daemonFetch("/api/cap/stop", { method: "POST",
        body: getFlag("--session") ? { harness, sessionId: getFlag("--session") } : { harness } });
      if (!result.ok) throw Error("Use capit stop --harness " + harness + " to clear existing budgets.");
      return;
    }
    const parsed = spec.hasCap ? spec : extractCaps(args.slice(1).join(" "));
    if (!parsed.hasCap) {
      console.error('Could not parse a limit. Example: capit cap "use 150k tokens and 15 minutes max"');
      process.exit(1);
    }
    await ensureDaemonRunning();
    const res = await daemonFetch("/api/cap/start", {
      method: "POST",
      body: {
        harness,
        source: "manual",
        sessionId: getFlag("--session"),
        ...budgetFields(parsed),
        summonWidget: true,
      },
    });
    if (!res.ok || !res.data?.cap) {
      console.error("CapIt did not start the budget:", res.data?.error || res.error || "invalid daemon response");
      process.exitCode = 1;
      return;
    }
    console.log(res.data.aiNotice);
    if (!res.data.cap.sessionId) console.log("Waiting for the first session. The timer is running.");
    return;
  }

  if (cmd === "stop" || cmd === "clear") {
    const harness = getFlag("--harness");
    await ensureDaemonRunning();
    await daemonFetch("/api/cap/stop", {
      method: "POST",
      body: harness ? { harness } : { all: true },
    });
    console.log("CapIt cap cleared.");
    return;
  }

  if (cmd === "status") {
    await ensureDaemonRunning();
    const res = await daemonFetch("/api/state");
    if (!res.ok) {
      console.error("Daemon unreachable.");
      process.exit(1);
    }
    const s = res.data;
    console.log(`CapIt Status (mode: ${s.tokenMode}, cache read weight: ${Math.round(s.cacheReadWeight * 100)}%)`);
    for (const h of Object.values(s.harnesses)) {
      if (!h.installed) continue;
      const cur = h.current
        ? `ACTIVE | tok ${formatTokensCompact(h.current.usedTokens)}${h.current.maxTokens ? "/" + formatTokensCompact(h.current.maxTokens) : ""} | time ${formatDurationCompact(h.current.elapsedMs)}${h.current.maxTimeMs ? "/" + formatDurationCompact(h.current.maxTimeMs) : ""}`
        : "idle";
      console.log(
        `  ${h.name.padEnd(12)} | total: ${formatTokensFull(h.total.tokens).padStart(11)} tok (${formatDurationHuman(h.total.elapsedMs).padStart(10)}) | ${cur} | ${h.enforcement} | ${h.current?.categorySummary || ""}`
      );
    }
    return;
  }

  console.log(`CapIt CLI
Usage:
  capit start|show [--harness antigravity|claude|codex|opencode] [--mode total|current]
  capit hide
  capit status
  capit presets
  capit run --harness <id> --budget "30s 5k tokens" -- executable [args]
  capit cap "use 150k tokens and 15 minutes max" [--harness <id>]
  capit stop [--harness <id>]
  capit off | on    Turn CapIt off everywhere until you turn it back on
  capit install | uninstall
  capit daemon`);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
