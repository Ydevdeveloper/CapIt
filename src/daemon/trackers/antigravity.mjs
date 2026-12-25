import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HOME_DIR, computeEffectiveTokens, computeRawTokens } from "../../shared/config.mjs";
import { getCachedFile, pruneCacheByPrefix, setCachedFile } from "./cache.mjs";
import { followFile } from "./follow.mjs";

const AG_ROOT = path.join(HOME_DIR, ".gemini", "antigravity");
const AG_BRAIN = path.join(AG_ROOT, "brain");
const AG_SUMMARY_DB = path.join(AG_ROOT, "conversation_summaries.db");

function emptyBuckets() {
  return { uncachedInput: 0, cacheWrite: 0, cacheRead: 0, output: 0, reasoning: 0 };
}

function addBuckets(target, src) {
  target.uncachedInput += src.uncachedInput;
  target.cacheWrite += src.cacheWrite;
  target.cacheRead += src.cacheRead;
  target.output += src.output;
  target.reasoning += src.reasoning;
}

const TS_RE = /"created_at"\s*:\s*"([^"]+)"/;

function newHistory() {
  return { firstTs: null, lastTs: null, prevTs: null, elapsedMs: 0, buckets: emptyBuckets() };
}

function parseTranscript(filePath, idleGapCapMs) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }

  const cached = getCachedFile(filePath, stat.mtimeMs, stat.size);
  if (cached) return cached;

  let history;
  try {
    history = followFile(filePath, stat, newHistory, (h, line) => {
      if (line[0] !== "{") return;

      const tsMatch = TS_RE.exec(line);
      if (tsMatch) {
        const ts = Date.parse(tsMatch[1]);
        if (Number.isFinite(ts)) {
          if (h.firstTs === null) h.firstTs = ts;
          if (h.prevTs !== null && ts > h.prevTs) {
            h.elapsedMs += Math.min(ts - h.prevTs, idleGapCapMs);
          }
          h.prevTs = ts;
          h.lastTs = ts;
        }
      }

      if (
        !line.includes('"input_tokens"') &&
        !line.includes('"output_tokens"') &&
        !line.includes('"cache_read_tokens"')
      ) {
        return;
      }

      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }

      const { buckets } = h;
      const inp = Number(obj.input_tokens) || 0;
      const cr = Number(obj.cache_read_tokens) || 0;
      const out = Number(obj.output_tokens) || 0;
      const cw = Number(obj.cache_write_tokens || obj.cache_creation_input_tokens) || 0;
      buckets.uncachedInput += Math.max(0, inp);
      buckets.cacheRead += Math.max(0, cr);
      buckets.cacheWrite += Math.max(0, cw);
      const reasoning = Math.max(0, Number(obj.reasoning_output_tokens) || 0);
      buckets.reasoningReported ||= Number.isFinite(obj.reasoning_output_tokens);
      buckets.outputReported ||= Number.isFinite(obj.output_tokens);
      buckets.reasoning += reasoning;
      buckets.output += Math.max(0, out >= reasoning ? out - reasoning : out);
    }).acc;
  } catch {
    return null;
  }
  const { firstTs, lastTs, elapsedMs } = history;
  // The cache keeps this object while later reads continue to add to the history.
  const buckets = { ...history.buckets };

  const convId = path.basename(path.resolve(filePath, "..", "..", ".."));
  const data = {
    id: convId,
    mtimeMs: stat.mtimeMs,
    firstTs: firstTs || stat.birthtimeMs || stat.mtimeMs,
    lastTs: lastTs || stat.mtimeMs,
    elapsedMs,
    buckets,
  };

  setCachedFile(filePath, stat.mtimeMs, stat.size, data);
  return data;
}

export function isAntigravityConversationRunning(convId) {
  if (!convId || !fs.existsSync(AG_SUMMARY_DB)) return null;
  let db;
  try {
    db = new DatabaseSync(AG_SUMMARY_DB, { readOnly: true });
    const row = db
      .prepare(
        `SELECT status, not_fully_idle, killed
         FROM conversation_summaries
         WHERE conversation_id = ?
         LIMIT 1`
      )
      .get(convId);
    if (!row) return null;
    if (row.killed === 1) return false;
    return row.status === "CASCADE_RUN_STATUS_RUNNING" || row.not_fully_idle === 1;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function queryRunningConversations() {
  const running = new Map();
  if (!fs.existsSync(AG_SUMMARY_DB)) return running;
  let db;
  try {
    db = new DatabaseSync(AG_SUMMARY_DB, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT conversation_id, title, status, last_modified_time, not_fully_idle, killed
         FROM conversation_summaries
         ORDER BY last_modified_time DESC
         LIMIT 25`
      )
      .all();
    for (const r of rows) {
      const isRunning =
        r.killed !== 1 && (r.status === "CASCADE_RUN_STATUS_RUNNING" || r.not_fully_idle === 1);
      running.set(r.conversation_id, {
        title: r.title || "",
        status: r.status || "",
        isRunning,
        notFullyIdle: r.not_fully_idle === 1,
        killed: r.killed === 1,
        lastModifiedMs: r.last_modified_time ? Date.parse(r.last_modified_time) : 0,
      });
    }
  } catch {
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return running;
}

export function scanAntigravity(cfg, activeHint = null) {
  const installed = fs.existsSync(AG_ROOT);
  const totalBuckets = emptyBuckets();
  let totalElapsedMs = 0;
  let sessionCount = 0;
  let latestActive = null;

  if (!installed) {
    return {
      id: "antigravity",
      name: "Antigravity",
      installed: false,
      active: false,
      total: { tokens: 0, rawTokens: 0, elapsedMs: 0, sessions: 0, buckets: totalBuckets },
      current: null,
    };
  }

  const now = Date.now();
  const dbInfo = queryRunningConversations();
  const seenFiles = new Set();

  if (fs.existsSync(AG_BRAIN)) {
    let entries = [];
    try {
      entries = fs.readdirSync(AG_BRAIN, { withFileTypes: true });
    } catch {}

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const tPath = path.join(AG_BRAIN, ent.name, ".system_generated", "logs", "transcript.jsonl");
      if (!fs.existsSync(tPath)) continue;
      seenFiles.add(tPath);
      const parsed = parseTranscript(tPath, cfg.sessionIdleGapCapMs);
      if (!parsed) continue;

      sessionCount++;
      addBuckets(totalBuckets, parsed.buckets);
      totalElapsedMs += parsed.elapsedMs;

      const meta = dbInfo.get(parsed.id);
      const isHintedWorking =
        Boolean(activeHint?.working) && activeHint.sessionId === parsed.id;
      const wasExplicitlyStopped =
        activeHint &&
        activeHint.working === false &&
        activeHint.stoppedAt > 0 &&
        parsed.mtimeMs <= activeHint.stoppedAt + 2000;

      // Ground truth for Antigravity: conversation_summaries.db status / not_fully_idle!
      // If DB explicitly says IDLE & not_fully_idle=0, do NOT treat it as active.
      let isRunning;
      if (meta) {
        isRunning = meta.isRunning || (isHintedWorking && activeHint.includeIdle);
      } else {
        isRunning =
          !wasExplicitlyStopped &&
          (isHintedWorking || now - parsed.mtimeMs <= Math.min(cfg.activeWindowMs, 30_000));
      }

      if (isRunning) {
        const liveExtraMs =
          meta?.isRunning || isHintedWorking
            ? Math.max(0, Math.min(now - parsed.lastTs, cfg.sessionIdleGapCapMs))
            : 0;
        const candidate = {
          id: parsed.id,
          title: meta?.title || parsed.id.slice(0, 8),
          startMs: parsed.firstTs,
          lastActivityMs: Math.max(parsed.lastTs, parsed.mtimeMs),
          elapsedMs: parsed.elapsedMs + liveExtraMs,
          liveExtraMs,
          tokens: computeEffectiveTokens(parsed.buckets, cfg),
          rawTokens: computeRawTokens(parsed.buckets),
          buckets: { ...parsed.buckets },
          priority: (isHintedWorking ? 4 : 0) + (meta?.isRunning ? 2 : 0),
        };
        if (
          !latestActive ||
          candidate.priority > latestActive.priority ||
          (candidate.priority === latestActive.priority &&
            candidate.lastActivityMs > latestActive.lastActivityMs)
        ) {
          latestActive = candidate;
        }
      }
    }
  }

  pruneCacheByPrefix(AG_BRAIN, seenFiles);
  if (latestActive) {
    totalElapsedMs += latestActive.liveExtraMs;
  }

  return {
    id: "antigravity",
    name: "Antigravity",
    installed: true,
    active: Boolean(latestActive),
    total: {
      tokens: computeEffectiveTokens(totalBuckets, cfg),
      rawTokens: computeRawTokens(totalBuckets),
      elapsedMs: totalElapsedMs,
      sessions: sessionCount,
      buckets: totalBuckets,
    },
    current: latestActive
      ? {
          id: latestActive.id,
          title: latestActive.title,
          startMs: latestActive.startMs,
          lastActivityMs: latestActive.lastActivityMs,
          elapsedMs: latestActive.elapsedMs,
          tokens: latestActive.tokens,
          rawTokens: latestActive.rawTokens,
          buckets: latestActive.buckets,
        }
      : null,
  };
}
