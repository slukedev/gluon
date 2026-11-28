import "server-only";
import { now, one, run } from "../db";
import { getApp, listApps, type AppSummary } from "../docker/apps";
import { lockedBy } from "../apps/lock";
import { getSetting } from "../settings";
import { systemEvent } from "../audit";
import { CADDY_CONTAINER } from "../network/caddy-certs";
import { activeRun } from "../system/apt-runner";
import { ensureNotifyTables } from "../notify/state";
import type { AppAutoMode, AppAutoStatus } from "@/lib/updates-types";
import { checkAppImages, runningImages, type RunningImage } from "./apps";
import { decideAppAuto, excludeApp, type AppAutoDecision, type AppExclusion } from "./policy";
import { exclusively, failuresOnto, imageUpdateRunning, inspect, lastAttemptAt, registerFlavor, runImageUpdate, type Flavor } from "./image-update";

/**
 * Apps whose services run from a tag that moved (jellyfin:latest) follow the server's switch, or
 * their own choice, in the automatic update hour: one service of one app at a time, through the same
 * steps as Quark's but without the copy of its data.
 */

/** A container without a healthcheck counts as up once it has run this long without restarting. */
export const GRACE_MS = 30_000;

/** On `image`, and healthy by its own healthcheck, or running without a restart for GRACE_MS. */
export async function steady(container: string, image: string, waitMs: number, graceMs = GRACE_MS): Promise<boolean> {
  const end = Date.now() + waitMs;
  for (;;) {
    const info = await inspect(container);
    const st = info?.State;
    if (info && st?.Running && !st.Restarting && info.Image === image) {
      const test = info.Config?.Healthcheck?.Test;
      const checked = !!test?.length && test[0] !== "NONE";
      if (checked ? st.Health?.Status === "healthy" : Date.now() - Date.parse(st.StartedAt) >= graceMs) return true;
      if (checked && st.Health?.Status === "unhealthy") return false;
    }
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 3000));
  }
}

const toImageApp = (a: AppSummary) => (a.configFile ? { id: a.id, name: a.name, configFile: a.configFile } : null);

const flavor: Flavor = {
  kind: "app",
  snapshot: false,
  verify: (container, image, waitMs) => steady(container, image, waitMs),
  verifyWords: "two minutes",
  maxFailures: 2,
  async findApp(appId) {
    const a = await getApp(appId).catch(() => null);
    return a ? toImageApp(a) : null;
  },
};
registerFlavor(flavor);

export function appMode(appId: string): AppAutoMode {
  return one<{ mode: "always" | "never" }>("SELECT mode FROM app_auto_update WHERE app_id = ?", appId)?.mode ?? "follow";
}

export function setAppMode(appId: string, mode: AppAutoMode) {
  if (mode === "follow") run("DELETE FROM app_auto_update WHERE app_id = ?", appId);
  else run("INSERT INTO app_auto_update (app_id, mode, updated_at) VALUES (?, ?, ?) ON CONFLICT(app_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at", appId, mode, now());
}

const anyAlways = () => !!one("SELECT app_id FROM app_auto_update WHERE mode = 'always' LIMIT 1");

interface Service {
  container: string;
  service: string;
  image: RunningImage;
  decision: AppAutoDecision;
  remoteDigest: string | null;
}

/** Each running service of the app with what the job would do about it now. */
function plan(app: AppSummary, images: RunningImage[], at: { now: number; hour: number }, busy: boolean): { excluded: AppExclusion | null; running: boolean; services: Service[] } {
  const settings = getSetting("updates");
  const mode = appMode(app.id);
  const excluded = excludeApp(app, CADDY_CONTAINER);
  const mine = images.filter((i) => i.appId === app.id);
  const running = mine.length > 0;
  const base = { serverOn: settings.apps, mode, excluded, windowHour: settings.hour, hour: at.hour, now: at.now, lastAttemptAt: lastAttemptAt(app.id), busy: busy || !!lockedBy(app.id) };
  if (!running) return { excluded, running, services: [] };
  const services: Service[] = [];
  for (const c of app.containers) {
    const img = mine.find((i) => i.container === c.name);
    if (!img || !c.service) continue;
    const check = one<{ status: "same" | "newer" | "unknown" | "skipped"; remote_digest: string | null }>("SELECT status, remote_digest FROM app_image_checks WHERE ref = ? AND image_id = ?", img.ref, img.imageId);
    const remoteDigest = check?.remote_digest ?? null;
    const decision = decideAppAuto({
      ...base,
      running: true,
      ref: img.ref,
      check: check ? { status: check.status, remoteDigest } : null,
      failures: remoteDigest ? failuresOnto(app.id, img.ref, remoteDigest) : 0,
    });
    services.push({ container: c.name, service: c.service, image: img, decision, remoteDigest });
  }
  return { excluded, running, services };
}

const otherWork = () => !!activeRun() || imageUpdateRunning();

/** Called from the updates job, after Quark's turn and before Gluon's own update. */
export async function updateApps(opts: { install?: boolean } = {}) {
  const settings = getSetting("updates");
  if (opts.install === false || new Date().getHours() !== settings.hour) return;
  if (!settings.apps && !anyAlways()) return;
  if (activeRun()) return;
  await exclusively(async () => {
    ensureNotifyTables();
    // The daily registry check, for tags it hasn't looked at in a day.
    await checkAppImages({ max: 40 });
    const images = await runningImages();
    for (const app of await listApps()) {
      const target = toImageApp(app);
      if (!target) continue;
      const at = { now: now(), hour: new Date().getHours() };
      // Checked again per app: the hour can end, or a person can start something, while one updates.
      const { services } = plan(app, images, at, !!activeRun());
      for (const s of services) {
        if (s.decision.kind !== "install" || !s.remoteDigest) continue;
        await runImageUpdate(target, { container: s.container, service: s.service, ref: s.image.ref, imageId: s.image.imageId }, s.remoteDigest, flavor).catch((e) =>
          systemEvent({ action: "app.update", target: app.id, summary: `${app.name}'s automatic update stopped: ${(e as Error).message}`, outcome: "failed" }),
        );
        // One service per app per run: the next waits a day, so a broken image can't take the app down twice in one night.
        break;
      }
    }
  });
}

const UNAVAILABLE: Record<AppExclusion, string> = {
  self: "Gluon updates itself from Settings.",
  proxy: "Gluon's own proxy isn't updated on its own.",
  chat: "It updates with Gluon's automatic updates.",
  store: "Its app store updates it.",
  copy: "Old copies aren't updated.",
  not_compose: "Only Compose apps update on their own.",
};

/** For the app's page: its choice, how its last automatic update went, and why it isn't updating now. */
export async function appAutoStatus(appId: string): Promise<AppAutoStatus | null> {
  const app = await getApp(appId);
  if (!app) return null;
  ensureNotifyTables();
  const settings = getSetting("updates");
  const images = await runningImages().catch(() => [] as RunningImage[]);
  const p = plan(app, images, { now: now(), hour: new Date().getHours() }, otherWork());
  const last = one<{ started_at: number; finished_at: number | null; outcome: "ok" | "failed" | "interrupted" | "running"; message: string | null }>(
    "SELECT started_at, finished_at, outcome, message FROM image_updates WHERE app_id = ? AND NOT (outcome = 'ok' AND new_image IS NULL) ORDER BY started_at DESC LIMIT 1",
    appId,
  );
  const decisions = p.services.map((s) => s.decision);
  const skipped = (why: string) => decisions.length > 0 && decisions.every((d) => d.kind === "skip" && d.why === why);
  const waiting = p.excluded
    ? null
    : decisions.some((d) => d.kind === "ask")
      ? "The newest version failed twice, so it waits for you. Update it from the menu when you're ready."
      : !p.running && (settings.apps || appMode(appId) === "always") && appMode(appId) !== "never"
        ? "Stopped apps aren't updated."
        : skipped("pinned")
          ? "Its image names an exact build, so there's nothing newer to follow."
          : skipped("built")
            ? "Its image was built here, so there's nothing to download."
            : null;
  return {
    mode: appMode(appId),
    serverOn: settings.apps,
    unavailable: p.excluded ? UNAVAILABLE[p.excluded] : null,
    last: last ? { at: last.finished_at ?? last.started_at, outcome: last.outcome, message: last.message } : null,
    waiting,
  };
}
