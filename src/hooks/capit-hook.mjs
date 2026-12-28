#!/usr/bin/env node
/**
 * CapIt Universal Lifecycle Hook
 *
 * Supports:
 *   --harness antigravity --event pre_invocation | pre_tool | stop
 *   --harness claude      --event user_prompt    | pre_tool | stop
 *   --harness codex       --event user_prompt    | pre_tool | stop
 *
 * Rules strictly enforced:
 *   1. Detecting "/capit" summons the floating widget window immediately.
 *   2. Detecting a natural-language token or time cap starts the cap, summons the widget,
 *      and informs the AI once about the configured warning and stop thresholds.
 *   3. Below the warning threshold: no recurring reminders.
 *   4. At the warning threshold: ask for a summary once, without approving the tool.
 *   5. At >=100%: blocks any further tool calls and cancels the task cleanly.
 */

import { autoStartDaemon, daemonFetch, ensureDaemonRunning, showWidget } from "../shared/daemon-client.mjs";
import { parseUserInput, budgetFields } from "../shared/parser.mjs";
import { loadConfig } from "../shared/config.mjs";
import { OFF_MESSAGE, STILL_OFF_MESSAGE, isOff, turnOff, turnOn } from "../shared/power.mjs";

// capit_off is left out, so a spent budget cannot be escaped by switching CapIt off.
function isManagementTool(name) {
  return /^(?:mcp__capit__|mcp__capit[.]|capit[.])?capit_(?:start|show|check|stop)$/.test(name);
}

// Hosts kill hooks after 4 or 5 seconds, which would allow the tool. Always
// answer first. performance.now() includes the time Node took to start.
function timeLeft(max) {
  return Math.max(200, Math.min(max, 3400 - performance.now()));
}

// Start a stopped daemon and ask again. A slow one is left alone.
async function daemonRequest(endpoint, options) {
  const res = await daemonFetch(endpoint, options);
  if (!res.refused || !await autoStartDaemon(timeLeft(2500))) return res;
  return daemonFetch(endpoint, { ...options, timeoutMs: timeLeft(3000) });
}

function reportOutage(harness, event,
  reason = "[CapIt offline] Budget enforcement unavailable. Restart the CapIt daemon.") {
  if (event === "stop") return;
  const strict = loadConfig().strictMode === true;
  const message = reason +
    (strict ? " Strict mode is blocking work." : " Limits are not being enforced.");
  let output;
  if (harness === "antigravity") {
    if (event === "pre_tool") {
      output = { decision: strict ? "deny" : "allow", reason: message };
    } else {
      output = {
        injectSteps: [strict ? { errorMessage: { userMessage: message } }
          : { systemMessage: { systemMessage: message } }],
        terminationBehavior: strict ? "terminate" : "",
      };
    }
  } else if (event === "pre_tool" && strict) {
    output = { hookSpecificOutput: { hookEventName: "PreToolUse",
      permissionDecision: "deny", permissionDecisionReason: message }, decision: "block", reason: message };
  } else {
    output = { hookSpecificOutput: {
      hookEventName: event === "pre_tool" ? "PreToolUse" : "UserPromptSubmit",
      additionalContext: message,
    } };
  }
  process.stdout.write(JSON.stringify(output) + "\n");
}

function validCheck(check) {
  return check.ok && check.data?.ok === true && typeof check.data.hasCap === "boolean" &&
    (!check.data.hasCap || typeof check.data.hardStop === "boolean");
}

function parseArgs(argv) {
  const out = { harness: "antigravity", event: "" };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--harness" && argv[i + 1]) out.harness = argv[++i];
    else if (argv[i] === "--event" && argv[i + 1]) out.event = argv[++i];
  }
  return out;
}

// Resolves to null when the payload is missing or cut short. Without a session
// ID, a check would find no budget and wrongly allow the tool.
async function readStdinJson() {
  return new Promise((resolve) => {
    let data = "";
    const timer = setTimeout(() => {
      process.stdin.destroy();
      resolve(null);
    }, 2000);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => {
      clearTimeout(timer);
      if (!data.trim()) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        resolve(null);
      }
    });
    process.stdin.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

function extractPromptText(payload) {
  return (
    payload.lastUserInput ||
    payload.prompt ||
    payload.user_prompt ||
    payload.userPrompt ||
    payload.input ||
    ""
  );
}

function extractSessionId(payload) {
  return (
    payload.conversationId ||
    payload.session_id ||
    payload.sessionId ||
    payload.thread_id ||
    null
  );
}

async function handleAntigravity(event, payload) {
  const sessionId = extractSessionId(payload);

  if (event === "stop") {
    await daemonFetch("/api/session/stop", {
      method: "POST",
      body: { harness: "antigravity", sessionId },
      timeoutMs: 800,
    });
    process.stdout.write("{}\n");
    return;
  }

  if (event === "pre_invocation") {
    const invocationNum = Number(payload.invocationNum ?? 0);
    const userText = extractPromptText(payload);

    // At the start of a user turn, parse /capit or any natural-language cap
    if (invocationNum === 0 && userText) {
      const parsed = parseUserInput(userText, loadConfig());

      if (parsed.error) {
        process.stdout.write(JSON.stringify({ injectSteps: [{ errorMessage: { userMessage: parsed.error } }],
          terminationBehavior: "terminate" }) + "\n");
        return;
      }
      if (parsed.command === "show") {
        await ensureDaemonRunning();
        const { message } = await showWidget("antigravity");
        // Summoned cleanly without wasting model tokens if prompt was strictly "/capit"
        if (/^\s*\/capit(?:\s+show)?\s*$/i.test(userText)) {
          process.stdout.write(
            JSON.stringify({
              injectSteps: [
                {
                  systemMessage: {
                    systemMessage: "",
                    metadata: { user_markdown: message },
                  },
                },
              ],
              terminationBehavior: "terminate",
            }) + "\n"
          );
          return;
        }
      } else if (parsed.command === "hide") {
        await daemonFetch("/api/widget/hide", { method: "POST", body: {} });
        if (/^\s*\/capit\s+(?:hide|close)\s*$/i.test(userText)) {
          process.stdout.write(
            JSON.stringify({
              injectSteps: [
                {
                  systemMessage: {
                    systemMessage: "",
                    metadata: { user_markdown: "CapIt meter hidden (tracking stays active in background)." },
                  },
                },
              ],
              terminationBehavior: "terminate",
            }) + "\n"
          );
          return;
        }
      } else if (parsed.command === "stop") {
        await daemonRequest("/api/cap/stop", { method: "POST", body: { harness: "antigravity", sessionId } });
        if (/^\s*\/capit\s+(?:stop|clear|reset|cancel)\s*$/i.test(userText)) {
          process.stdout.write(
            JSON.stringify({
              injectSteps: [
                {
                  systemMessage: {
                    systemMessage: "",
                    metadata: { user_markdown: "CapIt active task cap cleared." },
                  },
                },
              ],
              terminationBehavior: "terminate",
            }) + "\n"
          );
          return;
        }
      } else if (parsed.hasCap) {
        await ensureDaemonRunning();
        const res = await daemonFetch("/api/cap/start", {
          method: "POST",
          body: {
            harness: "antigravity",
            sessionId,
            ...budgetFields(parsed), explicit: parsed.explicit, fromDefault: parsed.fromDefault,
            promptKey: parsed.promptKey,
            source: "hook",
            summonWidget: true,
          },
        });
        if (!res.ok || !res.data?.ok) return reportOutage("antigravity", event);
        // Only inject notice on FIRST start of this prompt (never re-inject on background task wakeups!)
        if (res.ok && !res.data?.reused && res.data?.aiNotice) {
          process.stdout.write(
            JSON.stringify({
              injectSteps: [
                {
                  systemMessage: {
                    systemMessage: res.data.aiNotice,
                  },
                },
              ],
              terminationBehavior: "",
            }) + "\n"
          );
          return;
        }
      }
    }

    // Check active cap on every invocation.
    const check = await daemonRequest("/api/cap/check", {
      method: "POST",
      body: { harness: "antigravity", sessionId, working: true, source: "pre_invocation" },
      timeoutMs: timeLeft(3000),
    });

    if (!validCheck(check)) return reportOutage("antigravity", event);
    if (check.data.hasCap) {
      if (check.data.terminateTurn) {
        process.stdout.write(
          JSON.stringify({
            injectSteps: [
              {
                errorMessage: {
                  userMessage: "CapIt reached 100% of the set limit and canceled the task.",
                },
              },
            ],
            terminationBehavior: "terminate",
          }) + "\n"
        );
        return;
      }

      if (check.data.notifyAi && check.data.message) {
        process.stdout.write(
          JSON.stringify({
            injectSteps: [
              {
                systemMessage: {
                  systemMessage: check.data.message,
                },
              },
            ],
            terminationBehavior: "",
          }) + "\n"
        );
        return;
      }
    }

    process.stdout.write("{}\n");
    return;
  }

  if (event === "pre_tool") {
    const toolName = payload.toolCall?.name || "";
    // Always allow CapIt's own tools so it can stop/show cleanly
    if (isManagementTool(toolName)) {
      process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
      return;
    }

    const check = await daemonRequest("/api/cap/check", {
      method: "POST",
      body: { harness: "antigravity", sessionId, working: true, source: "pre_tool" },
      timeoutMs: timeLeft(3000),
    });

    if (!validCheck(check)) return reportOutage("antigravity", event);
    if (check.data.hardStop) {
      process.stdout.write(
        JSON.stringify({
          decision: "deny",
          reason: check.data.message,
        }) + "\n"
      );
      return;
    }

    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  process.stdout.write("{}\n");
}

async function handleClaudeOrCodex(harness, event, payload) {
  const sessionId = extractSessionId(payload);

  if (event === "stop") {
    await daemonFetch("/api/session/stop", {
      method: "POST",
      body: { harness, sessionId },
      timeoutMs: 800,
    });
    return;
  }

  if (event === "user_prompt") {
    const userText = extractPromptText(payload);
    const parsed = parseUserInput(userText, loadConfig());
    // Hosts can also deliver background task results through this event.
    const newPrompt = !/^\s*<task-notification\b/i.test(userText);

    if (parsed.error) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: {
        hookEventName: "UserPromptSubmit", additionalContext: parsed.error,
      } }) + "\n");
      return;
    }
    if (parsed.command === "show") {
      await ensureDaemonRunning();
      const { message } = await showWidget(harness);
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "UserPromptSubmit",
            additionalContext: message,
          },
        }) + "\n"
      );
      return;
    }

    if (parsed.command === "hide") {
      await daemonFetch("/api/widget/hide", { method: "POST", body: {} });
      return;
    }

    if (parsed.command === "stop") {
      await daemonRequest("/api/cap/stop", { method: "POST", body: { harness, sessionId } });
      return;
    }

    if (parsed.hasCap) {
      await ensureDaemonRunning();
      const res = await daemonFetch("/api/cap/start", {
        method: "POST",
        body: {
          harness,
          sessionId,
          ...budgetFields(parsed), explicit: parsed.explicit, fromDefault: parsed.fromDefault,
          promptKey: parsed.promptKey,
          source: "hook",
          newPrompt,
          summonWidget: true,
        },
      });
      if (!res.ok || !res.data?.ok) return reportOutage(harness, event);
      if (res.ok && !res.data?.reused && res.data?.aiNotice) {
        process.stdout.write(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "UserPromptSubmit",
              additionalContext: res.data.aiNotice,
            },
          }) + "\n"
        );
        return;
      }
    }

    // Just record heartbeat quietly
    await daemonRequest("/api/heartbeat", {
      method: "POST",
      body: { harness, sessionId, working: true, newPrompt },
      timeoutMs: timeLeft(2500),
    });
    return;
  }

  if (event === "pre_tool") {
    const toolName = String(payload.tool_name || payload.toolName || "");
    if (isManagementTool(toolName)) return;

    const check = await daemonRequest("/api/cap/check", {
      method: "POST",
      body: { harness, sessionId, working: true, source: "pre_tool" },
      timeoutMs: timeLeft(3000),
    });

    if (!validCheck(check)) return reportOutage(harness, event);
    if (!check.data.hasCap) return;

    if (check.data.hardStop) {
      // Hard block tool execution in Claude Code & Codex
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: check.data.message,
          },
          decision: "block",
          reason: check.data.message,
        }) + "\n"
      );
      return;
    }

    if (check.data.notifyAi && check.data.message) {
      // A reminder must never grant permission to run the pending tool.
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            additionalContext: check.data.message,
          },
        }) + "\n"
      );
      return;
    }
  }
}

// Answers a prompt with a CapIt message. A prompt that is only a command ends there.
function notice(harness, message, commandOnly) {
  const output = harness === "antigravity" ? {
    injectSteps: [{ systemMessage: commandOnly
      ? { systemMessage: "", metadata: { user_markdown: message } } : { systemMessage: message } }],
    terminationBehavior: commandOnly ? "terminate" : "",
  } : { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "[CapIt] " + message } };
  process.stdout.write(JSON.stringify(output) + "\n");
}

// Returns true when the off switch has fully answered this event.
async function handlePower(harness, event, payload) {
  const isPrompt = event === "user_prompt" ||
    (event === "pre_invocation" && Number(payload?.invocationNum ?? 0) === 0);
  const text = isPrompt ? extractPromptText(payload ?? {}) : "";
  const { command } = text ? parseUserInput(text) : {};
  const commandOnly = /^\s*\/capit\b/i.test(text);
  const switchOnly = /^\s*\/capit\s+\S+\s*$/i.test(text);
  if (command === "off") {
    turnOff();
    notice(harness, OFF_MESSAGE, switchOnly);
    return true;
  }
  if (command === "on") {
    notice(harness, (await turnOn(timeLeft(2500))).message, switchOnly);
    return true;
  }
  if (!isOff()) return false;
  if (commandOnly) notice(harness, STILL_OFF_MESSAGE, true);
  else if (harness === "antigravity") {
    process.stdout.write(event === "pre_tool" ? '{"decision":"allow"}\n' : "{}\n");
  }
  return true;
}

async function main() {
  const { harness, event } = parseArgs(process.argv.slice(2));
  const payload = await readStdinJson();
  try {
    if (await handlePower(harness, event, payload)) return;
  } catch {
    // A failed switch must not skip the budget check below.
  }
  if (!payload || typeof payload !== "object") {
    return reportOutage(harness, event, "[CapIt] The hook received no readable input, so this budget check failed.");
  }

  try {
    if (harness === "antigravity") {
      await handleAntigravity(event, payload);
    } else {
      await handleClaudeOrCodex(harness, event, payload);
    }
  } catch {
    reportOutage(harness, event);
  }
}

main();
