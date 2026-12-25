import fs from "node:fs";
import { readLines } from "./stream-lines.mjs";

// Transcripts are append-only and can reach hundreds of megabytes. Remember how
// far each one was read so an update costs only the new lines.
const MAX_FOLLOWED = 24;
const HEAD = 256;
const TAIL = 1024;
const followed = new Map();

// Bytes around the resume point. A rewritten file will not match, which forces
// a full read instead of silently mixing two histories.
function fingerprint(filePath, offset) {
  const head = Buffer.alloc(Math.min(HEAD, offset));
  const tail = Buffer.alloc(Math.min(TAIL, offset));
  const fd = fs.openSync(filePath, "r");
  try {
    const read = fs.readSync(fd, head, 0, head.length, 0) +
      fs.readSync(fd, tail, 0, tail.length, offset - tail.length);
    return read === head.length + tail.length ? Buffer.concat([head, tail]) : null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Feeds unread lines to onLine(acc, line). Returns { acc, done }, where done is
 * false if the deadline passed first. The next call continues from there.
 */
export function followFile(filePath, stat, create, onLine, deadline = Infinity) {
  let entry = followed.get(filePath);
  followed.delete(filePath);
  if (entry && (stat.size < entry.offset || !fingerprint(filePath, entry.offset)?.equals(entry.print))) {
    entry = null;
  }
  entry ??= { offset: 0, acc: create() };
  const { offset, done } = readLines(filePath, (line) => onLine(entry.acc, line),
    { offset: entry.offset, deadline, resumable: true });
  entry.offset = offset;
  entry.print = fingerprint(filePath, offset);

  // Finished histories live in the scan cache. Only follow files still growing.
  if (entry.print && (!done || Date.now() - stat.mtimeMs < 600_000)) {
    followed.set(filePath, entry);
    if (followed.size > MAX_FOLLOWED) followed.delete(followed.keys().next().value);
  }
  return { acc: entry.acc, done };
}
