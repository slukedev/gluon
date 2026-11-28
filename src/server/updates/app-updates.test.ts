import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// A real database with every migration; Docker and the host are stand-ins with state.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gluon-app-update-"));
process.env.GLUON_DATA = path.join(dir, "gluon");
process.env.GLUON_HOST_ROOT = "/";

const REF = "jellyfin/jellyfin:latest";
const OLD = "sha256:" + "1".repeat(64);
const NEW = "sha256:" + "2".repeat(64);
const DIGEST = "sha256:" + "d".repeat(64);
const CONTAINER = "jellyfin";

const world = {
  tags: new Map<string, string>(),
  running: OLD as string | null,
  startedAt: 0,
  removed: [] as string[],
  composeCalls: [] as string[][],
  pullFails: false,
  /** Images whose own healthcheck says unhealthy. */
  unhealthy: new Set<string>(),
  /** Images that crash and restart over and over. */
  crashing: new Set<string>(),
  healthcheck: true,
  ref: REF,
  configFile: "/srv/apps/jellyfin/compose.yml" as string | null,
  name: CONTAINER,
};
const idOf = (x: string) => (x.startsWith("sha256:") ? x : world.tags.get(x));

vi.mock("@/server/docker/client", () => ({
  docker: () => ({
    getContainer: (name: string) => ({
      inspect: async () => {
        if (name !== world.name || !world.running) throw Object.assign(new Error("no such container"), { statusCode: 404 });
        const image = world.running;
        if (world.crashing.has(image)) world.startedAt = Date.now();
        return {
          Id: "c1",
          Image: image,
          Config: { Healthcheck: world.healthcheck ? { Test: ["CMD", "curl", "-f", "http://localhost:8096/health"] } : undefined },
          State: {
            Running: true,
            Restarting: false,
            StartedAt: new Date(world.startedAt).toISOString(),
            Health: world.healthcheck ? { Status: world.unhealthy.has(image) ? "unhealthy" : "healthy" } : undefined,
          },
          Mounts: [],
        };
      },
    }),
    getImage: (x: string) => ({
      inspect: async () => {
        const id = idOf(x);
        if (!id) throw new Error("no such image");
        return { Id: id };
      },
      tag: async ({ repo, tag }: { repo: string; tag: string }) => {
        const id = idOf(x);
        if (!id) throw new Error("no such image");
        world.tags.set(`${repo}:${tag}`, id);
      },
      remove: async () => {
        world.removed.push(x);
      },
    }),
  }),
}));
vi.mock("@/server/host/exec", () => ({
  host: async (_cmd: string, args: string[]) => {
    world.composeCalls.push(args);
    if (args.includes("pull")) {
      if (world.pullFails) throw new Error("network down");
      world.tags.set(REF, NEW);
    } else if (args.includes("up")) {
      world.running = world.tags.get(REF) ?? null;
      world.startedAt = Date.now();
    }
    return { stdout: "", stderr: "" };
  },
}));
const app = () => ({
  id: "jellyfin",
  name: "Jellyfin",
  configFile: world.configFile,
  umbrel: null,
  copyOf: null,
  self: false,
  containers: [{ name: world.name, service: "jellyfin", state: world.running ? "running" : "exited", image: world.ref }],
});
vi.mock("@/server/docker/apps", () => ({
  invalidateApps: () => undefined,
  listApps: async () => [app()],
  getApp: async (id: string) => (id === "jellyfin" ? app() : null),
}));
vi.mock("@/server/system/apt-runner", () => ({ activeRun: () => null }));
vi.mock("./apps", () => ({
  checkAppImages: async () => ({ checked: 0, newer: 0 }),
  runningImages: async () => (world.running ? [{ appId: "jellyfin", appName: "Jellyfin", umbrel: false, container: world.name, ref: world.ref, imageId: world.running }] : []),
}));

type Db = typeof import("@/server/db");
type Mod = typeof import("./app-updates");
type Settings = typeof import("@/server/settings");
let db: Db;
let m: Mod;
let settings: Settings;
let recover: () => Promise<void>;

beforeAll(async () => {
  db = await import("@/server/db");
  m = await import("./app-updates");
  settings = await import("@/server/settings");
  recover = (await import("./image-update")).recoverImageUpdates;
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const T0 = new Date(2026, 10, 28, 4, 10).getTime();
const DAY = 24 * 3600_000;

function serverSwitch(apps: boolean, hour = 4) {
  settings.setSetting("updates", { auto: false, channel: "stable", hour, method: "casaos", nightlyTiming: "hour", apps, system: false, reboot: false });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
  vi.setSystemTime(T0);
  Object.assign(world, {
    running: OLD,
    startedAt: T0 - DAY,
    removed: [],
    composeCalls: [],
    pullFails: false,
    unhealthy: new Set(),
    crashing: new Set(),
    healthcheck: true,
    ref: REF,
    configFile: "/srv/apps/jellyfin/compose.yml",
    name: CONTAINER,
  });
  world.tags = new Map([[REF, OLD]]);
  for (const t of ["image_updates", "app_image_checks", "app_auto_update", "findings", "self_updates", "audit_log"]) db.run(`DELETE FROM ${t}`);
  serverSwitch(true);
  db.run("INSERT INTO app_image_checks (ref, image_id, status, remote_digest, error, checked_at) VALUES (?, ?, 'newer', ?, NULL, ?)", REF, OLD, DIGEST, T0);
});
afterEach(() => vi.useRealTimers());

async function settle<T>(p: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return p;
}

const rows = () => db.all<{ outcome: string; message: string; kind: string }>("SELECT outcome, message, kind FROM image_updates ORDER BY started_at");
const finding = () => db.one<{ title: string; cause: string; resolved_at: number | null }>("SELECT title, cause, resolved_at FROM findings WHERE id = 'image-update:jellyfin'");
const newerAgain = () => db.run("INSERT INTO app_image_checks (ref, image_id, status, remote_digest, error, checked_at) VALUES (?, ?, 'newer', ?, NULL, ?) ON CONFLICT DO NOTHING", REF, OLD, DIGEST, T0);

describe("updateApps", () => {
  it("pulls, recreates only the service whose tag moved, keeps it once healthy, and drops the old image", async () => {
    await settle(m.updateApps());
    expect(world.running).toBe(NEW);
    expect(rows()).toEqual([{ outcome: "ok", message: "Jellyfin is running the new image.", kind: "app" }]);
    // No stop for a copy of its data: that's Quark's alone.
    expect(world.composeCalls.map((a) => a.slice(-2))).toEqual([
      ["pull", "jellyfin"],
      ["--no-deps", "jellyfin"],
    ]);
    expect(world.removed).toEqual([OLD]);
    expect(db.one<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE summary = 'Updated Jellyfin automatically'")!.n).toBe(1);
  });

  it("without a healthcheck, keeps it once it has run without restarting for the grace period", async () => {
    world.healthcheck = false;
    await settle(m.updateApps());
    expect(world.running).toBe(NEW);
    expect(rows()[0]!.outcome).toBe("ok");
  });

  it("goes back when the new image keeps restarting, with no healthcheck to say so", async () => {
    world.healthcheck = false;
    world.crashing.add(NEW);
    await settle(m.updateApps());
    expect(world.running).toBe(OLD);
    expect(world.tags.get(REF)).toBe(OLD);
    expect(rows()[0]!.outcome).toBe("failed");
  });

  it("changes nothing when the download fails", async () => {
    world.pullFails = true;
    await settle(m.updateApps());
    expect(world.running).toBe(OLD);
    expect(world.tags.get(REF)).toBe(OLD);
    expect(rows()).toEqual([{ outcome: "interrupted", message: "Couldn't download the new image. Nothing was changed.", kind: "app" }]);
    expect(finding()).toBeUndefined();
  });

  it("goes back when the new image is unhealthy, tries once more the next day, then waits for a person", async () => {
    world.unhealthy.add(NEW);
    await settle(m.updateApps());
    expect(world.running).toBe(OLD);
    expect(world.tags.get(REF)).toBe(OLD);
    expect(world.removed).toEqual([]);
    expect(rows()[0]).toMatchObject({ outcome: "failed", message: "The new image didn't start, so it went back to the one it had." });
    expect(finding()).toMatchObject({ title: "Jellyfin couldn't update on its own", resolved_at: null });
    expect(finding()!.cause).toContain("tries it once more tomorrow");

    // Later the same night: once a day.
    vi.setSystemTime(T0 + 20 * 60_000);
    world.composeCalls = [];
    await settle(m.updateApps());
    expect(world.composeCalls).toEqual([]);

    vi.setSystemTime(T0 + DAY);
    newerAgain();
    await settle(m.updateApps());
    expect(rows().map((r) => r.outcome)).toEqual(["failed", "failed"]);
    expect(finding()!.cause).toContain("won't install that version again on its own");

    vi.setSystemTime(T0 + 2 * DAY);
    world.composeCalls = [];
    await settle(m.updateApps());
    expect(world.composeCalls).toEqual([]);
    const status = await m.appAutoStatus("jellyfin");
    expect(status?.waiting).toMatch(/failed twice/);
  });

  it("does nothing outside the hour, with the switch off, or with the app set to never", async () => {
    vi.setSystemTime(new Date(2026, 10, 28, 13, 0).getTime());
    await settle(m.updateApps());
    vi.setSystemTime(T0);
    serverSwitch(false);
    await settle(m.updateApps());
    serverSwitch(true);
    m.setAppMode("jellyfin", "never");
    await settle(m.updateApps());
    expect(world.composeCalls).toEqual([]);
    expect(rows()).toEqual([]);
  });

  it("updates an app set to always while the server's switch is off", async () => {
    serverSwitch(false);
    m.setAppMode("jellyfin", "always");
    await settle(m.updateApps());
    expect(world.running).toBe(NEW);
  });

  it("leaves digest-pinned images, stopped apps and Gluon's proxy alone", async () => {
    world.ref = `jellyfin/jellyfin@${DIGEST}`;
    await settle(m.updateApps());
    world.ref = REF;
    world.running = null;
    await settle(m.updateApps());
    world.running = OLD;
    world.name = "caddy";
    await settle(m.updateApps());
    expect(world.composeCalls).toEqual([]);
    expect((await m.appAutoStatus("jellyfin"))?.unavailable).toBe("Gluon's own proxy isn't updated on its own.");
  });

  it("never runs while Gluon itself is updating", async () => {
    db.run("INSERT INTO self_updates (id, method, from_version, to_version, started_at, outcome, auto, log) VALUES ('u1', 'casaos', '1.5.1', '1.6.0', ?, 'running', 1, '/x')", T0);
    await settle(m.updateApps());
    expect(world.composeCalls).toEqual([]);
  });
});

describe("after Gluon restarted mid-update", () => {
  const started = (newImage: string | null) =>
    db.run(
      "INSERT INTO image_updates (id, kind, app_id, container, service, ref, prev_image, new_image, remote_digest, started_at, outcome) VALUES ('r1', 'app', 'jellyfin', ?, 'jellyfin', ?, ?, ?, ?, ?, 'running')",
      CONTAINER,
      REF,
      OLD,
      newImage,
      DIGEST,
      T0 - 60_000,
    );

  it("keeps the new image when the app is healthy on it", async () => {
    started(NEW);
    world.tags.set(REF, NEW);
    world.running = NEW;
    await settle(recover());
    expect(rows()[0]).toMatchObject({ outcome: "ok" });
    expect(world.running).toBe(NEW);
  });

  it("goes back when the new image isn't healthy", async () => {
    started(NEW);
    world.tags.set(REF, NEW);
    world.running = NEW;
    world.unhealthy.add(NEW);
    await settle(recover());
    expect(world.running).toBe(OLD);
    expect(world.tags.get(REF)).toBe(OLD);
    expect(rows()[0]!.outcome).toBe("interrupted");
  });

  it("puts the tag back when the restart came between the download and the swap", async () => {
    started(null);
    world.tags.set(REF, NEW);
    await settle(recover());
    expect(world.tags.get(REF)).toBe(OLD);
    expect(world.running).toBe(OLD);
    expect(world.composeCalls).toEqual([]);
    expect(rows()[0]!.outcome).toBe("interrupted");
  });

  it("then carries on with the next update as usual", async () => {
    started(null);
    world.tags.set(REF, NEW);
    await settle(recover());
    vi.setSystemTime(T0 + DAY);
    newerAgain();
    await settle(m.updateApps());
    expect(world.running).toBe(NEW);
  });
});

describe("appAutoStatus", () => {
  it("follows the server by default and says how the last automatic update went", async () => {
    serverSwitch(false);
    expect(await m.appAutoStatus("jellyfin")).toMatchObject({ mode: "follow", serverOn: false, unavailable: null, last: null, waiting: null });
    serverSwitch(true);
    await settle(m.updateApps());
    expect((await m.appAutoStatus("jellyfin"))?.last).toMatchObject({ outcome: "ok", message: "Jellyfin is running the new image." });
    expect(await m.appAutoStatus("nope")).toBeNull();
  });

  it("says plainly when an app can't update on its own", async () => {
    world.configFile = null;
    expect((await m.appAutoStatus("jellyfin"))?.unavailable).toBe("Only Compose apps update on their own.");
  });
});
