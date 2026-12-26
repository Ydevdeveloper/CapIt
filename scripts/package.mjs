// Builds dist/CapIt-windows-x64.zip: CapIt with its own Node.js and .NET, so
// people can install it without either. Run on Windows x64 with Node 24 and .NET 10.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const dist = path.join(root, "dist"), top = path.join(dist, "CapIt"), app = path.join(top, "app");
if (process.platform !== "win32" || process.arch !== "x64" || !process.version.startsWith("v24.")) {
  throw new Error("Build the package on Windows x64 with Node.js 24.");
}
const crlf = (file, lines) => fs.writeFileSync(file, lines.join("\r\n") + "\r\n");

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(app, { recursive: true });
execFileSync("dotnet", ["publish", path.join(root, "widget", "CapItWidget.csproj"), "-c", "Release", "-r", "win-x64",
  "--self-contained", "true", "-p:PublishSingleFile=true", "-p:DebugType=none", "-p:SatelliteResourceLanguages=en",
  "-o", path.join(app, "meter")], { stdio: "inherit" });
for (const name of ["bin", "src", "package.json", "README.md", "LICENSE"]) {
  fs.cpSync(path.join(root, name), path.join(app, name), { recursive: true });
}
fs.copyFileSync(process.execPath, path.join(app, "node.exe"));

// The bundled runtimes require their license texts to travel with them.
const licenses = path.join(app, "licenses");
fs.mkdirSync(licenses);
const nodeLicense = path.join(path.dirname(process.execPath), "LICENSE");
if (fs.existsSync(nodeLicense)) fs.copyFileSync(nodeLicense, path.join(licenses, "node.txt"));
else {
  const res = await fetch(`https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`);
  if (!res.ok) throw new Error("Could not fetch the Node.js license: " + res.status);
  fs.writeFileSync(path.join(licenses, "node.txt"), await res.text());
}
const packages = process.env.NUGET_PACKAGES || path.join(process.env.USERPROFILE, ".nuget", "packages");
for (const id of ["microsoft.netcore.app.runtime.win-x64", "microsoft.windowsdesktop.app.runtime.win-x64"]) {
  const dir = path.join(packages, id);
  const newest = fs.readdirSync(dir).filter((v) => v.startsWith("10.")).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
  let found = 0;
  for (const name of fs.readdirSync(path.join(dir, newest))) {
    if (!/^(license|third-party-notices)(\.txt)?$/i.test(name)) continue;
    fs.copyFileSync(path.join(dir, newest, name), path.join(licenses, `${id}-${path.parse(name).name}.txt`));
    found++;
  }
  if (!found) throw new Error("No license text found in " + dir);
}

crlf(path.join(top, "Install CapIt.cmd"), [
  "@echo off",
  "title CapIt",
  'if exist "%~dp0app\\node.exe" goto run',
  "echo Unzip CapIt first: right-click the downloaded file, choose Extract All,",
  "echo then open the new folder and run Install CapIt again.",
  "echo.",
  "pause",
  "exit /b 1",
  ":run",
  '"%~dp0app\\node.exe" "%~dp0app\\src\\install\\setup.mjs"',
  "echo.",
  "if not defined CAPIT_NO_PAUSE pause",
]);
crlf(path.join(app, "capit.cmd"), ["@echo off", '"%~dp0node.exe" "%~dp0bin\\capit.mjs" %*']);
// A batch file can delete its own folder once "(goto)" has ended it. The marker
// is only written by the installer, so no other folder is ever removed.
crlf(path.join(app, "uninstall.cmd"), [
  "@echo off",
  "title CapIt",
  '"%~dp0node.exe" "%~dp0src\\install\\setup.mjs" uninstall',
  "if errorlevel 1 (",
  "  echo.",
  "  if not defined CAPIT_NO_PAUSE pause",
  "  exit /b 1",
  ")",
  "echo.",
  "if not defined CAPIT_NO_PAUSE pause",
  'if not exist "%~dp0.capit-install" exit /b 0',
  'cd /d "%SystemRoot%"',
  '(goto) 2>nul & rmdir /s /q "%~dp0"',
]);

const zip = path.join(dist, "CapIt-windows-x64.zip");
execFileSync(path.join(process.env.SystemRoot, "System32", "tar.exe"), ["-a", "-c", "-f", zip, "-C", dist, "CapIt"]);
const sum = createHash("sha256").update(fs.readFileSync(zip)).digest("hex");
fs.writeFileSync(zip + ".sha256", `${sum}  ${path.basename(zip)}\n`);
console.log(`${zip}\n${(fs.statSync(zip).size / 1e6).toFixed(0)} MB, sha256 ${sum}`);
