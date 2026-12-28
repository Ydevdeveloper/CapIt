// The off switch. A marker file outlives restarts, updates and a broken
// settings file, and every part of CapIt can check it without the daemon.
import fs from "node:fs";
import { OFF_FILE, ensureCapitHome } from "./config.mjs";
import { daemonFetch, ensureDaemonRunning } from "./daemon-client.mjs";

export const isOff = () => fs.existsSync(OFF_FILE);

export const OFF_MESSAGE = "CapIt is off in every coding tool and stays off after a restart. " +
  "No budgets, timers or meter will run. Use /capit on to turn it back on.";
export const STILL_OFF_MESSAGE = "CapIt is turned off, so nothing was changed or limited. Use /capit on to turn it back on.";

// A running daemon sees the marker within a second, clears its budgets and exits.
export function turnOff() {
  ensureCapitHome();
  fs.writeFileSync(OFF_FILE, "CapIt is off. Run /capit on, or delete this file, to turn it back on.\n");
}

export async function turnOn(waitMs) {
  const wasOff = isOff();
  fs.rmSync(OFF_FILE, { force: true });
  const running = await ensureDaemonRunning(waitMs);
  // A budget from before the switch must not come back and block new work.
  if (wasOff && running) await daemonFetch("/api/cap/stop", { method: "POST", body: { all: true } });
  return { wasOff, running, message: running ? "CapIt is on." :
    "CapIt is on, but its background service did not start. Restart your coding tool." };
}
