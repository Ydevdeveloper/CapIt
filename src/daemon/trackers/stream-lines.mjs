import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

const SHARED_BUF = Buffer.allocUnsafe(65_536);
const COMPACT_AFTER = 512 * 1024;

// All three JSONL trackers read short scalar fields on objects. On oversized
// records, omit arrays (message content) and long strings (tool output and
// images) while keeping the enclosing JSON valid, including trailing usage.
function largeRecord() {
  let json = "";
  let arrayDepth = 0;
  let quoted = false;
  let escaped = false;
  let string = "";
  let discard = false;

  function append(part) {
    let start = 0;
    for (let i = 0; i < part.length; i++) {
      const ch = part[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') {
          quoted = false;
          if (!arrayDepth) {
            if (!discard && string.length + i - start <= 16_384) json += string + part.slice(start, i);
            json += '"';
          }
          string = "";
          discard = false;
          start = i + 1;
        }
      } else if (ch === '"') {
        if (!arrayDepth) json += part.slice(start, i + 1);
        quoted = true;
        start = i + 1;
      } else if (ch === "[") {
        if (!arrayDepth) json += part.slice(start, i + 1);
        arrayDepth++;
      } else if (ch === "]" && arrayDepth > 0) {
        if (--arrayDepth === 0) start = i;
      }
    }
    if (arrayDepth) return;
    if (!quoted) json += part.slice(start);
    else if (string.length + part.length - start > 16_384) discard = true;
    else if (!discard) string += part.slice(start);
  }
  return { append, finish: () => json };
}

export function forEachLineLowMem(filePath, onLine) {
  readLines(filePath, onLine);
}

/**
 * Reads lines from a byte offset and returns { offset, done }, where offset is
 * the first unread byte. Reading stops at a line boundary once the deadline
 * passes. With resumable, an unfinished last line is left for the next read.
 */
export function readLines(filePath, onLine, { offset = 0, deadline = Infinity, resumable = false } = {}) {
  const fd = fs.openSync(filePath, "r");
  const decoder = new StringDecoder("utf8");
  let carry = "";
  let large = null;
  let position = offset;
  let next = offset;
  function consume(part) {
    if (!large && carry.length + part.length > COMPACT_AFTER) {
      large = largeRecord();
      large.append(carry);
      carry = "";
    }
    if (large) large.append(part);
    else carry += part;
  }
  function takeLine() {
    const line = large ? large.finish() : carry;
    large = null;
    carry = "";
    return line.endsWith("\r") ? line.slice(0, -1) : line;
  }

  try {
    while (true) {
      const bytesRead = fs.readSync(fd, SHARED_BUF, 0, SHARED_BUF.length, position);
      if (!bytesRead) break;
      const chunk = SHARED_BUF.subarray(0, bytesRead);
      let start = 0;
      for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, start)) {
        consume(decoder.write(chunk.subarray(start, nl)));
        const line = takeLine();
        if (line) onLine(line);
        start = nl + 1;
        next = position + start;
      }
      consume(decoder.write(chunk.subarray(start)));
      position += bytesRead;
      if (next > offset && performance.now() > deadline) return { offset: next, done: false };
    }
    consume(decoder.end());
    const last = takeLine();
    if (last && (!resumable || isJson(last))) {
      onLine(last);
      next = position;
    }
    return { offset: next, done: true };
  } finally {
    fs.closeSync(fd);
  }
}

function isJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
