import http from "node:http";
import fs from "node:fs";
import { spawn } from "node:child_process";
import {
  DAEMON_PID_FILE,
  ensureCapitHome,
  getWidgetExePath,
  loadConfig,
} from "../shared/config.mjs";
import { formatDurationHuman, formatPercent, formatTokensCompact } from "../shared/format.mjs";
import { isOff } from "../shared/power.mjs";
import { BudgetManager } from "./budget.mjs";
import { scanAllHarnesses, scanSession } from "./trackers/index.mjs";
import { isAntigravityConversationRunning } from "./trackers/antigravity.mjs";
import { isOpenCodeSessionBusy } from "./trackers/opencode.mjs";
import { flushScanCache } from "./trackers/cache.mjs";

export function startDaemon() {
  ensureCapitHome();
  const cfg = loadConfig();
  const budgets = new BudgetManager(cfg);
  const live = new Map();
  function capability(harness, sid) {
    const key = budgets.key(harness, sid);
    const entry = live.get(key);
    if (entry && Date.now() - entry.last < 5000) return entry.mode;
    live.delete(key);
    if (harness === "opencode") return "Monitoring only";
    return harness === "antigravity" ? "Next invocation" : "Tool blocking";
  }

  // Only a hook inherited by the launched process can pair its first session.
  function attachRun(body, harness) {
    if (!body.launchId || !body.sessionId) return;
    const pending = budgets.getCap(harness, body.launchId);
    if (!pending?.launched || pending.bound || budgets.getCap(harness, body.sessionId)) return;
    const current = scanSession(cfg, harness, body.sessionId)?.current;
    budgets.caps.delete(budgets.key(harness, pending.sessionId));
    pending.sessionId = body.sessionId;
    pending.bound = true;
    pending.baselineTokens = current?.tokens || 0;
    pending.baselineReasoning = current?.buckets?.reasoning || 0;
    pending.baselineOutput = current?.buckets?.output || 0;
    budgets.caps.set(budgets.key(harness, pending.sessionId), pending);
    budgets._save();
  }

  /** @type {Set<http.ServerResponse>} */
  const sseClients = new Set();
  let lastScan = null;
  let lastSnapshotJson = "";
  let widgetVisible = false;
  let preferredHarness = null;
  let preferredMode = null;

  // An interrupted turn sends no stop event. Without this, its spent budget
  // would keep blocking whatever the user asks for next.
  function releaseSpentCap(body, harness) {
    if (!body.newPrompt || !body.sessionId) return;
    const cap = budgets.getCap(harness, body.sessionId);
    if (!cap || cap.launched || (cap.source === "manual" && !body.explicit)) return;
    const data = scanSession(cfg, harness, body.sessionId);
    if (budgets.computeCapMetrics(harness, data, cap).phase === "exceeded") {
      budgets.stopCap(harness, body.sessionId);
    }
  }

  function reapFinishedCaps() {
    const now = Date.now();
    // Claude and Codex expose no idle flag. Drop deadlines abandoned for a day.
    for (const cap of [...budgets.listCaps("claude"), ...budgets.listCaps("codex")]) {
      if (!cap.launched && cap.source !== "manual" && cap.maxTimeMs &&
          now - cap.startTimeMs - cap.maxTimeMs > 86_400_000) {
        budgets.stopCap(cap.harnessId, cap.sessionId);
      }
    }
    for (const cap of budgets.listCaps("antigravity")) {
      if (!cap.launched && cap.sessionId && now - cap.startTimeMs > 2500 &&
          isAntigravityConversationRunning(cap.sessionId) === false) {
        budgets.markStopped("antigravity", { sessionId: cap.sessionId });
      }
    }
    for (const cap of budgets.listCaps("opencode")) {
      if (!cap.launched && cap.sessionId && now - cap.startTimeMs > 3000 &&
          isOpenCodeSessionBusy(cap.sessionId) === false) {
        budgets.markStopped("opencode", { sessionId: cap.sessionId });
      }
    }
  }

  function buildSnapshot(forceScan = false) {
    reapFinishedCaps();
    if (forceScan || !lastScan) {
      lastScan = scanAllHarnesses(cfg, budgets.getActiveHints());
    }

    const harnessesOut = {};
    for (const h of lastScan.ordered) {
      const capMetrics = budgets.computeCapMetrics(h.id, h);
      const hasLiveSession = Boolean(h.active || capMetrics);

      // Build current view strictly:
      // If no active session & no cap -> current = null (widget renders empty bars with no fill/text)
      let currentOut = null;
      if (hasLiveSession) {
        const usedTokens = capMetrics ? capMetrics.usedTokens : h.current?.tokens || 0;
        const elapsedMs = capMetrics ? capMetrics.elapsedMs : h.current?.elapsedMs || 0;
        currentOut = {
          id: capMetrics?.sessionId || h.current?.id || "active",
          title: h.current?.title || capMetrics?.label || "",
          usedTokens,
          maxTokens: capMetrics?.maxTokens ?? null,
          usedReasoningTokens: capMetrics?.usedReasoningTokens ?? h.current?.buckets?.reasoning ?? 0,
          maxReasoningTokens: capMetrics?.maxReasoningTokens ?? null,
          usedOutputTokens: capMetrics?.usedOutputTokens ?? h.current?.buckets?.output ?? 0,
          maxOutputTokens: capMetrics?.maxOutputTokens ?? null,
          tokenRatio: capMetrics?.maxTokens ? Math.min(1, usedTokens / capMetrics.maxTokens) : 0,
          elapsedMs,
          maxTimeMs: capMetrics?.maxTimeMs ?? null,
          timeRatio: capMetrics?.maxTimeMs ? Math.min(1, elapsedMs / capMetrics.maxTimeMs) : 0,
          categorySummary: [
            capMetrics?.maxReasoningTokens && ("Reasoning " + (capMetrics.reasoningReported ? formatTokensCompact(capMetrics.usedReasoningTokens) : "n/a") +
              "/" + formatTokensCompact(capMetrics.maxReasoningTokens)),
            capMetrics?.maxOutputTokens && ("Output " + (capMetrics.outputReported ? formatTokensCompact(capMetrics.usedOutputTokens) : "n/a") +
              "/" + formatTokensCompact(capMetrics.maxOutputTokens)),
          ].filter(Boolean).join("   ·   "),
          categoryRatio: Math.max(capMetrics?.reasoningRatio || 0, capMetrics?.outputRatio || 0),
          phase: capMetrics?.phase || "live",
          hasCap: Boolean(capMetrics),
          capStartTimeMs: capMetrics?.startTimeMs || null,
          sessionTokensTotal: h.current?.tokens || 0,
          rawTokens: h.current?.rawTokens || 0,
          buckets: h.current?.buckets || {
            uncachedInput: 0,
            cacheWrite: 0,
            cacheRead: 0,
            output: 0,
            reasoning: 0,
          },
        };
      }

      harnessesOut[h.id] = {
        id: h.id,
        name: h.name,
        enforcement: capability(h.id, currentOut?.id),
        installed: h.installed,
        active: hasLiveSession,
        total: h.total,
        current: currentOut,
      };
    }

    return {
      ts: Date.now(),
      tokenMode: cfg.tokenMode,
      cacheReadWeight: cfg.cacheReadWeight,
      warnFraction: cfg.warnFraction,
      widgetVisible,
      preferredHarness,
      preferredMode,
      installedIds: lastScan.installedIds,
      activeIds: Object.values(harnessesOut)
        .filter((h) => h.active)
        .map((h) => h.id),
      harnesses: harnessesOut,
    };
  }

  function broadcastEvent(eventName, payload) {
    const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(data);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  async function ensureWidgetLaunched(showPayload = {}) {
    if (sseClients.size > 0) {
      widgetVisible = true;
      broadcastEvent("show", {
        harness: showPayload.harness || preferredHarness,
        mode: showPayload.mode || preferredMode,
        ts: Date.now(),
      });
      return { launched: false, signaled: true };
    }

    const exe = getWidgetExePath();
    const failed = (error) => ({ launched: false, signaled: false, error });
    widgetVisible = false;
    if (!fs.existsSync(exe)) return failed("Widget binary missing. Run npm run build-widget on Windows.");
    const args = ["--show"];
    if (showPayload.harness) args.push("--harness", showPayload.harness);
    if (showPayload.mode) args.push("--mode", showPayload.mode);
    try {
      const child = spawn(exe, args, {
        detached: true, stdio: "ignore", windowsHide: false,
        env: { ...process.env, CAPIT_PORT: String(cfg.port) },
      });
      // Missing permissions and launch errors are reported asynchronously.
      return await new Promise((resolve) => {
        child.once("error", (err) => resolve(failed("Widget launch failed: " + err.message)));
        child.once("spawn", () => {
          child.unref();
          resolve({ launched: true, signaled: false });
        });
      });
    } catch (err) {
      return failed("Widget launch failed: " + err.message);
    }
  }

  function readJsonBody(req) {
    return new Promise((resolve) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
        if (body.length > 1_000_000) req.destroy();
      });
      req.on("end", () => {
        let data = null;
        try {
          data = JSON.parse(body);
        } catch {}
        resolve(data && typeof data === "object" && !Array.isArray(data) ? data : {});
      });
      req.on("error", () => resolve({}));
      req.on("close", () => resolve({}));
    });
  }

  function sendJson(res, statusCode, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(body);
  }

  // Older MCP clients omit the ID. Never guess between concurrent caps.
  function resolveSession(body, harness, res) {
    if (body.sessionId) return body.sessionId;
    if (body.source !== "mcp") return null;
    const sessions = budgets.sessionCandidates(harness);
    if (sessions.length > 1) {
      sendJson(res, 409, { error: "Multiple sessions active. Specify session_id." });
      return undefined;
    }
    return sessions[0] ?? null;
  }

  // One bad request must never take enforcement down for every session.
  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error("[CapIt] Request failed:", err?.message);
      if (res.headersSent) res.end();
      else sendJson(res, 500, { ok: false, error: "Internal error" });
    });
  });

  async function handleRequest(req, res) {
    const host = req.headers.host;
    if ((host !== `${cfg.host}:${cfg.port}` && host !== `localhost:${cfg.port}`) ||
        (req.headers.origin && req.headers.origin !== `http://${host}`) ||
        // Browsers omit Origin on image and link requests but still send this.
        !["same-origin", "none", undefined].includes(req.headers["sec-fetch-site"])) {
      return sendJson(res, 403, { ok: false, error: "Local clients only" });
    }
    const base = `http://${cfg.host}:${cfg.port}`;
    if (!URL.canParse(req.url, base)) return sendJson(res, 400, { ok: false, error: "Invalid URL" });
    const url = new URL(req.url, base);

    if (req.method === "GET" && url.pathname === "/api/health") {
      return sendJson(res, 200, { ok: true, pid: process.pid, port: cfg.port, clients: sseClients.size });
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      return sendJson(res, 200, buildSnapshot(true));
    }

    if (req.method === "GET" && url.pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      res.write(": connected\n\n");
      sseClients.add(res);
      widgetVisible = true;
      const snap = buildSnapshot(true);
      res.write(`event: state\ndata: ${JSON.stringify(snap)}\n\n`);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/widget/show") {
      const body = await readJsonBody(req);
      if (body.harness) preferredHarness = body.harness;
      if (body.mode) preferredMode = body.mode;
      const result = await ensureWidgetLaunched({ harness: body.harness, mode: body.mode });
      const snap = buildSnapshot(true);
      broadcastEvent("state", snap);
      return sendJson(res, result.error ? 503 : 200, { ok: !result.error, ...result });
    }

    if (req.method === "POST" && url.pathname === "/api/widget/hide") {
      widgetVisible = false;
      broadcastEvent("hide", { ts: Date.now() });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/heartbeat") {
      const body = await readJsonBody(req);
      if (body.harness) {
        attachRun(body, body.harness);
        releaseSpentCap(body, body.harness);
        if (body.sessionId && body.working !== false && budgets.getCap(body.harness, null)?.source === "manual") {
          const data = scanSession(cfg, body.harness, body.sessionId);
          budgets.claimManualCap(body.harness, body.sessionId, data?.current?.tokens, data?.current?.buckets);
        }
        budgets.recordHeartbeat(body.harness, {
          sessionId: body.sessionId || null,
          filePath: body.filePath || null,
          working: body.working !== false,
        });
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/session/stop") {
      const body = await readJsonBody(req);
      const harnessId = body.harness || "antigravity";
      const sessionId = body.sessionId || null;

      if (harnessId === "antigravity" && sessionId) {
        // Check DB: if a background task is still running (not_fully_idle=1), keep cap alive!
        const stillRunning = isAntigravityConversationRunning(sessionId);
        if (stillRunning === true) {
          return sendJson(res, 200, { ok: true, cleared: false, reason: "background_task_running" });
        }
      }

      if (body.capId && (budgets.getCap(harnessId, sessionId)?.id !== body.capId ||
          (harnessId === "opencode" && isOpenCodeSessionBusy(sessionId) === true))) {
        return sendJson(res, 200, { ok: true, cleared: false });
      }
      if (budgets.getCap(harnessId, sessionId)?.launched) {
        return sendJson(res, 200, { ok: true, cleared: false });
      }
      budgets.markStopped(harnessId, { sessionId, clearCap: true });
      const snap = buildSnapshot(true);
      broadcastEvent("state", snap);
      return sendJson(res, 200, { ok: true, cleared: true });
    }

    if (req.method === "POST" && url.pathname === "/api/cap/start") {
      const body = await readJsonBody(req);
      const harnessId = body.harness || "antigravity";
      attachRun(body, harnessId);
      releaseSpentCap(body, harnessId);
      const requested = resolveSession(body, harnessId, res);
      if (requested === undefined) return;
      const hData = scanSession(cfg, harnessId, requested, budgets.getActiveHints()[harnessId]);
      const source = body.source || "manual";
      const sessionId = requested || (source !== "hook" ? hData?.current?.id : null) || null;
      if (source === "mcp" && !sessionId) {
        return sendJson(res, 409, { ok: false, error: "No active session found. Specify session_id to start a budget." });
      }
      const existingCap = budgets.getCap(harnessId, sessionId);
      if (source === "launcher" && (!sessionId || existingCap)) {
        return sendJson(res, 409, { error: "Choose a session without an active budget." });
      }
      if (source === "mcp" && existingCap) {
        const keys = ["maxTimeMs", "maxTokens", "maxReasoningTokens", "maxOutputTokens"];
        if (body.forceNew || existingCap.canceled || keys.some(k => existingCap[k] && body[k] > existingCap[k])) {
          return sendJson(res, 409, { error: "Only the user may extend or reset a budget. Use /capit to replace it." });
        }
      }
      // Only include the first seconds of a genuinely new session. An old
      // conversation can have both a recent busy flag and a short active span.
      const isFreshUnstartedTurn =
        !existingCap &&
        !budgets.getCap(harnessId, null) &&
        (body.source === "mcp") &&
        hData?.current &&
        Date.now() - (hData.current.createdMs ?? hData.current.startMs) < 25_000 &&
        hData.current.elapsedMs > 0 &&
        hData.current.elapsedMs < 25_000 &&
        (!body.maxTokens || hData.current.tokens < body.maxTokens);

      const baselineTokens = isFreshUnstartedTurn ? 0 : (hData?.current?.tokens ?? 0);
      const startTimeMsOverride = isFreshUnstartedTurn ? hData.current.startMs : null;

      const started = budgets.startCap(harnessId, {
        sessionId,
        maxTokens: body.maxTokens || null,
        maxTimeMs: body.maxTimeMs || null,
        maxReasoningTokens: body.maxReasoningTokens,
        maxOutputTokens: body.maxOutputTokens,
        currentBuckets: isFreshUnstartedTurn ? {} : hData?.current?.buckets,
        explicit: body.explicit === true && source === "hook",
        fromDefault: body.fromDefault === true,
        currentSessionTokens: baselineTokens,
        startTimeMsOverride,
        label: body.label || "",
        promptKey: body.promptKey || "",
        source,
        forceNew: source !== "mcp" && Boolean(body.forceNew),
      });

      if (!started || !started.cap) {
        return sendJson(res, 400, { ok: false, error: "Provide maxTokens and/or maxTimeMs" });
      }

      const { cap, reused } = started;
      if (source === "launcher") {
        cap.launched = true;
        cap.bound = !!body.bound;
        budgets._save();
        live.set(budgets.key(harnessId, sessionId), { mode: "Live interruption", last: Date.now() });
      }
      preferredHarness = harnessId;
      preferredMode = "current";
      // Headless operation is supported. A failed meter launch must never
      // undo the budget or falsely report the tracking daemon as offline.
      const widget = body.summonWidget !== false && !reused
        ? await ensureWidgetLaunched({ harness: harnessId, mode: "current" })
        : null;

      const snap = buildSnapshot(true);
      broadcastEvent("state", snap);

      const parts = [];
      if (cap.maxTokens) parts.push(`${formatTokensCompact(cap.maxTokens)} tokens`);
      if (cap.maxTimeMs) parts.push(`${formatDurationHuman(cap.maxTimeMs)}`);
      if (cap.maxReasoningTokens) parts.push(cap.maxReasoningTokens + " reasoning tokens (where reported)");
      if (cap.maxOutputTokens) parts.push(cap.maxOutputTokens + " output tokens");
      const control = capability(harnessId, sessionId);
      return sendJson(res, 200, {
        ok: true,
        cap,
        reused,
        widgetError: widget?.error ?? null,
        summary: parts.join(" / "),
        aiNotice:
          `[CapIt Active: ${parts.join(" | ")}] ` +
          "Only the user can extend or clear this budget. " +
          control + ". Stop at the first limit. In-flight requests may exceed it. " +
          (cfg.warnFraction === 1 ? "Advance warnings are disabled." :
            "Prepare a final summary when warned at " + formatPercent(cfg.warnFraction) + " usage.") +
          (widget?.error ? ` Tracking continues without the meter. ${widget.error}` : ""),
      });
    }

    if (req.method === "POST" && url.pathname === "/api/opencode/sessions") {
      const sessions = budgets.listCaps("opencode").filter(cap => !cap.launched || cap.bound).map(cap => cap.sessionId).filter(Boolean);
      return sendJson(res, 200, { sessions });
    }

    if (req.method === "POST" && url.pathname === "/api/cap/check") {
      const body = await readJsonBody(req);
      const harnessId = body.harness || "antigravity";
      attachRun(body, harnessId);
      const watched = body.watchId && budgets.listCaps(harnessId).find(c => c.launched && c.id === body.watchId);
      if (body.watchId && !watched) return sendJson(res, 200, { ok: true, hasCap: false });
      const sessionId = watched ? watched.sessionId : resolveSession(body, harnessId, res);
      if (sessionId === undefined) return;
      if (watched || (body.canInterrupt && (harnessId === "opencode" || body.source === "native"))) {
        live.set(budgets.key(harnessId, sessionId), { mode: "Live interruption", last: Date.now() });
      }
      if (sessionId || body.working !== undefined) {
        budgets.recordHeartbeat(harnessId, { sessionId, working: body.working !== false });
      }
      const hData = scanSession(cfg, harnessId, sessionId);
      const evaluation = budgets.evaluateForAi(harnessId, hData, {
        sessionId,
        consumeNotices: body.consumeNotices !== false,
        source: body.source || "hook",
      });
      return sendJson(res, 200, { ok: true, ...evaluation });
    }

    if (req.method === "POST" && url.pathname === "/api/cap/stop") {
      const body = await readJsonBody(req);
      if (body.source === "mcp" && (body.all || !body.harness)) {
        return sendJson(res, 403, { error: "Only the user may clear budgets." });
      }
      if (body.watchId && body.source === "launcher") {
        const owned = budgets.listCaps(body.harness).find(c => c.launched && c.id === body.watchId);
        if (owned) budgets.stopCap(body.harness, owned.sessionId);
      } else if (body.all) {
        budgets.clearAllCaps();
      } else if (body.harness) {
        if (!body.source && !("sessionId" in body)) {
          // CLI stop --harness explicitly clears every cap for this harness.
          for (const cap of budgets.listCaps(body.harness)) budgets.stopCap(body.harness, cap.sessionId);
        } else {
          const sessionId = resolveSession(body, body.harness, res);
          if (sessionId === undefined) return;
          const target = budgets.getCap(body.harness, sessionId);
          if (body.source === "mcp" && target && target.source !== "mcp") {
            return sendJson(res, 403, { error: "User-owned budget. Only the user can clear it with /capit stop." });
          }
          budgets.stopCap(body.harness, sessionId);
        }
      }
      const snap = buildSnapshot(true);
      broadcastEvent("state", snap);
      return sendJson(res, 200, { ok: true });
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  }

  // Live refresh loop: 1000ms cadence
  const pollTimer = setInterval(() => {
    try {
      if (isOff()) {
        clearInterval(pollTimer);
        budgets.clearAllCaps();
        broadcastEvent("off", {});
        setTimeout(cleanup, 100);
        return;
      }
      // Keep idle widgets able to distinguish an idle connection from a hung daemon.
      if (sseClients.size) broadcastEvent("heartbeat", {});
      else if (!lastScan?.ordered.some((h) => h.pending)) {
        // Nobody is watching and history is indexed, so skip the full scan.
        return reapFinishedCaps();
      }
      const snap = buildSnapshot(true);
      if (sseClients.size === 0) return;
      // Compare without timestamp to avoid pushing idle identical payloads
      const { ts, ...comparable } = snap;
      const json = JSON.stringify(comparable);
      if (json !== lastSnapshotJson || snap.activeIds.length > 0) {
        lastSnapshotJson = json;
        broadcastEvent("state", snap);
      }
    } catch {
      // Keep loop resilient
    }
  }, 1000);
  pollTimer.unref();

  server.listen(cfg.port, cfg.host, () => {
    try {
      fs.writeFileSync(DAEMON_PID_FILE, String(process.pid), "utf8");
    } catch {}
    console.log(`[CapIt] Daemon running on http://${cfg.host}:${cfg.port} (pid ${process.pid})`);
    // Warm the index shortly after bind so /api/health replies immediately
    setTimeout(() => {
      try {
        const snap = buildSnapshot(true);
        flushScanCache();
        if (sseClients.size > 0) broadcastEvent("state", snap);
      } catch {}
    }, 350);
  });

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.log(`[CapIt] Daemon already running on http://${cfg.host}:${cfg.port}`);
      process.exit(0);
    }
    console.error("[CapIt] Daemon error:", err);
    process.exit(1);
  });

  const cleanup = () => {
    flushScanCache();
    try {
      if (fs.existsSync(DAEMON_PID_FILE)) {
        const pidText = fs.readFileSync(DAEMON_PID_FILE, "utf8").trim();
        if (pidText === String(process.pid)) fs.unlinkSync(DAEMON_PID_FILE);
      }
    } catch {}
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
}
