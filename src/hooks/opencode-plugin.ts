import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { define } from "@opencode-ai/plugin/v2/promise";

function readConfig(): any {
  try {
    const file = path.join(os.homedir(), ".capit", "config.json");
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")) ?? {};
  } catch {
    return {};
  }
}

// Match the daemon: the config file wins over CAPIT_PORT.
const port = [readConfig().port, Number(process.env.CAPIT_PORT)]
  .find((value) => Number.isInteger(value) && value > 0 && value <= 65535) ?? 47821;
const CAPIT_URL = `http://127.0.0.1:${port}`;
const LOG_FILE = path.join(os.homedir(), ".capit", "opencode-plugin.log");

import { parseUserInput, budgetFields } from "../shared/parser.mjs";

// The same marker as src/shared/power.mjs. It outlives restarts.
const OFF_FILE = path.join(os.homedir(), ".capit", "off");
const isOff = () => fs.existsSync(OFF_FILE);

// Diagnostics use fixed messages only. Never write session context or host errors.
function logLine(msg: string) {
  if (process.env.CAPIT_DEBUG !== "1") return;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    const line = `${new Date().toISOString()} [CapIt-OC] ${msg}\n`;
    fs.appendFileSync(LOG_FILE, line, "utf8");
  } catch {}
}

async function postCapit(endpoint: string, body: Record<string, unknown>) {
  if (isOff()) return null;
  try {
    const res = await fetch(`${CAPIT_URL}${endpoint}`, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, launchId: process.env.CAPIT_RUN_ID }),
      signal: AbortSignal.timeout(3000),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

function strictMode() {
  return readConfig().strictMode === true;
}

function parseCapFromText(text: string) {
  const parsed = parseUserInput(text, readConfig());
  return { ...parsed, command: parsed.hasCap ? "start" : parsed.command };
}

function extractPromptTextFromEvent(promptObj: any): string {
  if (!promptObj) return "";
  if (typeof promptObj === "string") return promptObj;
  if (typeof promptObj.text === "string") return promptObj.text;
  if (typeof promptObj.displayText === "string") return promptObj.displayText;
  if (Array.isArray(promptObj.parts)) {
    return promptObj.parts
      .map((p: any) => (typeof p?.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join(" ");
  }
  if (Array.isArray(promptObj)) {
    return promptObj
      .map((p: any) => (typeof p?.text === "string" ? p.text : typeof p === "string" ? p : ""))
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

const CAPIT_AGENT_RULE =
  "\n\n[CapIt] Ignore examples, quoted commands, software timeouts and service limits. If the user explicitly budgets your work on this task and no [CapIt Active] notice is already present for all requested limits, immediately call the `capit_start` MCP tool with `max_tokens` and/or `max_minutes` / `max_seconds`. If they run `/capit`, call `capit_show`. When a CapIt budget warning arrives, stop new work immediately and output a concise summary before the first limit. Never increase or clear a user budget.";

export default define({
  id: "capit",
  async setup(ctx: any) {
    logLine("Loaded CapIt OpenCode v2 plugin");

    // Track active capped OpenCode sessions so we can deliver warnings & 100% hard cancel
    const activeWatchers = new Map<string, ReturnType<typeof setInterval>>();

    const stopWatcher = (sessionID: string) => {
      const t = activeWatchers.get(sessionID);
      if (t) {
        clearInterval(t);
        activeWatchers.delete(sessionID);
      }
    };

    const injectSynthetic = async (sessionID: string, text: string) => {
      if (!sessionID || !text) return;
      try {
        if (typeof ctx?.session?.synthetic === "function") {
          await ctx.session.synthetic({ sessionID, text });
          return;
        }
      } catch {
        logLine("session.synthetic failed, trying fallback");
      }
      try {
        if (typeof ctx?.session?.prompt === "function") {
          await ctx.session.prompt({ sessionID, delivery: "steer", text });
        }
      } catch {}
    };

    const interruptSession = async (sessionID: string): Promise<boolean> => {
      if (!sessionID || typeof ctx?.session?.interrupt !== "function") return false;
      for (const arg of [{ sessionID }, sessionID]) {
        try {
          const result = await ctx.session.interrupt(arg);
          return result !== false && !result?.error && result?.ok !== false && result?.success !== false;
        } catch {
          logLine("session.interrupt failed");
        }
      }
      return false;
    };

    const offline = new Set<string>();
    const reportOutage = async (sessionID: string) => {
      if (!sessionID || isOff()) return;
      if (!offline.has(sessionID)) {
        offline.add(sessionID);
        await injectSynthetic(sessionID, "[CapIt offline] Cannot enforce limits. Restart the daemon.");
      }
      if (strictMode()) await interruptSession(sessionID);
    };

    const startWatcher = (sessionID: string) => {
      if (!sessionID || activeWatchers.has(sessionID)) return;
      let exceededSeenAt = 0;
      let capId = "";
      let polling = false;
      const tick = async () => {
        if (isOff()) return stopWatcher(sessionID);
        const check = await postCapit("/api/cap/check", {
          harness: "opencode",
          sessionId: sessionID,
          working: true,
          canInterrupt: typeof ctx?.session?.interrupt === "function",
          source: "pre_invocation",
        });

        if (activeWatchers.get(sessionID) !== timer) return;
        if (typeof check?.hasCap !== "boolean" || (check.hasCap && typeof check.hardStop !== "boolean")) {
          return reportOutage(sessionID);
        }
        offline.delete(sessionID);
        if (!check.hasCap || check.metrics?.sessionId !== sessionID) {
          stopWatcher(sessionID);
          return;
        }

        if (capId !== check.metrics.id || !check.hardStop) {
          capId = check.metrics.id;
          exceededSeenAt = 0;
        }
        if (check.notifyAi && check.message && !check.hardStop) {
          logLine("Injecting budget warning into live OpenCode session");
          await injectSynthetic(sessionID, check.message);
        } else if (check.hardStop) {
          if (check.notifyAi && check.message) {
            logLine("Injecting 100% cancel notice into OpenCode session");
            await injectSynthetic(sessionID, check.message);
          }
          if (!exceededSeenAt) {
            exceededSeenAt = Date.now();
          } else if (Date.now() - exceededSeenAt >= 2000) {
            if (activeWatchers.get(sessionID) !== timer) return;
            if (!(await interruptSession(sessionID))) return;
            if (activeWatchers.get(sessionID) !== timer) return;
            const stopped = await postCapit("/api/session/stop", {
              harness: "opencode", sessionId: sessionID, capId,
            });
            if (stopped?.cleared && activeWatchers.get(sessionID) === timer) stopWatcher(sessionID);
          }
        }
      };
      const timer = setInterval(() => {
        if (polling) return;
        polling = true;
        tick().catch(() => logLine("Watcher failed"))
          .finally(() => { polling = false; });
      }, 1000);

      activeWatchers.set(sessionID, timer);
    };

    // Universal CapIt enforcement loop (singleton per OpenCode process so multiple workspaces don't duplicate timers)
    const g = globalThis as any;
    if (g.__capitEnforcerTimer) {
      clearInterval(g.__capitEnforcerTimer);
    }
    g.__capitEnforcerTimer = setInterval(async () => {
      try {
        const active = await postCapit("/api/opencode/sessions", {});
        for (const sid of active?.sessions ?? []) startWatcher(sid);
      } catch {}
    }, 1500);
    g.__capitEnforcerTimer.unref?.();

    // Layer 1: Native AI fallback rule for any creative/indirect phrasing
    if (typeof ctx?.agent?.transform === "function") {
      await ctx.agent.transform((draft: any) => {
        const agents: any[] = typeof draft?.list === "function" ? draft.list() : [];
        for (const ag of agents) {
          if (!ag || ag.mode === "subagent") continue;
          if (typeof draft.update === "function") {
            draft.update(ag.id, (agent: any) => {
              const existing = typeof agent.system === "string" ? agent.system : "";
              if (!existing.includes("[CapIt]")) {
                agent.system = existing ? `${existing}${CAPIT_AGENT_RULE}` : CAPIT_AGENT_RULE.trim();
              }
            });
          }
        }
        logLine("Applied agent.transform CapIt rule");
      });
    }

    // Layer 2: Real-time OpenCode 2.5 event subscription ({ types: [...] } -> AsyncIterable!)
    if (typeof ctx?.event?.subscribe === "function") {
      const handlePromptEvent = async (ev: any) => {
        const props = ev?.properties || ev || {};
        const sessionID = props.sessionID || props.sessionId || null;
        const text = extractPromptTextFromEvent(props.prompt || props.text || props);
        if (!text) return;

        const parsed = parseCapFromText(text);
        if (parsed.command === "off") {
          fs.mkdirSync(path.dirname(OFF_FILE), { recursive: true });
          fs.writeFileSync(OFF_FILE, "CapIt is off. Run /capit on, or delete this file, to turn it back on.\n");
          return injectSynthetic(sessionID, "[CapIt] CapIt is off in every coding tool until /capit on. Tell the user.");
        }
        // The MCP tool can start the daemon. This plugin runs inside OpenCode and cannot.
        if (parsed.command === "on") {
          return injectSynthetic(sessionID, "[CapIt] The user turned CapIt back on. Call the `capit_on` tool now and report the result.");
        }
        if (isOff()) {
          if (/^\s*\/capit\b/i.test(text)) {
            await injectSynthetic(sessionID, "[CapIt] CapIt is turned off, so nothing was changed. Tell the user that /capit on turns it back on.");
          }
          return;
        }
        if (parsed.error) return injectSynthetic(sessionID, parsed.error);
        if (parsed.command === "show") {
          logLine("Summoning widget via /capit");
          const result = await postCapit("/api/widget/show", { harness: "opencode" });
          if (!result?.launched && !result?.signaled) {
            await injectSynthetic(sessionID, "CapIt could not show the widget. Check the daemon and widget build.");
          }
        } else if (parsed.command === "hide") {
          await postCapit("/api/widget/hide", {});
        } else if (parsed.command === "stop") {
          if (sessionID) stopWatcher(sessionID);
          await postCapit("/api/cap/stop", { harness: "opencode", sessionId: sessionID });
        } else if (parsed.command === "start") {
          logLine("Instant t=0 cap detected in OpenCode prompt");
          const started = await postCapit("/api/cap/start", {
            harness: "opencode",
            sessionId: sessionID,
            ...budgetFields(parsed), explicit: parsed.explicit, fromDefault: parsed.fromDefault,
            promptKey: parsed.promptKey,
            source: "hook",
            summonWidget: true,
          });
          if (!started?.ok) return reportOutage(sessionID);
          if (sessionID) {
            offline.delete(sessionID);
            if (!started.reused && started.aiNotice) {
              await injectSynthetic(sessionID, started.aiNotice);
            }
            if (!started.reused) stopWatcher(sessionID);
            startWatcher(sessionID);
          }
        } else {
          const heartbeat = await postCapit("/api/heartbeat", {
            harness: "opencode",
            sessionId: sessionID,
            working: true,
          });
          if (!heartbeat?.ok) return reportOutage(sessionID);
          offline.delete(sessionID);
        }
      };

      try {
        const stream = ctx.event.subscribe({
          types: ["session.next.prompted", "session.next.prompt.admitted", "session.idle"],
        });
        if (stream && typeof stream[Symbol.asyncIterator] === "function") {
          void (async () => {
            try {
              for await (const ev of stream) {
                const evType = ev?.type || "";
                if (evType === "session.next.prompted" || evType === "session.next.prompt.admitted") {
                  await handlePromptEvent(ev);
                } else if (evType === "session.idle") {
                  const sessionID = ev?.properties?.sessionID || ev?.sessionID || null;
                  if (sessionID) {
                    offline.delete(sessionID);
                    stopWatcher(sessionID);
                  }
                  await postCapit("/api/session/stop", { harness: "opencode", sessionId: sessionID });
                }
              }
            } catch {
              logLine("Event stream ended");
            }
          })();
          logLine("Subscribed to OpenCode event stream ({ types: [prompted, admitted, idle] })");
        }
      } catch {
        logLine("Failed subscribing to OpenCode events");
      }
    }
  },
});
