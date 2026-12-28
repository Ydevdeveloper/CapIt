#!/usr/bin/env node
/**
 * CapIt Zero-Dependency Stdio MCP Server (JSON-RPC 2.0)
 *
 * Exposes concise tools so any AI coding harness (Antigravity, Claude Code, Codex, OpenCode)
 * can automatically enforce user-requested token or time limits and summon the floating widget.
 */

import readline from "node:readline";
import { autoStartDaemon, daemonFetch, ensureDaemonRunning, showWidget } from "../shared/daemon-client.mjs";
import { OFF_MESSAGE, STILL_OFF_MESSAGE, isOff, turnOff, turnOn } from "../shared/power.mjs";
import { formatDurationHuman, formatTokensCompact } from "../shared/format.mjs";

const DEFAULT_HARNESS = process.env.CAPIT_HARNESS || "antigravity";

const TOOLS = [
  {
    name: "capit_start",
    description:
      "Start or tighten a CapIt token and/or time limit for the current task and show the live CapIt meter. Use only when the user explicitly budgets your work on this task. Ignore examples, quoted prompts, software timeouts and service limits. CapIt warns at the configured threshold and enforces the budget through the host's hooks.",
    inputSchema: {
      type: "object",
      properties: {
        max_reasoning_tokens: { type: "integer", minimum: 1, description: "Reported reasoning tokens only." },
        max_output_tokens: { type: "integer", minimum: 1, description: "Reported output tokens." },
        max_tokens: {
          type: "number",
          description: "Maximum effective tokens allowed for this task (e.g. 150000 for 150k).",
        },
        max_minutes: {
          type: "number",
          description: "Maximum time allowed in minutes (e.g. 15 for 15 minutes, 0.5 for 30s).",
        },
        max_seconds: {
          type: "number",
          description: "Optional maximum time allowed in seconds (overrides max_minutes if provided).",
        },
        session_id: { type: "string", description: "Harness session ID. Required for concurrent caps." },
        harness: {
          type: "string",
          enum: ["antigravity", "claude", "codex", "opencode"],
          description: "Harness identifier (defaults to configured harness).",
        },
        label: {
          type: "string",
          description: "Optional short task label.",
        },
      },
    },
  },
  {
    name: "capit_show",
    description:
      "Summon and display the CapIt always-on-top floating desktop widget. Call this when the user runs /capit or asks to open/show the CapIt meter.",
    inputSchema: {
      type: "object",
      properties: {
        harness: {
          type: "string",
          enum: ["antigravity", "claude", "codex", "opencode"],
          description: "Optional harness to focus in the widget.",
        },
        mode: {
          type: "string",
          enum: ["total", "current"],
          description: "Optional display mode to open.",
        },
      },
    },
  },
  {
    name: "capit_check",
    description:
      "Check whether the active CapIt budget has entered the configured warning zone or reached 100% cancellation. Returns silent 'ok' below the warning threshold.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Harness session ID. Required for concurrent caps." },
        harness: {
          type: "string",
          enum: ["antigravity", "claude", "codex", "opencode"],
        },
      },
    },
  },
  {
    name: "capit_stop",
    description: "Clear only a budget you started through MCP. User budgets require /capit stop.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Harness session ID. Required for concurrent caps." },
        harness: {
          type: "string",
          enum: ["antigravity", "claude", "codex", "opencode"],
        },
      },
    },
  },
  {
    name: "capit_off",
    description:
      "Turn CapIt off in every coding tool until it is turned back on. Clears all budgets, stops timers and closes the meter. Use only when the user asks to turn off or disable CapIt itself, never on your own initiative or to get around a budget.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "capit_on",
    description: "Turn CapIt back on after capit_off. Use only when the user asks for it.",
    inputSchema: { type: "object", properties: {} },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function toolResult(text, isError = false) {
  return {
    content: [{ type: "text", text }],
    isError,
  };
}

async function handleToolCall(name, args = {}) {
  if (name === "capit_off") {
    turnOff();
    return toolResult(OFF_MESSAGE);
  }
  if (name === "capit_on") {
    const { running, message } = await turnOn();
    return toolResult(message, !running);
  }
  if (isOff()) return toolResult(STILL_OFF_MESSAGE);

  const running = await ensureDaemonRunning();
  if (!running) {
    return toolResult("CapIt daemon could not be started locally.", true);
  }

  const harness = args.harness || DEFAULT_HARNESS;
  const sessionId = args.session_id || process.env.CAPIT_SESSION_ID ||
    (harness === "codex" ? process.env.CODEX_THREAD_ID : null);

  if (name === "capit_show") {
    const { ok, message } = await showWidget(harness, args.mode);
    return toolResult(message, !ok);
  }

  if (name === "capit_start") {
    const maxTokens = args.max_tokens ? Math.round(Number(args.max_tokens)) : null;
    let maxTimeMs = null;
    if (args.max_seconds && Number(args.max_seconds) > 0) {
      maxTimeMs = Math.round(Number(args.max_seconds) * 1000);
    } else if (args.max_minutes && Number(args.max_minutes) > 0) {
      maxTimeMs = Math.round(Number(args.max_minutes) * 60_000);
    }

    const maxReasoningTokens = args.max_reasoning_tokens;
    const maxOutputTokens = args.max_output_tokens;
    if (!maxTokens && !maxTimeMs && !maxReasoningTokens && !maxOutputTokens) {
      return toolResult("Provide a token, reasoning, output or time limit.", true);
    }

    const res = await daemonFetch("/api/cap/start", {
      method: "POST",
      body: {
        harness,
        sessionId,
        maxTokens,
        maxTimeMs, maxReasoningTokens, maxOutputTokens,
        label: args.label || "",
        source: "mcp",
        summonWidget: true,
      },
    });
    if (!res.ok) {
      return toolResult(`Failed to start CapIt cap: ${res.data?.error || res.error}`, true);
    }
    return toolResult(res.data.aiNotice || `CapIt active (${res.data.summary}).`);
  }

  if (name === "capit_check") {
    const res = await daemonFetch("/api/cap/check", {
      method: "POST",
      body: { harness, sessionId, source: "mcp" },
    });
    if (!res.ok) return toolResult(res.data?.error || "CapIt check failed", true);
    const d = res.data;
    if (d.hardStop || d.notifyAi) {
      return toolResult(d.message);
    }
    return toolResult("ok");
  }

  if (name === "capit_stop") {
    const res = await daemonFetch("/api/cap/stop", {
      method: "POST",
      body: { harness, sessionId, source: "mcp" },
    });
    if (!res.ok) return toolResult(res.data?.error || "CapIt stop failed", true);
    return toolResult("CapIt active cap cleared.");
  }

  return toolResult(`Unknown tool: ${name}`, true);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = req;

  // Notifications have no id
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }

  try {
    if (method === "initialize") {
      // Every supported tool launches this server when it opens.
      autoStartDaemon().catch(() => {});
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "capit", version: "1.2.0" },
        },
      });
    }

    if (method === "ping") {
      return send({ jsonrpc: "2.0", id, result: {} });
    }

    if (method === "tools/list") {
      return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    }

    if (method === "tools/call") {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      return send({ jsonrpc: "2.0", id, result });
    }

    if (id !== undefined) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (err) {
    if (id !== undefined) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: String(err) },
      });
    }
  }
});
