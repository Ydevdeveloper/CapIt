import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { daemonFetch, ensureDaemonRunning } from "./daemon-client.mjs";
import { budgetFields } from "./parser.mjs";
import { STILL_OFF_MESSAGE, isOff } from "./power.mjs";

// Only manage a child started here. Never discover or target an existing editor by name.
function interrupt(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode) return;
  if (process.platform === "win32") {
    const kill = path.join(process.env.SystemRoot, "System32", "taskkill.exe");
    const result = spawnSync(kill, ["/PID", String(child.pid), "/T", "/F"],
      { windowsHide: true, stdio: "ignore", timeout: 3000 });
    if (result.status !== 0) child.kill();
  } else {
    try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  }
}

export async function runLimited(harness, sessionId, limits, command) {
  if (!command.length || !Object.keys(budgetFields(limits)).length) {
    throw Error('Usage: capit run --harness codex --budget "30s" -- executable [args]');
  }
  if (isOff()) throw Error(STILL_OFF_MESSAGE);
  if (!await ensureDaemonRunning()) throw Error("Daemon unavailable. Nothing started.");
  const sid = sessionId || "run-" + randomUUID();
  const post = (name, data) => daemonFetch("/api/cap/" + name, {
    method: "POST", body: { harness, source: "launcher", ...data },
  });
  const start = await post("start", { ...budgetFields(limits), sessionId: sid,
    bound: !!sessionId, summonWidget: false });
  if (!start.ok || !start.data?.cap) throw Error(start.data?.error || "Could not set budget");
  const cap = start.data.cap;
  const watchId = cap.id;
  let child, timer, deadline, stopping = false, busy = false, warned = false, finished = false;
  function stop(reason) {
    if (finished || stopping) return;
    stopping = true;
    console.error("[CapIt] " + reason);
    interrupt(child);
  }
  function schedule(ms) {
    clearTimeout(deadline);
    if (ms) deadline = setTimeout(() => stop("Time budget reached"), Math.max(1, cap.startTimeMs + ms - Date.now()));
  }
  const cancel = () => stop("Canceled");
  async function poll() {
    if (busy || stopping || finished) return;
    busy = true;
    try {
      const res = await post("check", { watchId, consumeNotices: false });
      if (finished || stopping) return;
      const off = isOff();
      if (!off && (!res.ok || !res.data?.ok)) return stop("Lost budget monitoring");
      if (off || !res.data.hasCap) {
        clearInterval(timer);
        clearTimeout(deadline);
        console.error("[CapIt] Budget cleared");
        return;
      }
      const metrics = res.data.metrics;
      if (res.data.hardStop) return stop(res.data.message);
      if (!warned && res.data.notifyAi) {
        warned = true;
        console.error(res.data.message);
      }
      if (metrics.maxTimeMs !== cap.maxTimeMs) {
        cap.maxTimeMs = metrics.maxTimeMs;
        schedule(cap.maxTimeMs);
      }
      if (metrics.elapsedMs >= 10000 && ((metrics.maxReasoningTokens && !metrics.reasoningReported) ||
          (metrics.maxOutputTokens && !metrics.outputReported))) {
        return stop("Requested category not reported. Use a time or total budget instead.");
      }
      if (metrics.elapsedMs >= 10000 && !sessionId && metrics.sessionId === sid &&
          (metrics.maxTokens || metrics.maxOutputTokens || metrics.maxReasoningTokens)) {
        stop("No session hook detected. Supply --session for token tracking.");
      }
    } catch {
      stop("Cannot verify budget");
    } finally { busy = false; }
  }
  try {
    if (cap.maxTimeMs && Date.now() >= cap.startTimeMs + cap.maxTimeMs) return 124;
    child = spawn(command[0], command.slice(1), {
      env: { ...process.env, CAPIT_RUN_ID: sid }, stdio: "inherit",
      shell: false, detached: process.platform !== "win32", windowsHide: true,
    });
    const exit = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", code => resolve(code ?? 1));
    });
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    schedule(cap.maxTimeMs);
    timer = setInterval(poll, 250);
    const code = await exit;
    return stopping ? 124 : code;
  } finally {
    finished = true;
    clearInterval(timer);
    clearTimeout(deadline);
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    await post("stop", { watchId });
  }
}
