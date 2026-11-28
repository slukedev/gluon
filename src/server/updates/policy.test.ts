import { describe, expect, it } from "vitest";
import {
  ASAP_GAP_MS,
  DAILY_GAP_MS,
  appAutoOn,
  crossesMajor,
  decideAppAuto,
  decideAuto,
  decideImageAuto,
  decideRebootAuto,
  decideSystemAuto,
  excludeApp,
  type AppAutoInput,
  type AppShape,
  type AutoInput,
  type RebootAutoInput,
  type SystemAutoInput,
} from "./policy";

const NOW = Date.UTC(2026, 10, 28, 4, 10);

type Over = Omit<Partial<AutoInput>, "settings"> & { settings?: Partial<AutoInput["settings"]> };

const input = (over: Over = {}): AutoInput => ({
  runningVersion: "1.5.1",
  option: { method: "github", to: "1.6.0" },
  certain: true,
  now: NOW,
  hour: 4,
  lastStartedAt: 0,
  lastAutoStartedAt: 0,
  failedAutoAttempts: 0,
  ...over,
  settings: { auto: true, channel: "stable", nightlyTiming: "hour", hour: 4, ...over.settings },
});

describe("crossesMajor", () => {
  it.each([
    ["1.5.1", "2.0.0", true],
    ["1.5.1", "2.0.0-nightly.20261128.abcdef1", true],
    ["1.9.9", "1.10.0", false],
    ["1.5.1", "1.5.2", false],
    ["2.0.0", "1.9.0", false],
    ["0.3.2", "0.4.0", true],
    ["0.3.2", "0.3.9", false],
    ["0.9.0", "1.0.0", true],
    ["v1.5.1", "v2.1.0", true],
    ["main-abcdef1", "2.0.0", false],
    ["1.5.1", "not-a-version", false],
  ])("%s → %s: %s", (from, to, want) => {
    expect(crossesMajor(from, to)).toBe(want);
  });
});

describe("decideAuto", () => {
  it("leaves everything to a person when automatic updates are off", () => {
    expect(decideAuto(input({ settings: { auto: false } }))).toEqual({ kind: "ask", why: "manual" });
  });

  it("leaves it to a person when the chosen method can't be used", () => {
    expect(decideAuto(input({ option: null }))).toEqual({ kind: "ask", why: "manual" });
  });

  it("installs a release in the chosen hour", () => {
    expect(decideAuto(input())).toEqual({ kind: "install" });
  });

  it("waits for the chosen hour", () => {
    expect(decideAuto(input({ hour: 3 }))).toEqual({ kind: "later" });
    expect(decideAuto(input({ hour: 5 }))).toEqual({ kind: "later" });
  });

  it("starts at most once a day, even when the hour comes round twice in a run", () => {
    expect(decideAuto(input({ lastAutoStartedAt: NOW - 30 * 60_000 }))).toEqual({ kind: "later" });
    expect(decideAuto(input({ lastAutoStartedAt: NOW - DAILY_GAP_MS }))).toEqual({ kind: "later" });
    expect(decideAuto(input({ lastAutoStartedAt: NOW - DAILY_GAP_MS - 1 }))).toEqual({ kind: "install" });
  });

  it("never acts on a guess about which build is newer", () => {
    expect(decideAuto(input({ certain: false }))).toEqual({ kind: "later" });
    expect(decideAuto(input({ certain: false, settings: { channel: "nightly", nightlyTiming: "asap" }, option: { method: "github", to: "1.6.0-nightly.20261128.abcdef1" } }))).toEqual({
      kind: "later",
    });
  });

  it("never installs a new major version on its own, on either channel", () => {
    expect(decideAuto(input({ option: { method: "github", to: "2.0.0" } }))).toEqual({ kind: "ask", why: "major" });
    expect(decideAuto(input({ settings: { channel: "nightly", nightlyTiming: "asap" }, option: { method: "github", to: "2.0.0-nightly.20261128.abcdef1" } }))).toEqual({
      kind: "ask",
      why: "major",
    });
  });

  it("leaves major versions from a store to the store, which asks for itself", () => {
    expect(decideAuto(input({ option: { method: "umbrel", to: "2.0.0" } }))).toEqual({ kind: "install" });
  });

  it("retries a failed daily update once, then waits for a person", () => {
    expect(decideAuto(input({ failedAutoAttempts: 1, lastAutoStartedAt: NOW - DAILY_GAP_MS - 1 }))).toEqual({ kind: "install" });
    expect(decideAuto(input({ failedAutoAttempts: 2, lastAutoStartedAt: NOW - DAILY_GAP_MS - 1 }))).toEqual({ kind: "ask", why: "failed" });
  });

  describe("nightly as it lands", () => {
    const asap = (over: Over = {}) =>
      input({ ...over, settings: { channel: "nightly", nightlyTiming: "asap" }, option: { method: "github", to: "1.6.0-nightly.20261128.abcdef1" } });

    it("installs at any hour", () => {
      expect(decideAuto(asap({ hour: 13 }))).toEqual({ kind: "install" });
    });

    it("keeps 45 minutes after the last update of any kind", () => {
      expect(decideAuto(asap({ lastStartedAt: NOW - ASAP_GAP_MS + 1 }))).toEqual({ kind: "later" });
      expect(decideAuto(asap({ lastStartedAt: NOW - ASAP_GAP_MS }))).toEqual({ kind: "install" });
    });

    it("doesn't rebuild a nightly that already failed", () => {
      expect(decideAuto(asap({ failedAutoAttempts: 1 }))).toEqual({ kind: "ask", why: "failed" });
    });
  });

  it("nightly once a day follows the chosen hour", () => {
    const daily = input({ settings: { channel: "nightly", nightlyTiming: "hour" }, option: { method: "github", to: "1.6.0-nightly.20261128.abcdef1" } });
    expect(decideAuto(daily)).toEqual({ kind: "install" });
    expect(decideAuto({ ...daily, hour: 9 })).toEqual({ kind: "later" });
  });
});

describe("decideImageAuto", () => {
  const DIGEST = "sha256:" + "d".repeat(64);
  const base = { auto: true, windowHour: 4, hour: 4, now: NOW, check: { status: "newer" as const, remoteDigest: DIGEST }, lastAttemptAt: 0, failedDigests: [] };

  it("installs a newer image in the automatic update hour", () => {
    expect(decideImageAuto(base)).toBe("install");
  });

  it("has nothing to do without a newer image the registry named", () => {
    expect(decideImageAuto({ ...base, check: null })).toBe("none");
    expect(decideImageAuto({ ...base, check: { status: "same", remoteDigest: DIGEST } })).toBe("none");
    expect(decideImageAuto({ ...base, check: { status: "unknown", remoteDigest: null } })).toBe("none");
    expect(decideImageAuto({ ...base, check: { status: "newer", remoteDigest: null } })).toBe("none");
  });

  it("follows Gluon's automatic updates setting and hour", () => {
    expect(decideImageAuto({ ...base, auto: false })).toBe("later");
    expect(decideImageAuto({ ...base, hour: 5 })).toBe("later");
  });

  it("tries at most once a day", () => {
    expect(decideImageAuto({ ...base, lastAttemptAt: NOW - 60_000 })).toBe("later");
    expect(decideImageAuto({ ...base, lastAttemptAt: NOW - DAILY_GAP_MS - 1 })).toBe("install");
  });

  it("never installs an image that already failed, but takes the next one", () => {
    expect(decideImageAuto({ ...base, failedDigests: [DIGEST] })).toBe("failed");
    expect(decideImageAuto({ ...base, failedDigests: ["sha256:" + "e".repeat(64)] })).toBe("install");
  });
});

describe("decideAppAuto", () => {
  const DIGEST = "sha256:" + "d".repeat(64);
  const base: AppAutoInput = {
    serverOn: true,
    mode: "follow",
    excluded: null,
    running: true,
    ref: "jellyfin/jellyfin:latest",
    check: { status: "newer", remoteDigest: DIGEST },
    windowHour: 4,
    hour: 4,
    now: NOW,
    lastAttemptAt: 0,
    failures: 0,
    busy: false,
  };

  it("is off unless the server or the app turned it on, and the app's own choice wins", () => {
    expect(decideAppAuto({ ...base, serverOn: false })).toEqual({ kind: "skip", why: "off" });
    expect(decideAppAuto({ ...base, serverOn: false, mode: "always" })).toEqual({ kind: "install" });
    expect(decideAppAuto({ ...base, serverOn: true, mode: "never" })).toEqual({ kind: "skip", why: "off" });
    expect(decideAppAuto(base)).toEqual({ kind: "install" });
  });

  it("never touches Gluon, its proxy, Quark, store apps, old copies or apps without Compose, even set to always", () => {
    for (const why of ["self", "proxy", "chat", "store", "copy", "not_compose"] as const) {
      expect(decideAppAuto({ ...base, mode: "always", excluded: why })).toEqual({ kind: "skip", why });
    }
  });

  it("leaves images pinned by digest and stopped apps alone", () => {
    expect(decideAppAuto({ ...base, ref: "jellyfin/jellyfin@sha256:" + "a".repeat(64) })).toEqual({ kind: "skip", why: "pinned" });
    expect(decideAppAuto({ ...base, ref: "ghcr.io/x/y:1.2@sha256:" + "a".repeat(64), running: false })).toEqual({ kind: "skip", why: "pinned" });
    expect(decideAppAuto({ ...base, running: false })).toEqual({ kind: "skip", why: "stopped" });
  });

  it("acts only on a newer image the registry named", () => {
    expect(decideAppAuto({ ...base, check: null })).toEqual({ kind: "skip", why: "unchecked" });
    expect(decideAppAuto({ ...base, check: { status: "unknown", remoteDigest: null } })).toEqual({ kind: "skip", why: "unchecked" });
    expect(decideAppAuto({ ...base, check: { status: "skipped", remoteDigest: null } })).toEqual({ kind: "skip", why: "built" });
    expect(decideAppAuto({ ...base, check: { status: "same", remoteDigest: DIGEST } })).toEqual({ kind: "skip", why: "current" });
    expect(decideAppAuto({ ...base, check: { status: "newer", remoteDigest: null } })).toEqual({ kind: "skip", why: "current" });
  });

  it("tries an image twice, then waits for a person, even outside the hour", () => {
    expect(decideAppAuto({ ...base, failures: 1, lastAttemptAt: NOW - DAILY_GAP_MS - 1 })).toEqual({ kind: "install" });
    expect(decideAppAuto({ ...base, failures: 2 })).toEqual({ kind: "ask", why: "failed" });
    expect(decideAppAuto({ ...base, failures: 2, hour: 13 })).toEqual({ kind: "ask", why: "failed" });
  });

  it("keeps to the hour, a day between tries, and waits while anything else updates", () => {
    expect(decideAppAuto({ ...base, hour: 5 })).toEqual({ kind: "later", why: "window" });
    expect(decideAppAuto({ ...base, lastAttemptAt: NOW - DAILY_GAP_MS })).toEqual({ kind: "later", why: "gap" });
    expect(decideAppAuto({ ...base, busy: true })).toEqual({ kind: "later", why: "busy" });
    expect(decideAppAuto({ ...base, busy: true, hour: 3 })).toEqual({ kind: "later", why: "window" });
  });
});

describe("appAutoOn", () => {
  it.each([
    [false, "follow", false],
    [true, "follow", true],
    [false, "always", true],
    [true, "never", false],
  ] as const)("server %s, app %s: %s", (server, mode, on) => {
    expect(appAutoOn(server, mode)).toBe(on);
  });
});

describe("excludeApp", () => {
  const app = (over: Partial<AppShape> = {}): AppShape => ({
    self: false,
    umbrel: null,
    copyOf: null,
    configFile: "/srv/jellyfin/compose.yml",
    containers: [{ name: "jellyfin", image: "jellyfin/jellyfin:latest" }],
    ...over,
  });

  it("lets an ordinary compose app through", () => {
    expect(excludeApp(app(), "caddy")).toBeNull();
  });

  it("keeps Gluon, any copy of it, and its proxy out", () => {
    expect(excludeApp(app({ self: true }), "caddy")).toBe("self");
    expect(excludeApp(app({ gluonDev: true }), "caddy")).toBe("self");
    expect(excludeApp(app({ containers: [{ name: "gluon-dev-luke", image: "gluon:local" }] }), "caddy")).toBe("self");
    expect(excludeApp(app({ containers: [{ name: "web", image: "nginx" }, { name: "caddy", image: "caddy:2" }] }), "caddy")).toBe("proxy");
    // A Caddy of the person's own under another name is just an app.
    expect(excludeApp(app({ containers: [{ name: "my-caddy", image: "caddy:2" }] }), "caddy")).toBeNull();
    expect(excludeApp(app({ containers: [{ name: "edge", image: "caddy:2" }] }), "edge")).toBe("proxy");
  });

  it("leaves Quark to its own path, store apps to their store, and old copies alone", () => {
    expect(excludeApp(app({ containers: [{ name: "quark-quark-1", image: "ghcr.io/slukedev/quark:edge" }] }), "caddy")).toBe("chat");
    expect(excludeApp(app({ umbrel: { state: "ready" } }), "caddy")).toBe("store");
    expect(excludeApp(app({ copyOf: { id: "immich" } }), "caddy")).toBe("copy");
    expect(excludeApp(app({ configFile: null }), "caddy")).toBe("not_compose");
  });
});

describe("decideSystemAuto", () => {
  const base: SystemAutoInput = { on: true, apt: true, windowHour: 4, hour: 4, now: NOW, pending: 12, aptBusy: false, interrupted: false, otherUpdate: false, lastAutoStartedAt: 0, failedInARow: 0 };

  it("is off unless turned on, and unavailable without apt", () => {
    expect(decideSystemAuto({ ...base, on: false })).toEqual({ kind: "skip", why: "off" });
    expect(decideSystemAuto({ ...base, apt: false })).toEqual({ kind: "skip", why: "unavailable" });
    expect(decideSystemAuto(base)).toEqual({ kind: "install" });
  });

  it("has nothing to do with nothing waiting", () => {
    expect(decideSystemAuto({ ...base, pending: 0 })).toEqual({ kind: "skip", why: "current" });
  });

  it("skips this run while apt's lock is held or another update runs", () => {
    expect(decideSystemAuto({ ...base, aptBusy: true })).toEqual({ kind: "later", why: "busy" });
    expect(decideSystemAuto({ ...base, otherUpdate: true })).toEqual({ kind: "later", why: "busy" });
  });

  it("keeps to the hour and once a day", () => {
    expect(decideSystemAuto({ ...base, hour: 23 })).toEqual({ kind: "later", why: "window" });
    expect(decideSystemAuto({ ...base, lastAutoStartedAt: NOW - 3600_000 })).toEqual({ kind: "later", why: "gap" });
    expect(decideSystemAuto({ ...base, lastAutoStartedAt: NOW - DAILY_GAP_MS - 1 })).toEqual({ kind: "install" });
  });

  it("waits for a person after two failures in a row, or when dpkg needs Repair", () => {
    expect(decideSystemAuto({ ...base, failedInARow: 1, lastAutoStartedAt: NOW - DAILY_GAP_MS - 1 })).toEqual({ kind: "install" });
    expect(decideSystemAuto({ ...base, failedInARow: 2 })).toEqual({ kind: "ask", why: "failed" });
    expect(decideSystemAuto({ ...base, interrupted: true })).toEqual({ kind: "ask", why: "interrupted" });
    // Said even with nothing waiting and outside the hour, so Settings can show it.
    expect(decideSystemAuto({ ...base, failedInARow: 3, pending: 0, hour: 12 })).toEqual({ kind: "ask", why: "failed" });
  });
});

describe("decideRebootAuto", () => {
  const base: RebootAutoInput = { on: true, windowHour: 4, hour: 4, now: NOW, required: true, packages: ["linux-image-amd64", "libc6"], anyUpdate: false, last: null };

  it("restarts only when on and the host asks for it", () => {
    expect(decideRebootAuto({ ...base, on: false })).toEqual({ kind: "skip", why: "off" });
    expect(decideRebootAuto({ ...base, required: false })).toEqual({ kind: "skip", why: "current" });
    expect(decideRebootAuto(base)).toEqual({ kind: "install" });
  });

  it("never restarts while any update runs, verifies or goes back", () => {
    expect(decideRebootAuto({ ...base, anyUpdate: true })).toEqual({ kind: "later", why: "busy" });
  });

  it("keeps to the hour, and restarts at most once in it", () => {
    expect(decideRebootAuto({ ...base, hour: 5 })).toEqual({ kind: "later", why: "window" });
    expect(decideRebootAuto({ ...base, last: { plannedAt: NOW - 20 * 60_000, packages: ["openssl"], cleared: true } })).toEqual({ kind: "later", why: "gap" });
  });

  it("doesn't loop when the server came back still asking for the same packages, in any order", () => {
    const last = { plannedAt: NOW - 2 * DAILY_GAP_MS, packages: ["libc6", "linux-image-amd64"], cleared: false };
    expect(decideRebootAuto({ ...base, last })).toEqual({ kind: "ask", why: "loop" });
    expect(decideRebootAuto({ ...base, last, hour: 9 })).toEqual({ kind: "ask", why: "loop" });
    // New packages asking: a restart can help with those.
    expect(decideRebootAuto({ ...base, packages: [...base.packages, "systemd"], last })).toEqual({ kind: "install" });
    // The flag went away after that restart, so the same packages asking weeks later is a new request.
    expect(decideRebootAuto({ ...base, last: { ...last, cleared: true } })).toEqual({ kind: "install" });
  });
});

describe("update settings", () => {
  it("start with every automatic update off, and older saved settings read as off", async () => {
    const { settingSchema } = await import("@/server/settings");
    const schema = settingSchema("updates");
    expect(schema.parse(undefined)).toMatchObject({ auto: false, apps: false, system: false, reboot: false });
    expect(schema.parse({ auto: true, channel: "releases", hour: 3, method: "casaos" })).toMatchObject({ auto: true, channel: "stable", apps: false, system: false, reboot: false });
  });
});
