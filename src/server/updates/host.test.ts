import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// A real database and the real apt runner; the host's commands, its power button and the
// notification queue are stand-ins.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gluon-host-update-"));
const ROOT = path.join(dir, "host");
process.env.GLUON_DATA = path.join(dir, "gluon");
process.env.GLUON_HOST_ROOT = ROOT;

const world = {
  calls: [] as { cmd: string; args: string[] }[],
  /** What `apt list --upgradable` prints. */
  upgradable: "libssl3/stable-security 3.0.15-1 amd64 [upgradable from: 3.0.14-1]\n",
  /** How the apt unit ends. */
  aptOk: true,
  holders: [] as { pid: number; command: string; lock: string }[],
  bootId: "boot-1",
  restarts: 0,
  powerFails: false,
  notices: [] as { kind: string; key: string; title: string }[],
};

vi.mock("@/server/host/exec", async (orig) => ({
  ...(await orig<typeof import("@/server/host/exec")>()),
  host: async (cmd: string, args: string[]) => {
    world.calls.push({ cmd, args });
    if (cmd === "apt" && args[0] === "list") return { stdout: `Listing...\n${world.upgradable}`, stderr: "" };
    if (cmd === "systemctl" && args[0] === "show")
      return { stdout: `LoadState=loaded\nActiveState=${world.aptOk ? "active" : "failed"}\nSubState=exited\nResult=${world.aptOk ? "success" : "exit-code"}\nExecMainStatus=${world.aptOk ? 0 : 100}\n`, stderr: "" };
    return { stdout: "", stderr: "" };
  },
}));
vi.mock("@/server/system/apt", async (orig) => ({
  ...(await orig<typeof import("@/server/system/apt")>()),
  aptLockHolders: () => world.holders,
  restartNeeded: async () => ({}),
}));
vi.mock("@/server/system/power", () => ({
  powerNow: async () => {
    if (world.powerFails) throw new Error("logind said no.");
    world.restarts++;
    return { at: Date.now() + 3000 };
  },
}));
vi.mock("@/server/notify/dispatcher", () => ({
  notifyEvent: async (n: { kind: string; key: string; title: string }) => {
    world.notices.push({ kind: n.kind, key: n.key, title: n.title });
    return 1;
  },
}));
vi.mock("@/server/alerts/engine", () => ({ runAllChecks: async () => undefined }));

type Db = typeof import("@/server/db");
type Mod = typeof import("./host");
type Settings = typeof import("@/server/settings");
let db: Db;
let m: Mod;
let settings: Settings;

const realRead = fs.readFileSync.bind(fs);
beforeAll(async () => {
  vi.spyOn(fs, "readFileSync").mockImplementation(((p: fs.PathOrFileDescriptor, o?: unknown) =>
    p === "/proc/sys/kernel/random/boot_id" ? `${world.bootId}\n` : realRead(p, o as never)) as typeof fs.readFileSync);
  db = await import("@/server/db");
  m = await import("./host");
  settings = await import("@/server/settings");
});
afterAll(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const T0 = new Date(2026, 10, 28, 4, 10).getTime();
const DAY = 24 * 3600_000;

function turnOn(over: { system?: boolean; reboot?: boolean } = {}) {
  settings.setSetting("updates", { auto: false, channel: "stable", hour: 4, method: "casaos", nightlyTiming: "hour", apps: false, system: false, reboot: false, ...over });
}

const flag = (packages: string[] | null) => {
  const run = path.join(ROOT, "run");
  fs.mkdirSync(run, { recursive: true });
  fs.rmSync(path.join(run, "reboot-required"), { force: true });
  fs.rmSync(path.join(run, "reboot-required.pkgs"), { force: true });
  if (!packages) return;
  fs.writeFileSync(path.join(run, "reboot-required"), "*** System restart required ***\n");
  fs.writeFileSync(path.join(run, "reboot-required.pkgs"), packages.join("\n") + "\n");
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
  vi.setSystemTime(T0);
  Object.assign(world, { calls: [], aptOk: true, holders: [], bootId: "boot-1", restarts: 0, powerFails: false, notices: [] });
  (globalThis as { __gluonApt?: unknown }).__gluonApt = undefined;
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.join(ROOT, "usr", "bin"), { recursive: true });
  fs.writeFileSync(path.join(ROOT, "usr", "bin", "apt-get"), "");
  flag(null);
  for (const t of ["update_runs", "host_reboots", "image_updates", "findings", "self_updates", "audit_log"]) db.run(`DELETE FROM ${t}`);
  turnOn();
});
afterEach(() => vi.useRealTimers());

const aptRuns = () => world.calls.filter((c) => c.cmd === "systemd-run");
const runs = () => db.all<{ outcome: string; auto: number; user_id: string | null }>("SELECT outcome, auto, user_id FROM update_runs WHERE kind = 'upgrade' ORDER BY started_at");
const finding = (id: string) => db.one<{ title: string; cause: string; resolved_at: number | null }>("SELECT title, cause, resolved_at FROM findings WHERE id = ?", id);
const activity = (summary: string) => db.one<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE summary = ?", summary)!.n;

async function installNow() {
  await vi.runAllTimersAsync();
  await m.updateHost();
  await vi.waitFor(() => expect(db.one("SELECT id FROM update_runs WHERE outcome = 'running'")).toBeUndefined());
}

describe("automatic system updates", () => {
  it("are off by default: nothing is installed in the hour", async () => {
    expect(await m.updateHost()).toBe(false);
    expect(aptRuns()).toEqual([]);
  });

  it("install everything waiting through the same runner a person uses, then say so", async () => {
    turnOn({ system: true });
    await installNow();
    const [run] = aptRuns();
    expect(run!.args).toContain("--setenv=DEBIAN_FRONTEND=noninteractive");
    expect(run!.args.slice(run!.args.indexOf("--") + 1)).toEqual([
      "/usr/bin/apt-get",
      "-y",
      "-q",
      "-o",
      "Dpkg::Options::=--force-confdef",
      "-o",
      "Dpkg::Options::=--force-confold",
      "-o",
      "Dpkg::Use-Pty=0",
      "-o",
      "APT::Color=0",
      "-o",
      "Dpkg::Progress-Fancy=0",
      "--with-new-pkgs",
      "upgrade",
    ]);
    expect(runs()).toEqual([{ outcome: "ok", auto: 1, user_id: null }]);
    expect(world.notices.map((n) => n.kind)).toEqual(["system.updated"]);
    expect(activity("Started installing automatically 1 update")).toBe(1);
  });

  it("skip the run while apt's lock is held or a person's update is running, and try again later", async () => {
    turnOn({ system: true });
    world.holders = [{ pid: 4242, command: "unattended-upgr", lock: "/var/lib/dpkg/lock-frontend" }];
    await m.updateHost();
    world.holders = [];
    db.run("INSERT INTO update_runs (id, kind, started_at, user_id, username, outcome) VALUES ('p1', 'upgrade', ?, 'u1', 'luke', 'running')", T0 - 60_000);
    await m.updateHost();
    expect(aptRuns()).toEqual([]);

    db.run("UPDATE update_runs SET outcome = 'ok', finished_at = ? WHERE id = 'p1'", T0);
    (globalThis as { __gluonApt?: unknown }).__gluonApt = undefined;
    vi.setSystemTime(T0 + 30 * 60_000);
    await installNow();
    expect(aptRuns()).toHaveLength(1);
  });

  it("wait for a person after two failed runs in a row", async () => {
    turnOn({ system: true });
    world.aptOk = false;
    await installNow();
    expect(finding("auto-update:system")).toMatchObject({ title: "An automatic system update failed", resolved_at: null });

    vi.setSystemTime(T0 + DAY);
    await installNow();
    expect(runs().map((r) => r.outcome)).toEqual(["failed", "failed"]);
    expect(finding("auto-update:system")!.title).toBe("System updates stopped installing on their own");
    expect((await m.hostStatus()).systemHeld).toMatch(/^Waiting for you: the last 2 runs failed/);

    vi.setSystemTime(T0 + 2 * DAY);
    world.calls = [];
    await m.updateHost();
    expect(aptRuns()).toEqual([]);
  });

  it("wait for a person when dpkg was interrupted, read without blocking the page", async () => {
    turnOn({ system: true });
    fs.mkdirSync(path.join(ROOT, "var", "lib", "dpkg", "updates"), { recursive: true });
    fs.writeFileSync(path.join(ROOT, "var", "lib", "dpkg", "updates", "0001"), "");
    const readSync = vi.mocked(fs.readFileSync);
    const before = readSync.mock.calls.length;
    expect((await m.hostStatus()).systemHeld).toBe("Waiting for you: an earlier update was interrupted. Run Repair in System → Updates.");
    expect(readSync.mock.calls.length).toBe(before);
  });

  it("show as unavailable on a server without apt", async () => {
    turnOn({ system: true });
    fs.rmSync(path.join(ROOT, "usr", "bin", "apt-get"));
    expect((await m.hostStatus()).systemUnavailable).toBe("Needs apt, the installer Debian and Ubuntu use.");
    await m.updateHost();
    expect(world.calls).toEqual([]);
  });
});

describe("restarting when updates need it", () => {
  const PKGS = ["linux-image-6.12.48-amd64", "libc6"];

  it("is off by default", async () => {
    flag(PKGS);
    expect(await m.updateHost()).toBe(false);
    expect(world.restarts).toBe(0);
  });

  it("writes the restart down, says so, restarts, and says it's back after the boot", async () => {
    turnOn({ reboot: true });
    flag(PKGS);
    const restarting = m.updateHost();
    await vi.runAllTimersAsync();
    expect(await restarting).toBe(true);
    expect(world.restarts).toBe(1);
    expect(db.one<{ outcome: string; boot_id: string }>("SELECT outcome, boot_id FROM host_reboots")).toEqual({ outcome: "planned", boot_id: "boot-1" });
    expect(world.notices.map((n) => n.key.split(":")[1])).toEqual(["before"]);

    world.bootId = "boot-2";
    flag(null);
    vi.setSystemTime(T0 + 5 * 60_000);
    await m.settleReboots();
    expect(db.one<{ outcome: string }>("SELECT outcome FROM host_reboots")!.outcome).toBe("ok");
    expect(activity("Restarted after updates")).toBe(1);
    expect(world.notices.map((n) => n.key.split(":")[1])).toEqual(["before", "after"]);
  });

  it("never restarts while any update is running or going back", async () => {
    turnOn({ reboot: true });
    flag(PKGS);
    db.run("INSERT INTO image_updates (id, kind, app_id, container, service, ref, prev_image, started_at, outcome) VALUES ('i1', 'app', 'jellyfin', 'jellyfin', 'jellyfin', 'jellyfin/jellyfin:latest', 'sha256:1', ?, 'running')", T0);
    await m.updateHost();
    db.run("UPDATE image_updates SET outcome = 'ok' WHERE id = 'i1'");
    db.run("INSERT INTO self_updates (id, method, from_version, to_version, started_at, outcome, auto, log) VALUES ('u1', 'casaos', '1.5.1', '1.6.0', ?, 'running', 1, '/x')", T0);
    await m.updateHost();
    db.run("UPDATE self_updates SET outcome = 'ok' WHERE id = 'u1'");
    db.run("INSERT INTO update_runs (id, kind, started_at, outcome) VALUES ('a1', 'upgrade', ?, 'running')", T0);
    await m.updateHost();
    expect(world.restarts).toBe(0);
  });

  it("doesn't loop when the server came back still asking for the same packages", async () => {
    turnOn({ reboot: true });
    flag(PKGS);
    const first = m.updateHost();
    await vi.runAllTimersAsync();
    await first;
    world.bootId = "boot-2";
    vi.setSystemTime(T0 + DAY);
    flag([...PKGS].reverse());
    const second = m.updateHost();
    await vi.runAllTimersAsync();
    expect(await second).toBe(false);
    expect(world.restarts).toBe(1);
    expect(finding("auto-update:restart")?.title).toBe("The server still asks for a restart");
    expect((await m.hostStatus()).rebootHeld).toBe("Waiting for you: it came back still asking for a restart.");

    // A person restarted it and the flag went away; the same packages asking next month is new.
    flag(null);
    vi.setSystemTime(T0 + 30 * DAY);
    await m.updateHost();
    flag(PKGS);
    const later = m.updateHost();
    await vi.runAllTimersAsync();
    expect(await later).toBe(true);
    expect(world.restarts).toBe(2);
  });

  it("says so when the server didn't restart after all", async () => {
    turnOn({ reboot: true });
    flag(PKGS);
    const p = m.updateHost();
    await vi.runAllTimersAsync();
    await p;
    vi.setSystemTime(T0 + 20 * 60_000);
    await m.settleReboots();
    expect(db.one<{ outcome: string }>("SELECT outcome FROM host_reboots")!.outcome).toBe("failed");
    expect(finding("auto-update:restart")?.title).toBe("The server didn't restart for its updates");
  });

  it("records a refused restart as failed", async () => {
    turnOn({ reboot: true });
    flag(PKGS);
    world.powerFails = true;
    const p = m.updateHost();
    await vi.runAllTimersAsync();
    expect(await p).toBe(false);
    expect(db.one<{ outcome: string }>("SELECT outcome FROM host_reboots")!.outcome).toBe("failed");
    expect(finding("auto-update:restart")?.cause).toContain("logind said no.");
  });
});
