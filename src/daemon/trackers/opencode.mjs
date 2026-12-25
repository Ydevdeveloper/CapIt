import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HOME_DIR, computeEffectiveTokens, computeRawTokens } from "../../shared/config.mjs";

const OPENCODE_DIR = path.join(HOME_DIR, ".local", "share", "opencode");
const OPENCODE_DB = path.join(OPENCODE_DIR, "opencode.db");

// Cache computed session_message active durations: sessionId -> { timeUpdated, dur }
const msgDurCache = new Map();

function emptyBuckets() {
  return { uncachedInput: 0, cacheWrite: 0, cacheRead: 0, output: 0, reasoning: 0 };
}

function tableExists(db, tableName) {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
      .get(tableName);
    return Boolean(row);
  } catch {
    return false;
  }
}

/**
 * Ground-truth OpenCode busy/idle check using session_v2.time_busy vs time_idle.
 * Returns true if busy, false if confirmed idle, null if unknown.
 */
export function isOpenCodeSessionBusy(sessionId = null) {
  if (!fs.existsSync(OPENCODE_DB)) return null;
  let db;
  try {
    db = new DatabaseSync(OPENCODE_DB, { readOnly: true });
    if (!tableExists(db, "session_v2")) return null;
    if (sessionId) {
      const r = db
        .prepare("SELECT time_busy, time_idle FROM session_v2 WHERE id = ? LIMIT 1")
        .get(sessionId);
      if (!r) return null;
      const busy = Number(r.time_busy) || 0;
      const idle = Number(r.time_idle) || 0;
      return busy > 0 && busy > idle;
    }
    const r = db
      .prepare(
        "SELECT id, time_busy, time_idle FROM session_v2 ORDER BY COALESCE(time_busy, time_updated) DESC LIMIT 1"
      )
      .get();
    if (!r) return false;
    const busy = Number(r.time_busy) || 0;
    const idle = Number(r.time_idle) || 0;
    return busy > 0 && busy > idle;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function scanOpenCode(cfg, activeHint = null) {
  const installed =
    fs.existsSync(OPENCODE_DB) || fs.existsSync(path.join(HOME_DIR, ".config", "opencode"));
  const totalBuckets = emptyBuckets();

  if (!installed || !fs.existsSync(OPENCODE_DB)) {
    return {
      id: "opencode",
      name: "OpenCode",
      installed,
      active: false,
      total: { tokens: 0, rawTokens: 0, elapsedMs: 0, sessions: 0, buckets: totalBuckets },
      current: null,
    };
  }

  const now = Date.now();
  let totalElapsedMs = 0;
  let sessionCount = 0;
  let current = null;

  let db;
  try {
    db = new DatabaseSync(OPENCODE_DB, { readOnly: true });
    const hasV2 = tableExists(db, "session_v2");
    const hasV1 = tableExists(db, "session");
    const seenIds = new Set();

    // 1. Scan OpenCode v2 sessions FIRST (current OpenCode 1.18+ / 2.5+ schema with time_busy & time_idle!)
    if (hasV2) {
      const v2Rows = db
        .prepare(
          `SELECT id, title, tokens_input, tokens_output, tokens_reasoning,
                  tokens_cache_read, tokens_cache_write,
                  time_created, time_updated, time_busy, time_idle
           FROM session_v2
           ORDER BY COALESCE(time_busy, time_updated) DESC`
        )
        .all();

      for (const r of v2Rows) {
        seenIds.add(r.id);
        sessionCount++;
        const b = {
          uncachedInput: Math.max(0, Number(r.tokens_input) || 0),
          cacheWrite: Math.max(0, Number(r.tokens_cache_write) || 0),
          cacheRead: Math.max(0, Number(r.tokens_cache_read) || 0),
          output: Math.max(0, Number(r.tokens_output) || 0),
          reasoning: Math.max(0, Number(r.tokens_reasoning) || 0),
          reasoningReported: Number.isFinite(r.tokens_reasoning), outputReported: Number.isFinite(r.tokens_output),
        };
        totalBuckets.uncachedInput += b.uncachedInput;
        totalBuckets.cacheWrite += b.cacheWrite;
        totalBuckets.cacheRead += b.cacheRead;
        totalBuckets.output += b.output;
        totalBuckets.reasoning += b.reasoning;

        const tCreate = Number(r.time_created) || 0;
        const tUpdate = Number(r.time_updated) || tCreate;
        const tBusy = Number(r.time_busy) || 0;
        const tIdle = Number(r.time_idle) || 0;
        // Cached per-(sessionId, timeUpdated) active span sum — <0.1ms warm!
        let dur = 0;
        const cachedDur = msgDurCache.get(r.id);
        if (cachedDur && cachedDur.timeUpdated === tUpdate) {
          dur = cachedDur.dur;
        } else {
          try {
            const msgTimes = db
              .prepare("SELECT time_created, time_updated FROM session_message WHERE session_id = ? ORDER BY time_created ASC")
              .all(r.id);
            let prev = null;
            for (const mt of msgTimes) {
              const c = Number(mt.time_created) || 0;
              const u = Number(mt.time_updated) || c;
              if (prev !== null && c > prev) {
                dur += Math.min(c - prev, cfg.sessionIdleGapCapMs);
              }
              if (u > c) {
                dur += Math.min(u - c, cfg.sessionIdleGapCapMs);
              }
              prev = Math.max(c, u);
            }
          } catch {
            dur = tUpdate > tCreate ? Math.min(tUpdate - tCreate, 8 * 3_600_000) : 0;
          }
          msgDurCache.set(r.id, { timeUpdated: tUpdate, dur });
        }
        totalElapsedMs += dur;

        // Ground-truth active detection via time_busy vs time_idle!
        const isBusyInDb = tBusy > 0 && tBusy > tIdle;
        const isHintedWorking =
          Boolean(activeHint?.working) &&
          (!activeHint.sessionId || activeHint.sessionId === r.id) &&
          (activeHint.includeIdle || !(tIdle > 0 && tIdle >= tBusy && now - tIdle > 1500));

        if ((!current && isBusyInDb) || isHintedWorking) {
          const liveExtraMs =
            tBusy > 0 ? Math.max(0, Math.min(now - Math.max(tUpdate, tBusy), cfg.sessionIdleGapCapMs)) : 0;
          totalElapsedMs += liveExtraMs;
          // Current active run time (from time_busy if busy, else active duration)
          const runElapsedMs = tBusy > 0 && tBusy > tIdle ? Math.max(0, now - tBusy) : dur + liveExtraMs;
          current = {
            id: r.id,
            title: r.title || r.id.slice(0, 10),
            createdMs: tCreate,
            startMs: tBusy > 0 ? tBusy : tCreate || now,
            lastActivityMs: Math.max(tUpdate, tBusy) || now,
            elapsedMs: runElapsedMs,
            tokens: computeEffectiveTokens(b, cfg),
            rawTokens: computeRawTokens(b),
            buckets: b,
          };
        }
      }
    }

    // 2. Include legacy v1 `session` table rows for complete all-time totals
    if (hasV1) {
      const v1Rows = db
        .prepare(
          `SELECT id, title, tokens_input, tokens_output, tokens_reasoning,
                  tokens_cache_read, tokens_cache_write, time_created, time_updated
           FROM session
           ORDER BY time_updated DESC`
        )
        .all();

      for (const r of v1Rows) {
        if (seenIds.has(r.id)) continue;
        seenIds.add(r.id);
        sessionCount++;
        const b = {
          uncachedInput: Math.max(0, Number(r.tokens_input) || 0),
          cacheWrite: Math.max(0, Number(r.tokens_cache_write) || 0),
          cacheRead: Math.max(0, Number(r.tokens_cache_read) || 0),
          output: Math.max(0, Number(r.tokens_output) || 0),
          reasoning: Math.max(0, Number(r.tokens_reasoning) || 0),
          reasoningReported: Number.isFinite(r.tokens_reasoning), outputReported: Number.isFinite(r.tokens_output),
        };
        totalBuckets.uncachedInput += b.uncachedInput;
        totalBuckets.cacheWrite += b.cacheWrite;
        totalBuckets.cacheRead += b.cacheRead;
        totalBuckets.output += b.output;
        totalBuckets.reasoning += b.reasoning;

        const tCreate = Number(r.time_created) || 0;
        const tUpdate = Number(r.time_updated) || tCreate;
        const dur = tUpdate > tCreate ? Math.min(tUpdate - tCreate, 8 * 3_600_000) : 0;
        totalElapsedMs += dur;

        if ((!hasV2 && !current) || (activeHint?.sessionId === r.id && (!hasV2 || activeHint.includeIdle))) {
          const isHintedWorking = Boolean(activeHint?.working) && activeHint.sessionId === r.id;
          const wasStopped =
            activeHint &&
            activeHint.working === false &&
            activeHint.stoppedAt > 0 &&
            tUpdate <= activeHint.stoppedAt + 2000;
          const isRecent = !wasStopped && tUpdate > 0 && now - tUpdate <= cfg.activeWindowMs;
          if (isHintedWorking || isRecent) {
            const liveExtraMs =
              isHintedWorking || now - tUpdate <= 30_000
                ? Math.max(0, Math.min(now - tUpdate, cfg.sessionIdleGapCapMs))
                : 0;
            current = {
              id: r.id,
              title: r.title || r.id.slice(0, 10),
              startMs: tCreate || now,
              lastActivityMs: tUpdate || now,
              elapsedMs: dur + liveExtraMs,
              tokens: computeEffectiveTokens(b, cfg),
              rawTokens: computeRawTokens(b),
              buckets: b,
            };
          }
        }
      }
    }
  } catch {
    // SQLite busy/locked fallback
  } finally {
    try {
      db?.close();
    } catch {}
  }

  return {
    id: "opencode",
    name: "OpenCode",
    installed: true,
    active: Boolean(current),
    total: {
      tokens: computeEffectiveTokens(totalBuckets, cfg),
      rawTokens: computeRawTokens(totalBuckets),
      elapsedMs: totalElapsedMs,
      sessions: sessionCount,
      buckets: totalBuckets,
    },
    current,
  };
}
