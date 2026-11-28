import "server-only";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import { now, one, run } from "../db";
import { hostPath } from "../host/paths";
import { getSetting, publicBaseUrl } from "../settings";
import { systemEvent } from "../audit";
import { raise, resolve } from "../findings";
import { assertNoAppWork } from "../apps/lock";
import { aptLockHolders, dpkgInterrupted, dpkgInterruptedAsync, isRefreshing, pendingUpdates, rebootStatus } from "../system/apt";
import { activeRun, startRun } from "../system/apt-runner";
import { powerNow } from "../system/power";
import { notifyEvent } from "../notify/dispatcher";
import { id as newId } from "../crypto";
import { plural } from "@/lib/format";
import { decideRebootAuto, decideSystemAuto, type HostDecision } from "./policy";
import { imageUpdateRunning } from "./image-update";

/**
 * The host side of automatic updates, in the same hour as the rest: the system's packages, through
 * the same runner as System → Updates, and a restart when an update asked for one. Each is off until
 * an admin turns it on, and each waits for a person after it went wrong.
 */

const SYSTEM_FINDING = "auto-update:system";
const REBOOT_FINDING = "auto-update:restart";
/** A restart that hasn't happened this long after it was asked for didn't happen. */
const REBOOT_LATE_MS = 15 * 60_000;

export const aptAvailable = () => fs.existsSync(hostPath("/usr/bin/apt-get"));

function bootId(): string | null {
  try {
    return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
  } catch {
    return null;
  }
}

const selfUpdating = () => !!one("SELECT id FROM self_updates WHERE outcome = 'running'");

function appWork(): boolean {
  try {
    assertNoAppWork("restart");
    return false;
  } catch {
    return true;
  }
}

function systemFailedInARow(): number {
  const lastOk = one<{ t: number | null }>("SELECT MAX(started_at) AS t FROM update_runs WHERE kind = 'upgrade' AND outcome = 'ok'")?.t ?? 0;
  return one<{ n: number }>("SELECT COUNT(*) AS n FROM update_runs WHERE kind = 'upgrade' AND auto = 1 AND outcome = 'failed' AND started_at > ?", lastOk)?.n ?? 0;
}

const lastAutoSystemAt = () => one<{ t: number | null }>("SELECT MAX(started_at) AS t FROM update_runs WHERE kind = 'upgrade' AND auto = 1")?.t ?? 0;

interface RebootRow {
  id: string;
  planned_at: number;
  packages: string;
  boot_id: string | null;
  outcome: "planned" | "ok" | "failed";
  finished_at: number | null;
  cleared_at: number | null;
}

const newestReboot = () => one<RebootRow>("SELECT * FROM host_reboots ORDER BY planned_at DESC LIMIT 1");

function systemDecision(pending: number, at: { now: number; hour: number }): HostDecision {
  const s = getSetting("updates");
  return decideSystemAuto({
    on: s.system,
    apt: aptAvailable(),
    windowHour: s.hour,
    hour: at.hour,
    now: at.now,
    pending,
    aptBusy: !!activeRun() || isRefreshing() || aptLockHolders().length > 0,
    interrupted: dpkgInterrupted(),
    otherUpdate: imageUpdateRunning() || selfUpdating(),
    lastAutoStartedAt: lastAutoSystemAt(),
    failedInARow: systemFailedInARow(),
  });
}

function rebootDecision(at: { now: number; hour: number }): { decision: HostDecision; packages: string[] } {
  const s = getSetting("updates");
  const r = rebootStatus();
  const last = newestReboot();
  return {
    packages: r.packages,
    decision: decideRebootAuto({
      on: s.reboot,
      windowHour: s.hour,
      hour: at.hour,
      now: at.now,
      required: r.since !== null,
      packages: r.packages,
      anyUpdate: imageUpdateRunning() || selfUpdating() || !!activeRun() || isRefreshing() || aptLockHolders().length > 0 || appWork(),
      last: last ? { plannedAt: last.planned_at, packages: JSON.parse(last.packages) as string[], cleared: !!last.cleared_at } : null,
    }),
  };
}

const named = (packages: string[]) => (packages.length ? `${packages.slice(0, 3).join(", ")}${packages.length > 3 ? ` and ${packages.length - 3} more` : ""}` : "an update");

async function installSystem() {
  const at = { now: now(), hour: new Date().getHours() };
  // Cheap reasons first: the package list asks apt, which takes a while.
  if (systemDecision(1, at).kind !== "install") return;
  const pending = (await pendingUpdates()).list.filter((p) => !p.heldBack).length;
  if (systemDecision(pending, at).kind !== "install") return;
  try {
    await startRun(null, { kind: "upgrade", packages: null }, {});
  } catch (e) {
    // Someone else took apt in between: the next run tries again.
    systemEvent({ action: "system.updates.upgrade", target: "apt", summary: `Automatic system update didn't start: ${(e as Error).message}`, outcome: "failed" });
  }
}

/** From the runner, when an automatic run ends. */
export async function systemRunFinished(r: { id: string; ok: boolean; summary: string }) {
  if (r.ok) {
    resolve(SYSTEM_FINDING, "System updates installed");
    await notifyEvent({
      kind: "system.updated",
      key: r.id,
      title: "System updates installed",
      body: `${r.summary}.`,
      link: `${publicBaseUrl()}/system?tab=updates`,
      linkLabel: "See what changed",
      severity: "info",
    });
    return;
  }
  const held = systemFailedInARow() >= 2;
  raise({
    id: SYSTEM_FINDING,
    kind: "auto-update",
    severity: "attention",
    subject: "system",
    title: held ? "System updates stopped installing on their own" : "An automatic system update failed",
    cause: held
      ? `${r.summary} It failed twice in a row, so it waits for you: install them from System → Updates to see why.`
      : `${r.summary} Gluon tries again in tomorrow's update hour.`,
    remedy: { action: "", label: "Open System updates", href: "/system?tab=updates" },
  });
}

/** True once the restart has been asked for. */
async function restartIfAsked(): Promise<boolean> {
  const at = { now: now(), hour: new Date().getHours() };
  const { decision, packages } = rebootDecision(at);
  if (decision.kind === "ask") {
    raise({
      id: REBOOT_FINDING,
      kind: "auto-update",
      severity: "attention",
      subject: "system",
      title: "The server still asks for a restart",
      cause: `Gluon restarted it for ${named(packages)}, and it came back still asking. It won't restart it again on its own; have a look, then restart it from System → Power.`,
      remedy: { action: "", label: "Open Power", href: "/system?tab=power" },
    });
    return false;
  }
  if (decision.kind !== "install") return false;

  const id = newId();
  // Written before the restart is asked for, so the next boot knows it was this one.
  run("INSERT INTO host_reboots (id, planned_at, packages, boot_id, outcome) VALUES (?, ?, ?, ?, 'planned')", id, at.now, JSON.stringify(packages), bootId());
  systemEvent({ action: "system.restart", target: "system", summary: `Restarting the server for ${named(packages)}`, detail: { packages } });
  await notifyEvent({
    kind: "system.restarted",
    key: `${id}:before`,
    title: "Restarting the server for updates",
    body: `${named(packages)} asked for a restart. It's usually back in a few minutes.`,
    link: null,
    linkLabel: null,
    severity: "info",
  }).catch(() => undefined);
  // Gives the message a moment to leave before the network goes down.
  await new Promise((r) => setTimeout(r, 8000));
  try {
    await powerNow("restart");
    return true;
  } catch (e) {
    run("UPDATE host_reboots SET outcome = 'failed', finished_at = ? WHERE id = ?", now(), id);
    rebootFailed((e as Error).message);
    return false;
  }
}

function rebootFailed(why: string) {
  systemEvent({ action: "system.restart", target: "system", summary: `Couldn't restart the server for updates: ${why}`, outcome: "failed" });
  raise({
    id: REBOOT_FINDING,
    kind: "auto-update",
    severity: "attention",
    subject: "system",
    title: "The server didn't restart for its updates",
    cause: `${why} Restart it from System → Power.`,
    remedy: { action: "", label: "Open Power", href: "/system?tab=power" },
  });
}

/** On start and each run: a restart Gluon asked for either happened (say so) or didn't (say that). */
export async function settleReboots() {
  const r = one<RebootRow>("SELECT * FROM host_reboots WHERE outcome = 'planned' ORDER BY planned_at DESC LIMIT 1");
  if (!r) return;
  const boot = bootId();
  const restarted = r.boot_id && boot ? r.boot_id !== boot : os.uptime() * 1000 < now() - r.planned_at;
  if (restarted) {
    run("UPDATE host_reboots SET outcome = 'ok', finished_at = ? WHERE id = ?", now(), r.id);
    resolve(REBOOT_FINDING);
    const packages = JSON.parse(r.packages) as string[];
    systemEvent({ action: "system.restart", target: "system", summary: "Restarted after updates", detail: { packages } });
    await notifyEvent({
      kind: "system.restarted",
      key: `${r.id}:after`,
      title: "The server restarted after updates",
      body: `It's back, with ${named(packages)} in use.`,
      link: `${publicBaseUrl()}/system`,
      linkLabel: "Open System",
      severity: "info",
    }).catch(() => undefined);
  } else if (now() - r.planned_at > REBOOT_LATE_MS) {
    run("UPDATE host_reboots SET outcome = 'failed', finished_at = ? WHERE id = ?", now(), r.id);
    rebootFailed("The restart was asked for but the server kept running.");
  }
}

/** Called from the updates job after the apps' turn. True when the server is about to restart. */
export async function updateHost(opts: { install?: boolean } = {}): Promise<boolean> {
  await settleReboots();
  // The restart did its job once the flag is gone, so the same packages asking again later is news.
  if (rebootStatus().since === null) run("UPDATE host_reboots SET cleared_at = ? WHERE cleared_at IS NULL", now());
  const s = getSetting("updates");
  if (opts.install === false || new Date().getHours() !== s.hour) return false;
  if (s.system) await installSystem();
  return s.reboot ? restartIfAsked() : false;
}

/** A host read that takes longer than this, or fails, counts as unknown. */
const PROBE_MS = 1500;

function probe<T>(p: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => {
    timer = setTimeout(() => r(null), PROBE_MS);
    timer.unref?.();
  });
  return Promise.race([p.catch(() => null), late]).finally(() => clearTimeout(timer));
}

async function rebootFlag(): Promise<{ required: boolean; packages: string[] }> {
  const flag = await fsp.stat(hostPath("/run/reboot-required")).catch(() => null);
  if (!flag) return { required: false, packages: [] };
  const list = await fsp.readFile(hostPath("/run/reboot-required.pkgs"), "utf8").catch(() => "");
  return { required: true, packages: [...new Set(list.split("\n").map((l) => l.trim()).filter(Boolean))] };
}

/**
 * For Settings → Updates, on the request path: whether system updates can run here, and what's
 * waiting for a person. Host files are read without blocking and in parallel; one that doesn't answer
 * in time leaves its line unsaid rather than guessed.
 */
export async function hostStatus(): Promise<{ systemUnavailable: string | null; systemHeld: string | null; rebootHeld: string | null }> {
  const s = getSetting("updates");
  const [apt, interrupted, flag] = await Promise.all([
    probe(fsp.access(hostPath("/usr/bin/apt-get")).then(() => true, (e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? false : Promise.reject(e)))),
    s.system ? probe(dpkgInterruptedAsync()) : null,
    s.reboot ? probe(rebootFlag()) : null,
  ]);
  const at = { now: now(), hour: new Date().getHours() };
  const failed = systemFailedInARow();
  // Only "waits for a person" is read from these, and that comes before how many updates are waiting
  // or whether something is busy, so those are left neutral.
  const sys =
    s.system && apt
      ? decideSystemAuto({ on: true, apt: true, windowHour: s.hour, hour: at.hour, now: at.now, pending: 0, aptBusy: false, interrupted: !!interrupted, otherUpdate: false, lastAutoStartedAt: 0, failedInARow: failed })
      : null;
  const last = newestReboot();
  const boot = flag
    ? decideRebootAuto({
        on: true,
        windowHour: s.hour,
        hour: at.hour,
        now: at.now,
        required: flag.required,
        packages: flag.packages,
        anyUpdate: false,
        last: last ? { plannedAt: last.planned_at, packages: JSON.parse(last.packages) as string[], cleared: !!last.cleared_at } : null,
      })
    : null;
  return {
    // A missing apt-get says no; a slow or failed look says nothing.
    systemUnavailable: apt === null ? null : apt ? null : "Needs apt, the installer Debian and Ubuntu use.",
    systemHeld:
      sys?.kind === "ask"
        ? sys.why === "interrupted"
          ? "Waiting for you: an earlier update was interrupted. Run Repair in System → Updates."
          : `Waiting for you: the last ${plural(failed, "run")} failed. Install them from System → Updates.`
        : null,
    rebootHeld: boot?.kind === "ask" ? "Waiting for you: it came back still asking for a restart." : null,
  };
}
