import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { OFF_FILE, REPO_ROOT, getDaemonUrl, loadConfig } from "./config.mjs";

export async function daemonFetch(endpoint, { method = "GET", body = null, timeoutMs = 1500 } = {}) {
  const cfg = loadConfig();
  const url = `${getDaemonUrl(cfg)}${endpoint}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      redirect: "error",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify({ ...body, launchId: process.env.CAPIT_RUN_ID }) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    try {
      return { ok: res.ok, status: res.status, data: JSON.parse(text) };
    } catch {
      return { ok: res.ok, status: res.status, data: text };
    }
  } catch (err) {
    return { ok: false, status: 0, error: String(err), refused: err?.cause?.code === "ECONNREFUSED" };
  } finally {
    clearTimeout(timer);
  }
}

// Nothing starts the daemon after a reboot or crash, so coding tools do it on
// first use. Saved budgets resume. Set autoStart to false to manage it yourself.
export async function autoStartDaemon(waitMs) {
  return loadConfig().autoStart !== false && ensureDaemonRunning(waitMs);
}

export async function ensureDaemonRunning(waitMs = 3000) {
  if (fs.existsSync(OFF_FILE)) return false;
  const health = await daemonFetch("/api/health", { timeoutMs: 2500 });
  if (health.ok) return true;

  const entry = path.join(REPO_ROOT, "bin", "capit.mjs");
  try {
    const child = spawn(process.execPath, ["--max-old-space-size=64", entry, "daemon"], {
      // Never hold a lock on the project folder that happened to start it.
      cwd: REPO_ROOT,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
  } catch {
    return false;
  }

  const deadline = performance.now() + waitMs;
  while (performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    const check = await daemonFetch("/api/health", { timeoutMs: 1500 });
    if (check.ok) return true;
  }
  return false;
}

// A successful HTTP request alone does not mean the meter launched. Older
// daemons can return HTTP 200 with an error field when the binary is missing.
export async function showWidget(harness, mode = null) {
  const res = await daemonFetch("/api/widget/show", { method: "POST", body: { harness, mode } });
  if (!res.ok || !(res.data?.launched || res.data?.signaled)) {
    return { ok: false, message: res.data?.error || res.error || "Could not summon the CapIt widget." };
  }
  return { ok: true, message: res.data.launched ? "CapIt widget launched." : "CapIt meter signaled." };
}
