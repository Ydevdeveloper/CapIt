import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test as run } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const zip = path.resolve(import.meta.dirname, "../dist/CapIt-windows-x64.zip");
// Name the failure on the public run page, where logs need a sign-in.
const test = (name, options, fn) => run(name, options, async t => {
  try { await fn(t); } catch (error) {
    if (process.env.GITHUB_ACTIONS) console.log("::error::" + String(error.stack).slice(0, 3000).replaceAll("%", "%25").replace(/\r?\n/g, "%0A"));
    throw error;
  }
});

const system = path.join(process.env.SystemRoot ?? "", "System32");

// Installs the real download for an invented user with a space, an ampersand
// and an accent in the path, and without Node.js or .NET available.
test("the download installs, updates and uninstalls cleanly", {
  skip: process.platform !== "win32" && "The package needs Windows", timeout: 300000,
}, async t => {
  assert.ok(fs.existsSync(zip), "Build the download with npm run package first");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capit-package-"));
  const home = path.join(dir, "Zoë & Co");
  const local = path.join(home, "AppData", "Local"), roaming = path.join(home, "AppData", "Roaming");
  for (const d of [local, roaming, "tmp", ".claude", ".codex", ".gemini/antigravity", ".config/opencode"]) {
    fs.mkdirSync(path.resolve(home, d), { recursive: true });
  }
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = String(probe.address().port);
  await new Promise(resolve => probe.close(resolve));
  const uninstallKey = "CapIt-test-" + port;
  const appsKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\" + uninstallKey;
  const env = {
    SystemRoot: process.env.SystemRoot, SystemDrive: process.env.SystemDrive, ComSpec: process.env.ComSpec,
    PATHEXT: process.env.PATHEXT, PATH: system, TEMP: path.join(home, "tmp"), TMP: path.join(home, "tmp"),
    USERPROFILE: home, LOCALAPPDATA: local, APPDATA: roaming,
    CAPIT_PORT: port, CAPIT_NO_PAUSE: "1", CAPIT_UNINSTALL_KEY: uninstallKey,
  };
  const dest = path.join(fs.realpathSync.native(local), "Programs", "CapIt");
  const health = async () => {
    try { return await (await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) })).json(); }
    catch { return null; }
  };
  const until = async (check, message) => {
    const end = Date.now() + 25000;
    while (!await check()) { assert.ok(Date.now() < end, message); await delay(200); }
  };
  const batch = (file) => {
    const r = spawnSync(process.env.ComSpec, ["/d", "/s", "/c", `""${file}""`],
      { env, cwd: dir, encoding: "utf8", timeout: 60000, windowsVerbatimArguments: true });
    return { status: r.status, text: r.stdout + r.stderr + (r.error ? "\n" + r.error.message : "") };
  };
  const read = (file) => fs.readFileSync(path.join(home, file), "utf8");
  let host;
  t.after(async () => {
    host?.kill();
    if (fs.existsSync(path.join(dest, "uninstall.cmd"))) batch(path.join(dest, "uninstall.cmd"));
    spawnSync("reg.exe", ["delete", appsKey, "/f"]);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });

  const mine = { theme: "dark", hooks: { Stop: [{ hooks: [{ type: "command", command: "mine" }] }] } };
  fs.writeFileSync(path.join(home, ".claude/settings.json"), JSON.stringify(mine));
  fs.writeFileSync(path.join(home, ".codex/config.toml"), 'model = "mine"\n');

  const unpacked = path.join(home, "Downloads");
  fs.mkdirSync(unpacked);
  assert.equal(spawnSync(path.join(system, "tar.exe"), ["-xf", zip, "-C", unpacked]).status, 0);
  const installer = path.join(unpacked, "CapIt", "Install CapIt.cmd");

  // Opened from inside the zip, Windows extracts the batch file alone.
  const alone = path.join(dir, "Install CapIt.cmd");
  fs.copyFileSync(installer, alone);
  assert.match(batch(alone).text, /Unzip CapIt first/);

  const first = batch(installer);
  assert.match(first.text, /CapIt is installed/, first.text);
  for (const name of ["Claude Code", "Codex", "Antigravity", "OpenCode"]) assert.match(first.text, new RegExp("Connected to " + name));
  await until(async () => (await health())?.clients === 1, "The meter never connected");
  const node = path.join(dest, "node.exe").replaceAll("\\", "/");
  const settings = JSON.parse(read(".claude/settings.json"));
  assert.equal(settings.theme, "dark");
  assert.equal(settings.hooks.Stop.length, 2);
  assert.ok(settings.hooks.PreToolUse[0].hooks[0].command.startsWith(`"${node}"`));
  assert.ok(fs.existsSync(path.join(roaming, "Microsoft/Windows/Start Menu/Programs/CapIt.lnk")));
  assert.match(spawnSync("reg.exe", ["query", appsKey], { encoding: "utf8" }).stdout, /DisplayName\s+REG_SZ\s+CapIt/);

  // The download may be deleted: the exact saved hook command must still work.
  fs.rmSync(path.join(unpacked, "CapIt"), { recursive: true });
  const hook = spawnSync(settings.hooks.UserPromptSubmit[0].hooks[0].command, {
    shell: true, env, encoding: "utf8",
    input: JSON.stringify({ session_id: "s", prompt: "Fix the 60s timeout bug. You have 5 minutes and 50k tokens." }),
  });
  assert.match(hook.stdout, /CapIt/, hook.stderr);
  const caps = async () => (await (await fetch(`http://127.0.0.1:${port}/api/state`)).json()).harnesses.claude.current;
  assert.equal((await caps()).maxTokens, 50000);
  assert.equal((await caps()).maxTimeMs, 300000);

  // Update while a coding tool still runs the old node.exe. Budgets survive.
  host = spawn(path.join(dest, "node.exe"), ["-e", "setInterval(()=>{},1000)"], { env, stdio: "ignore" });
  await once(host, "spawn");
  assert.equal(spawnSync(path.join(system, "tar.exe"), ["-xf", zip, "-C", unpacked]).status, 0);
  fs.appendFileSync(path.join(unpacked, "CapIt", "app", "node.exe"), "newer");
  const before = (await health()).pid;
  const second = batch(installer);
  assert.match(second.text, /CapIt is installed/, second.text);
  assert.equal(host.exitCode, null, "An update must not close coding tools");
  await until(async () => { const h = await health(); return h?.clients === 1 && h.pid !== before; }, "The update did not restart CapIt");
  assert.equal((await caps()).maxTokens, 50000);
  assert.equal(JSON.parse(read(".claude/settings.json")).hooks.Stop.length, 2);

  // Off survives an update.
  const installed = (...args) => spawnSync(path.join(dest, "node.exe"), [path.join(dest, "bin", "capit.mjs"), ...args], { env, encoding: "utf8" });
  assert.equal(installed("off").status, 0);
  await until(async () => !(await health()), "CapIt kept running after it was turned off");
  const third = batch(installer);
  assert.match(third.text, /turned off/, third.text);
  assert.equal(await health(), null);
  assert.equal(installed("on").status, 0);
  await until(async () => (await health())?.clients === 1, "The meter did not come back");

  const removed = batch(path.join(dest, "uninstall.cmd"));
  assert.match(removed.text, /CapIt is removed/, removed.text);
  await until(() => !fs.existsSync(dest), "The program folder was left behind");
  assert.equal(await health(), null);
  assert.deepEqual(JSON.parse(read(".claude/settings.json")).hooks.Stop, mine.hooks.Stop);
  assert.equal(JSON.parse(read(".claude/settings.json")).theme, "dark");
  assert.equal(read(".codex/config.toml").trim(), 'model = "mine"');
  assert.ok(!fs.existsSync(path.join(roaming, "Microsoft/Windows/Start Menu/Programs/CapIt.lnk")));
  assert.notEqual(spawnSync("reg.exe", ["query", appsKey]).status, 0);
});
