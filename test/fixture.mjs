import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

// Run the actual CLI, hooks and MCP server against synthetic histories. Exclude
// the built desktop widget so these tests never open windows on the host PC.
export function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capit-regression-"));
  const home = path.join(dir, "home");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  for (const item of ["src", "bin", "package.json"]) {
    fs.cpSync(path.resolve(import.meta.dirname, "..", item), path.join(dir, item), { recursive: true });
  }
  const env = { ...process.env, HOME: home, USERPROFILE: home, CAPIT_HARNESS: "codex" };
  for (const key of ["CAPIT_SESSION_ID", "CODEX_THREAD_ID", "CAPIT_PORT"]) delete env[key];

  function write(name, data) {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
    return file;
  }

  function run(args, input = "") {
    const r = spawnSync(process.execPath, args, { cwd: dir, env, input, encoding: "utf8", timeout: 10000 });
    if (r.error) throw r.error;
    return r;
  }

  function json(args, payload = {}) {
    const r = run(args, JSON.stringify(payload) + "\n");
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout || "{}");
  }

  function hook(harness, event, sessionId, extra = {}) {
    return json(["src/hooks/capit-hook.mjs", "--harness", harness, "--event", event],
      { session_id: sessionId, ...extra });
  }

  function mcp(name, args = {}) {
    const response = json(["src/mcp/server.mjs"], {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
    });
    assert.ok(response.result, JSON.stringify(response.error));
    return response.result;
  }

  return { dir, home, env, write, run, json, hook, mcp };
}

export async function withDaemon(t, fn, config = {}) {
  const f = fixture(t);
  f.write(".capit/config.json", config);
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  f.env.CAPIT_PORT = String(port);
  const daemon = spawn(process.execPath, ["bin/capit.mjs", "daemon"], { cwd: f.dir, env: f.env });
  const closed = once(daemon, "close");
  const base = "http://127.0.0.1:" + port + "/api/";
  try {
    await Promise.race([
      once(daemon.stdout, "data", { signal: AbortSignal.timeout(8000) }),
      closed.then(() => { throw Error("Daemon stopped before startup"); }),
    ]);
    const health = await (await fetch(base + "health")).json();
    assert.equal(health.pid, daemon.pid);
    async function post(route, data) {
      const res = await fetch(base + route, {
        method: "POST", headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(5000), body: JSON.stringify({ summonWidget: false, ...data }),
      });
      const result = await res.json();
      assert.ok(res.ok, JSON.stringify(result));
      return result;
    }
    const state = async () => (await fetch(base + "state")).json();
    await fn({ ...f, post, state, base });
  } finally {
    if (daemon.exitCode === null && !daemon.signalCode) daemon.kill();
    await closed;
  }
}
