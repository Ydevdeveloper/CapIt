import fs from "node:fs";
import path from "node:path";
import { CAPIT_HOME, ensureCapitHome } from "../../shared/config.mjs";

const CACHE_FILE = path.join(CAPIT_HOME, "scan-cache.json");

let cacheMap = null;
let dirty = false;
let saveTimer = null;

function loadCache() {
  if (cacheMap) return cacheMap;
  cacheMap = new Map();
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
      if (raw && raw.version === 3 && raw.files && typeof raw.files === "object") {
        for (const [k, v] of Object.entries(raw.files)) {
          cacheMap.set(k, v);
        }
      }
    }
  } catch {
    // Ignore corrupted cache
  }
  return cacheMap;
}

export function getCachedFile(filePath, mtimeMs, size) {
  const map = loadCache();
  const entry = map.get(filePath);
  if (entry && entry.mtimeMs === mtimeMs && entry.size === size) {
    return entry.data;
  }
  return null;
}

export function setCachedFile(filePath, mtimeMs, size, data) {
  const map = loadCache();
  map.set(filePath, { mtimeMs, size, data });
  dirty = true;
  scheduleSave();
}

export function pruneCacheByPrefix(prefix, validPathsSet) {
  const map = loadCache();
  for (const key of map.keys()) {
    if (key.startsWith(prefix) && !validPathsSet.has(key)) {
      map.delete(key);
      dirty = true;
    }
  }
  if (dirty) scheduleSave();
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushScanCache();
  }, 1500);
  saveTimer.unref?.();
}

export function flushScanCache() {
  if (!dirty || !cacheMap) return;
  dirty = false;
  ensureCapitHome();
  try {
    const files = {};
    for (const [k, v] of cacheMap.entries()) {
      files[k] = v;
    }
    const tmp = `${CACHE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 3, files }), "utf8");
    fs.renameSync(tmp, CACHE_FILE);
  } catch {
    // Non-fatal
  }
}
