// Installs the ready-made Windows package: copies it to a permanent folder,
// connects the coding tools and opens the meter. "uninstall" reverses that.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../shared/config.mjs";
import { daemonFetch } from "../shared/daemon-client.mjs";
import { uninstallAllHarnesses } from "./installer.mjs";

const NAMES = { antigravity: "Antigravity", claude: "Claude Code", codex: "Codex", opencode: "OpenCode" };
// Resolve short names such as RUNNER~1, which would not match the full paths
// Windows reports for running programs.
function fullPath(dir) {
  try { return fs.realpathSync.native(dir); } catch { return dir; }
}
const DEST = path.join(fullPath(process.env.LOCALAPPDATA ?? ""), "Programs", "CapIt");
const MARKER = path.join(DEST, ".capit-install");
const SHORTCUT = path.join(process.env.APPDATA ?? "", "Microsoft", "Windows", "Start Menu", "Programs", "CapIt.lnk");
const APPS_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\" +
  (process.env.CAPIT_UNINSTALL_KEY || "CapIt");
const system = (...parts) => path.join(process.env.SystemRoot, "System32", ...parts);

// Values travel in the environment, so no path is ever parsed as script.
function powershell(script, env = {}) {
  return execFileSync(system("WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { env: { ...process.env, ...env }, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
}

function reg(...args) {
  return spawnSync(system("reg.exe"), args, { windowsHide: true, encoding: "utf8" });
}

async function stopDaemon() {
  const health = await daemonFetch("/api/health");
  if (!health.ok || !Number.isInteger(health.data?.pid)) return;
  // Check what the process is before ending it. Budgets are saved on disk.
  powershell(`$p = Get-CimInstance Win32_Process -Filter "ProcessId = $env:CAPIT_PID"
    if ($p.Name -eq 'node.exe' -and $p.CommandLine -match 'capit\\.mjs"?\\s+daemon\\b') {
      Stop-Process -Id $p.ProcessId -Force; Wait-Process -Id $p.ProcessId -Timeout 5 -ErrorAction SilentlyContinue }`,
  { CAPIT_PID: String(health.data.pid) });
}

// Only programs started from the CapIt folder, never this one.
function stopInstalled(name) {
  powershell(`Get-CimInstance Win32_Process | Where-Object {
      $_.ExecutablePath -and $_.ProcessId -ne [int]$env:CAPIT_SELF -and
      $_.ExecutablePath.StartsWith($env:CAPIT_DIR, [StringComparison]::OrdinalIgnoreCase) -and
      $_.Name -like $env:CAPIT_NAME } | ForEach-Object {
      Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
      Wait-Process -Id $_.ProcessId -Timeout 5 -ErrorAction SilentlyContinue }`,
  { CAPIT_DIR: DEST + path.sep, CAPIT_SELF: String(process.pid), CAPIT_NAME: name });
}

const hash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

// Open coding tools keep node.exe running. Windows will not replace a running
// program but does allow renaming it, so an update never needs them closed.
function replaceProgram(from, to) {
  if (fs.existsSync(to)) {
    if (hash(from) === hash(to)) return;
    fs.renameSync(to, `${to}.old-${Date.now()}`);
  }
  fs.copyFileSync(from, to);
}

function copyPackage() {
  if (fs.existsSync(DEST) && !fs.existsSync(MARKER) && fs.readdirSync(DEST).length) {
    throw new Error(`${DEST} already contains other files. Move them, then run the installer again.`);
  }
  fs.mkdirSync(DEST, { recursive: true });
  fs.writeFileSync(MARKER, "Created by the CapIt installer.\n");
  for (const name of fs.readdirSync(DEST)) {
    if (name.includes(".old-")) try { fs.unlinkSync(path.join(DEST, name)); } catch {} // Still running.
  }
  for (const name of fs.readdirSync(REPO_ROOT)) {
    const from = path.join(REPO_ROOT, name), to = path.join(DEST, name);
    if (name === "node.exe") { replaceProgram(from, to); continue; }
    fs.rmSync(to, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    fs.cpSync(from, to, { recursive: true });
  }
}

function addToWindows() {
  fs.mkdirSync(path.dirname(SHORTCUT), { recursive: true });
  powershell(`$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:CAPIT_LINK)
    $s.TargetPath = "$env:CAPIT_DIR\\node.exe"; $s.Arguments = '"' + "$env:CAPIT_DIR\\bin\\capit.mjs" + '" start'
    $s.WorkingDirectory = $env:CAPIT_DIR; $s.IconLocation = "$env:CAPIT_DIR\\meter\\CapItWidget.exe"
    $s.WindowStyle = 7; $s.Description = 'Show the CapIt meter'; $s.Save()`,
  { CAPIT_LINK: SHORTCUT, CAPIT_DIR: DEST });
  const { version } = JSON.parse(fs.readFileSync(path.join(DEST, "package.json"), "utf8"));
  for (const [name, type, value] of [
    ["DisplayName", "REG_SZ", "CapIt"], ["DisplayVersion", "REG_SZ", version], ["Publisher", "REG_SZ", "CapIt"],
    ["InstallLocation", "REG_SZ", DEST], ["DisplayIcon", "REG_SZ", path.join(DEST, "meter", "CapItWidget.exe")],
    ["UninstallString", "REG_SZ", `"${path.join(DEST, "uninstall.cmd")}"`],
    ["NoModify", "REG_DWORD", "1"], ["NoRepair", "REG_DWORD", "1"],
  ]) reg("add", APPS_KEY, "/v", name, "/t", type, "/d", value, "/f");
}

// Use the installed copy, so the saved paths point at the permanent folder.
function capit(...args) {
  return spawnSync(path.join(DEST, "node.exe"), [path.join(DEST, "bin", "capit.mjs"), ...args],
    { cwd: DEST, encoding: "utf8", windowsHide: true });
}

async function install() {
  if (!fs.existsSync(path.join(REPO_ROOT, "node.exe"))) {
    throw new Error("This installer belongs to the ready-made download. From a checkout, use npm run install-harnesses.");
  }
  console.log("Installing CapIt...\n");
  await stopDaemon();
  if (path.relative(fullPath(REPO_ROOT), DEST)) {
    stopInstalled("CapItWidget.exe");
    copyPackage();
  }
  const setup = capit("install");
  if (setup.status !== 0) throw new Error("A coding tool could not be set up. " + setup.stderr.trim());
  const tools = JSON.parse(setup.stdout.slice(setup.stdout.indexOf("{")));
  addToWindows();

  const connected = Object.keys(NAMES).filter((id) => tools[id]?.installed);
  for (const id of connected) console.log(`  Connected to ${NAMES[id]}`);
  if (setup.stderr.trim()) console.log("\n" + setup.stderr.trim());
  if (!connected.length) {
    console.log("No supported coding tool was found. Install Claude Code, Codex, Antigravity or OpenCode, open it once, then run this again.");
  }

  const start = capit("start");
  if (start.status !== 0) console.log("\nThe meter did not open: " + start.stderr.trim());
  if (connected.length) {
    console.log("\nCapIt is installed.\n\n1. Restart your coding tools.");
    if (tools.codex?.installed) console.log("   Codex only: open Settings > Hooks and trust the CapIt hooks.");
    console.log('2. Try a prompt such as: "Fix this bug. You have 5 minutes and 50k tokens."');
  }
  console.log("\nTo open the meter, choose CapIt in the Start menu. You can delete the download now.");
}

async function uninstall() {
  if (path.relative(fullPath(REPO_ROOT), DEST) || !fs.existsSync(MARKER)) {
    throw new Error("Remove CapIt from Settings > Apps, or run uninstall.cmd in " + DEST);
  }
  const removed = uninstallAllHarnesses();
  const failed = Object.keys(NAMES).filter((id) => !removed[id]);
  if (failed.length) {
    throw new Error("Nothing was deleted. CapIt could not edit the settings of " +
      failed.map((id) => NAMES[id]).join(", ") + ". Close them and try again.");
  }
  await stopDaemon();
  stopInstalled("*");
  fs.rmSync(SHORTCUT, { force: true });
  reg("delete", APPS_KEY, "/f");
  console.log("CapIt is removed. Restart your coding tools.\nYour settings stay in " +
    path.join(process.env.USERPROFILE, ".capit") + ". Delete that folder if you no longer need them.");
}

try {
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA || !process.env.APPDATA) {
    throw new Error("The installer needs Windows.");
  }
  await (process.argv[2] === "uninstall" ? uninstall() : install());
} catch (error) {
  console.error("\n" + error.message);
  process.exitCode = 1;
}
