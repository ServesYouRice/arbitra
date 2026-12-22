// Tries who owns a run (packages/runtime/src/run-lease.ts) on the computer it runs on, with real processes, the
// system's own programs and, with `--change-clock`, a real change of its clock and its time zone. The unit tests answer
// as a Mac or Windows does; this asks a real one. It starts no run and makes no model call.
//
//   node tooling/run-owner/try.mjs [--change-clock]
//
// `--change-clock` sets this computer's clock and time zone, and sets them back. It is for a machine nobody works on
// (.github/workflows/run-owner.yml), needs the rights to do so, and is refused elsewhere.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LeaseComputer, RunLeases } from "../../packages/runtime/src/run-lease.ts";

const SELF = fileURLToPath(import.meta.url);
const RUN = "run";
const [mode, folder] = process.argv.slice(2);

if (mode === "own") {
  new RunLeases(folder).claim(RUN);
  process.stdout.write("owned\n");
  setInterval(() => {}, 1_000);
} else if (mode === "second") {
  // A second arbitra: what it says of the run, then whether it may take it. The clock and time zone are as it sees them.
  const leases = new RunLeases(folder);
  const seen = { now: Date.now(), offset: new Date().getTimezoneOffset(), holder: leases.holder(RUN), took: false, refusal: null };
  try { leases.claim(RUN); seen.took = true; leases.release(RUN); } catch (error) { seen.refusal = String(error.message); }
  process.stdout.write(JSON.stringify(seen));
} else await tryAll(process.argv.includes("--change-clock"));

async function tryAll(changeClock) {
  if (changeClock && process.env.GITHUB_ACTIONS !== "true") throw new Error("--change-clock sets the computer's clock: it runs only on a GitHub machine.");
  const results = [];
  const check = (name, passed, detail = "") => { results.push({ name, passed, detail }); console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail === "" ? "" : `  (${detail})`}`); };
  const folders = [];
  const owners = [];
  const state = () => { const made = mkdtempSync(join(tmpdir(), "arbitra-run-owner-")); folders.push(made); return made; };
  const own = async (at, env = process.env) => {
    const child = spawn(process.execPath, [SELF, "own", at], { env, stdio: ["ignore", "pipe", "inherit"] });
    owners.push(child);
    await new Promise((resolve, reject) => { child.stdout.once("data", resolve); child.once("exit", (code) => reject(new Error(`the owner ended with ${code}`))); });
    return child;
  };
  const end = async (child) => { if (child.exitCode === null && child.signalCode === null) { const gone = new Promise((resolve) => child.once("exit", resolve)); child.kill("SIGKILL"); await gone; } };
  const second = (at) => JSON.parse(execFileSync(process.execPath, [SELF, "second", at], { encoding: "utf8" }));
  const refused = (seen) => !seen.took && seen.holder?.computer === "this" && seen.refusal.startsWith(`RUN_OWNED_ELSEWHERE:${RUN}`);
  const told = ({ took, holder }) => took ? "it took the run" : `refused, owner on ${holder?.computer ?? "no"} computer`;
  const leaseOf = (at) => join(at, "run-owners", `${RUN}.json`);

  try {
    const at = state();
    const keptId = join(homedir(), ".arbitra", "machine-id");
    const keptBefore = existsSync(keptId);
    const first = await own(at);
    const lease = JSON.parse(readFileSync(leaseOf(at), "utf8"));
    check("the system gives this computer's ID", lease.machine.startsWith("sha256:") && (keptBefore || !existsSync(keptId)));
    if (process.platform === "darwin") {
      check("the Mac gives an ID of its start", /^session:[0-9A-F-]{36}$/iu.test(lease.boot ?? ""));
      check("the Mac gives a process's start", /^utc:\w{3} \w{3} +\d+ \d\d:\d\d:\d\d \d{4}$/u.test(lease.started ?? ""), lease.started);
    }
    if (process.platform === "win32") {
      check("Windows gives how long it has been up", Number.isInteger(lease.uptime) && lease.uptime > 0, `${lease.uptime} s`);
      check("Windows gives the program a process runs", lease.started === "program:node.exe", String(lease.started));
    }
    const plain = second(at);
    check("a second arbitra is refused a live run", refused(plain), told(plain));

    if (changeClock) {
      const clock = clockOf(process.platform);
      try {
        const zone = second(at).offset;
        for (const name of clock.zones) {
          clock.setZone(name);
          const seen = second(at);
          if (seen.offset === zone) check(`the time zone changed to ${name}`, false, "it did not change, so nothing was tried");
          else check(`refused after a change to the time zone ${name}`, refused(seen), told(seen));
        }
        for (const minutes of [12, -12]) {
          clock.setTo(clock.real() + minutes * 60_000);
          const seen = second(at);
          const moved = Math.round((seen.now - clock.real()) / 60_000);
          if (moved !== minutes) check(`the clock moved ${minutes} minutes`, false, `it moved ${moved}, so nothing was tried`);
          else check(`refused after the clock moved ${minutes} minutes`, refused(seen), told(seen));
        }
      } finally { clock.restore(); }
    }

    await end(first);
    const after = second(at);
    check("a second arbitra takes the run once the first is killed", after.took, told(after));

    // Without the folders of the system's programs on PATH, as from some launchers.
    const bare = state();
    const pathless = await own(bare, Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PATH")));
    const whilePathless = second(bare);
    check("refused where the first was started without PATH", refused(whilePathless), told(whilePathless));
    await end(pathless);
    const afterPathless = second(bare);
    check("taken once that one is killed", afterPathless.took, told(afterPathless));

    // The number of an ended arbitra, now another program's: its own lease, with the pid of a program that runs now.
    const reused = state();
    const ended = await own(reused);
    const kept = JSON.parse(readFileSync(leaseOf(reused), "utf8"));
    await end(ended);
    await new Promise((resolve) => setTimeout(resolve, 1_100)); // A Mac writes a process's start to the second.
    const other = process.platform === "win32" ? spawn(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "PING.EXE"), ["-n", "120", "127.0.0.1"], { stdio: "ignore" }) : spawn("/bin/sleep", ["120"], { stdio: "ignore" });
    owners.push(other);
    await new Promise((resolve, reject) => { other.once("spawn", resolve); other.once("error", reject); });
    writeFileSync(leaseOf(reused), JSON.stringify({ ...kept, pid: other.pid }));
    const taken = second(reused);
    check("taken once another program has the ended arbitra's number", taken.took, told(taken));

    // A lease of another computer is refused until a person takes the run over. The other computer is made up.
    const shared = state();
    const away = await own(shared);
    writeFileSync(leaseOf(shared), JSON.stringify({ ...JSON.parse(readFileSync(leaseOf(shared), "utf8")), host: "another-computer", machine: `sha256:${"0".repeat(64)}` }));
    await end(away);
    const locked = second(shared);
    check("a run of another computer is refused", !locked.took && locked.holder?.computer === "another", told(locked));
    if (locked.holder !== null) new RunLeases(shared, new LeaseComputer()).free(RUN, locked.holder);
    const freed = second(shared);
    check("and taken after Take over", freed.took, told(freed));
  } finally {
    for (const child of owners) await end(child);
    for (const made of folders) rmSync(made, { recursive: true, force: true, maxRetries: 5 });
  }
  const failed = results.filter(({ passed }) => !passed);
  const lines = [`${process.platform} ${process.arch}: ${results.length - failed.length} of ${results.length} passed`, ...results.map(({ name, passed, detail }) => `${passed ? "PASS" : "FAIL"} ${name}${passed || detail === "" ? "" : ` (${detail})`}`)];
  if (process.env.GITHUB_ACTIONS === "true") console.log(`::${failed.length === 0 ? "notice" : "error"} title=Who owns a run::${lines.join("%0A")}`);
  else console.log(lines[0]);
  if (failed.length > 0) process.exitCode = 1;
}

/** This computer's clock and time zone, set by the system's own programs; `real` is the time had nothing been set. */
function clockOf(platform) {
  const wall = Date.now();
  const steady = performance.now();
  const real = () => wall + performance.now() - steady;
  const run = (command, args) => execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const attempt = (command, args) => { try { run(command, args); } catch { /* not there, or stopped already */ } };
  if (platform === "darwin") {
    const zone = /zoneinfo\/(.+)$/u.exec(run("/usr/bin/readlink", ["/etc/localtime"]))?.[1] ?? "UTC";
    const setZone = (name) => { run("/usr/bin/sudo", ["/bin/ln", "-sf", `/var/db/timezone/zoneinfo/${name}`, "/etc/localtime"]); };
    const two = (value) => String(value).padStart(2, "0");
    const setTo = (time) => {
      const date = new Date(time);
      run("/usr/bin/sudo", ["/bin/date", "-u", `${two(date.getUTCMonth() + 1)}${two(date.getUTCDate())}${two(date.getUTCHours())}${two(date.getUTCMinutes())}${date.getUTCFullYear()}.${two(date.getUTCSeconds())}`]);
    };
    // The Mac would set its clock right by itself while this looks.
    attempt("/usr/bin/sudo", ["/usr/sbin/systemsetup", "-setusingnetworktime", "off"]);
    return { zones: ["Europe/Berlin", "America/New_York"], setZone, setTo, real,
      restore: () => { setTo(real()); setZone(zone); attempt("/usr/bin/sudo", ["/usr/sbin/systemsetup", "-setusingnetworktime", "on"]); } };
  }
  if (platform === "win32") {
    const shell = (command) => run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; ${command}`]);
    const zone = shell("(Get-TimeZone).Id");
    const setZone = (name) => { shell(`Set-TimeZone -Id '${name}'`); };
    const setTo = (time) => {
      // Starting PowerShell takes a moment, so it adds the time since its own start. Not measured from here: this process
      // goes on for up to a minute by the clock as it was before the last change.
      shell(`$late = ([DateTime]::Now - (Get-Process -Id $PID).StartTime).TotalMilliseconds; Set-Date -Date ([DateTimeOffset]::FromUnixTimeMilliseconds(${Math.round(time)}).LocalDateTime.AddMilliseconds($late)) | Out-Null`);
    };
    for (const service of ["w32time", "vmictimesync"]) attempt("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Stop-Service -Force ${service}`]);
    return { zones: ["W. Europe Standard Time", "Eastern Standard Time"], setZone, setTo, real,
      restore: () => { setTo(real()); setZone(zone); attempt("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Start-Service w32time"]); } };
  }
  throw new Error(`--change-clock knows a Mac and Windows, not ${platform}`);
}
