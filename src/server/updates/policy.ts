import { QUARK_IMAGE_RE } from "@/lib/service-kind";
import { GLUON_NAME } from "../docker/self";
import { baseVersion, type AppAutoMode, type UpdateMethod, type UpdateSettings } from "@/lib/updates-types";

/**
 * What the background check does about an update it found, kept free of I/O so every case can be
 * tested: install it now, leave it for a later run, or leave it to a person.
 */

/** Nightly "as it lands": not within 45 minutes of the last update. */
export const ASAP_GAP_MS = 45 * 60_000;
/** Once a day: at most one automatic start per 20 hours, so a long hour can't start two. */
export const DAILY_GAP_MS = 20 * 3600_000;
/** Once a day, a version whose automatic update failed this often waits for a person. */
export const DAILY_MAX_FAILURES = 2;

export interface AutoInput {
  settings: Pick<UpdateSettings, "auto" | "channel" | "nightlyTiming" | "hour">;
  /** The option automatic updates would use; null when it isn't available. */
  option: { method: UpdateMethod; to: string | null } | null;
  runningVersion: string;
  /** False when GitHub couldn't say whether the target is really newer. */
  certain: boolean;
  now: number;
  /** Local hour now (0-23). */
  hour: number;
  /** Start of the newest update of any kind, 0 for none. */
  lastStartedAt: number;
  /** Start of the newest automatic update, 0 for none. */
  lastAutoStartedAt: number;
  /** Automatic updates to `option.to` that failed. */
  failedAutoAttempts: number;
}

export type AutoDecision =
  /** Start it now. */
  | { kind: "install" }
  /** Automatic updates will take it on a later run; nothing for a person to do. */
  | { kind: "later" }
  /** Tell a person: automatic updates are off, or won't take this one on their own. */
  | { kind: "ask"; why: "manual" | "major" | "failed" };

const majorOf = (v: string): { major: number; minor: number } | null => {
  const b = baseVersion(v);
  if (!b) return null;
  const [major, minor] = b.split(".").map(Number) as [number, number];
  return { major, minor };
};

/**
 * A new major version may change how things work, so it waits for a person. Before 1.0 a minor
 * version counts as major, the way semver reads 0.x.
 */
export function crossesMajor(from: string, to: string): boolean {
  const a = majorOf(from);
  const b = majorOf(to);
  if (!a || !b) return false;
  if (b.major !== a.major) return b.major > a.major;
  return a.major === 0 && b.minor > a.minor;
}

export function decideAuto(i: AutoInput): AutoDecision {
  if (!i.settings.auto || !i.option) return { kind: "ask", why: "manual" };
  if (i.option.method === "github" && i.option.to && crossesMajor(i.runningVersion, i.option.to)) return { kind: "ask", why: "major" };

  if (i.settings.channel === "nightly" && i.settings.nightlyTiming === "asap") {
    if (i.failedAutoAttempts > 0) return { kind: "ask", why: "failed" };
    if (i.now - i.lastStartedAt < ASAP_GAP_MS || !i.certain) return { kind: "later" };
    return { kind: "install" };
  }

  if (i.failedAutoAttempts >= DAILY_MAX_FAILURES) return { kind: "ask", why: "failed" };
  if (!i.certain || i.hour !== i.settings.hour || i.now - i.lastAutoStartedAt <= DAILY_GAP_MS) return { kind: "later" };
  return { kind: "install" };
}

export interface ImageAutoInput {
  auto: boolean;
  /** The hour automatic updates may start in, and the local hour now. */
  windowHour: number;
  hour: number;
  now: number;
  /** What the registry check said about the running image. */
  check: { status: "same" | "newer" | "unknown" | "skipped"; remoteDigest: string | null } | null;
  /** Start of this app's newest automatic image update, 0 for none. */
  lastAttemptAt: number;
  /** Registry digests an automatic update of this app already failed on. */
  failedDigests: string[];
}

/**
 * Apps Gluon runs for itself (the Quark chat server) follow Gluon's automatic updates: in the same
 * hour, once a day, and never twice onto an image that already failed.
 */
export function decideImageAuto(i: ImageAutoInput): "install" | "later" | "failed" | "none" {
  if (i.check?.status !== "newer" || !i.check.remoteDigest) return "none";
  if (i.failedDigests.includes(i.check.remoteDigest)) return "failed";
  if (!i.auto || i.hour !== i.windowHour || i.now - i.lastAttemptAt <= DAILY_GAP_MS) return "later";
  return "install";
}

/** An app's tag that failed this often on the same registry image waits for a person. */
export const APP_MAX_FAILURES = 2;
/** Automatic system updates that failed this often in a row wait for a person. */
export const SYSTEM_MAX_FAILURES = 2;

/** An app's own choice wins over the server's switch. */
export const appAutoOn = (serverOn: boolean, mode: AppAutoMode) => mode === "always" || (mode === "follow" && serverOn);

/** Never updated this way, whatever anyone chose: Gluon, its proxy, Quark (it has its own path), store apps, old copies, apps without Compose. */
export type AppExclusion = "self" | "proxy" | "chat" | "store" | "copy" | "not_compose";

export interface AppShape {
  self: boolean;
  gluonDev?: boolean;
  umbrel: unknown;
  copyOf: unknown;
  configFile: string | null;
  containers: { name: string; image: string }[];
}

/** `proxy` is the name of the Caddy container Gluon publishes addresses through. */
export function excludeApp(app: AppShape, proxy: string): AppExclusion | null {
  if (app.self || app.gluonDev || app.containers.some((c) => GLUON_NAME.test(c.name))) return "self";
  if (app.containers.some((c) => c.name === proxy)) return "proxy";
  if (app.containers.some((c) => QUARK_IMAGE_RE.test(c.image))) return "chat";
  if (app.umbrel) return "store";
  if (app.copyOf) return "copy";
  if (!app.configFile) return "not_compose";
  return null;
}

export interface AppAutoInput {
  serverOn: boolean;
  mode: AppAutoMode;
  excluded: AppExclusion | null;
  running: boolean;
  /** The tag the service was started from. */
  ref: string;
  check: ImageAutoInput["check"];
  windowHour: number;
  hour: number;
  now: number;
  /** Start of this app's newest automatic update, 0 for none. */
  lastAttemptAt: number;
  /** Automatic updates of this tag onto `check.remoteDigest` that failed. */
  failures: number;
  /** Another update (Gluon, an app, the system) is running, or a person is working on this app. */
  busy: boolean;
}

export type AppAutoDecision =
  | { kind: "install" }
  | { kind: "later"; why: "window" | "gap" | "busy" }
  | { kind: "skip"; why: "off" | AppExclusion | "pinned" | "stopped" | "unchecked" | "built" | "current" }
  | { kind: "ask"; why: "failed" };

/** One service of one app: what the background job does about it this run. */
export function decideAppAuto(i: AppAutoInput): AppAutoDecision {
  if (i.excluded) return { kind: "skip", why: i.excluded };
  if (!appAutoOn(i.serverOn, i.mode)) return { kind: "skip", why: "off" };
  if (i.ref.includes("@")) return { kind: "skip", why: "pinned" };
  if (!i.running) return { kind: "skip", why: "stopped" };
  if (!i.check || i.check.status === "unknown") return { kind: "skip", why: "unchecked" };
  if (i.check.status === "skipped") return { kind: "skip", why: "built" };
  if (i.check.status !== "newer" || !i.check.remoteDigest) return { kind: "skip", why: "current" };
  if (i.failures >= APP_MAX_FAILURES) return { kind: "ask", why: "failed" };
  if (i.hour !== i.windowHour) return { kind: "later", why: "window" };
  if (i.now - i.lastAttemptAt <= DAILY_GAP_MS) return { kind: "later", why: "gap" };
  if (i.busy) return { kind: "later", why: "busy" };
  return { kind: "install" };
}

export interface SystemAutoInput {
  on: boolean;
  /** apt is on the host. */
  apt: boolean;
  windowHour: number;
  hour: number;
  now: number;
  /** Updates apt would install (held-back packages don't count). */
  pending: number;
  /** apt or dpkg is in use: a run of Gluon's, a refresh, unattended-upgrades, a person in a terminal. */
  aptBusy: boolean;
  /** dpkg was interrupted and needs Repair, which is a person's call. */
  interrupted: boolean;
  /** Gluon or an app is updating. */
  otherUpdate: boolean;
  /** Start of the newest automatic system update, 0 for none. */
  lastAutoStartedAt: number;
  /** Automatic runs that failed since the last one that worked. */
  failedInARow: number;
}

export type HostDecision =
  | { kind: "install" }
  | { kind: "later"; why: "window" | "gap" | "busy" }
  | { kind: "skip"; why: "off" | "unavailable" | "current" }
  | { kind: "ask"; why: "failed" | "interrupted" | "loop" };

export function decideSystemAuto(i: SystemAutoInput): HostDecision {
  if (!i.on) return { kind: "skip", why: "off" };
  if (!i.apt) return { kind: "skip", why: "unavailable" };
  if (i.failedInARow >= SYSTEM_MAX_FAILURES) return { kind: "ask", why: "failed" };
  if (i.interrupted) return { kind: "ask", why: "interrupted" };
  if (i.pending <= 0) return { kind: "skip", why: "current" };
  if (i.hour !== i.windowHour) return { kind: "later", why: "window" };
  if (i.now - i.lastAutoStartedAt <= DAILY_GAP_MS) return { kind: "later", why: "gap" };
  if (i.aptBusy || i.otherUpdate) return { kind: "later", why: "busy" };
  return { kind: "install" };
}

export interface RebootAutoInput {
  on: boolean;
  windowHour: number;
  hour: number;
  now: number;
  /** /run/reboot-required is there. */
  required: boolean;
  /** What /run/reboot-required.pkgs names. */
  packages: string[];
  /** Any update at all is running, verifying or going back: Gluon, an app, Quark, the system. */
  anyUpdate: boolean;
  /** The newest restart Gluon asked for on its own; `cleared` once the flag went away after it. */
  last: { plannedAt: number; packages: string[]; cleared: boolean } | null;
}

const sameSet = (a: string[], b: string[]) => {
  const x = new Set(a);
  return x.size === new Set(b).size && b.every((p) => x.has(p));
};

export function decideRebootAuto(i: RebootAutoInput): HostDecision {
  if (!i.on) return { kind: "skip", why: "off" };
  if (!i.required) return { kind: "skip", why: "current" };
  // It came back still asking for the same packages: another restart wouldn't change that.
  if (i.last && !i.last.cleared && sameSet(i.last.packages, i.packages)) return { kind: "ask", why: "loop" };
  if (i.hour !== i.windowHour) return { kind: "later", why: "window" };
  if (i.last && i.now - i.last.plannedAt <= DAILY_GAP_MS) return { kind: "later", why: "gap" };
  if (i.anyUpdate) return { kind: "later", why: "busy" };
  return { kind: "install" };
}
