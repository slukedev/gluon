import "server-only";
import { all, now, one, run } from "../db";
import { docker } from "../docker/client";
import { invalidateApps } from "../docker/apps";
import { host } from "../host/exec";
import { lockApps } from "../apps/lock";
import { systemEvent } from "../audit";
import { raise, resolve } from "../findings";
import { publish } from "../events";
import { id as newId } from "../crypto";
import { restoreSnapshot, SnapshotTooBig, takeSnapshot } from "./chat-data";

/**
 * Moves one compose service onto the newer image its tag points at: pull, recreate only that
 * service, and keep it only if it comes up on the new image. Otherwise the tag goes back to the
 * image that was running and the service is recreated on it. Each step is recorded first, so a
 * restart of Gluon halfway through finishes or undoes the job on the next start.
 *
 * Quark (chat-server.ts) also copies its state before the swap and puts it back on the way back.
 * Other apps (app-updates.ts) get their image back but not data a newer version migrated.
 */

export type ImageUpdateKind = "chat" | "app";

export interface ImageUpdateRow {
  id: string;
  kind: ImageUpdateKind;
  app_id: string;
  container: string;
  service: string;
  ref: string;
  prev_image: string;
  new_image: string | null;
  remote_digest: string | null;
  snapshot: string | null;
  started_at: number;
  outcome: "running" | "ok" | "failed" | "interrupted";
}

export interface ImageApp {
  id: string;
  name: string;
  configFile: string;
}

export interface Flavor {
  kind: ImageUpdateKind;
  /** Copy the app's state while it is stopped, and put it back if the update goes back. */
  snapshot: boolean;
  /** Running `image` and answering, within `waitMs`. */
  verify(container: string, image: string, waitMs: number): Promise<boolean>;
  /** How long `verify` waits after the swap, said in words for the person ("two minutes"). */
  verifyWords: string;
  /** Failed automatic updates onto one image before it waits for a person. */
  maxFailures: number;
  findApp(appId: string): Promise<ImageApp | null>;
}

type G = typeof globalThis & { __gluonImageUpdating?: boolean; __gluonImageFlavors?: Map<ImageUpdateKind, Flavor> };
const g = globalThis as G;
const flavors = (g.__gluonImageFlavors ??= new Map());

export const VERIFY_MS = 120_000;

export function registerFlavor(f: Flavor) {
  flavors.set(f.kind, f);
}

/** "ghcr.io/slukedev/quark:edge" → repo and tag; a port in the registry is not a tag. */
export function splitRef(ref: string): { repo: string; tag: string } {
  const slash = ref.lastIndexOf("/");
  const colon = ref.lastIndexOf(":");
  return colon > slash ? { repo: ref.slice(0, colon), tag: ref.slice(colon + 1) } : { repo: ref, tag: "latest" };
}

const composeArgs = (project: string, configFile: string, ...rest: string[]) => ["compose", "-p", project, ...configFile.split(",").flatMap((f) => ["-f", f]), ...rest];

export async function inspect(container: string) {
  try {
    return await docker().getContainer(container).inspect();
  } catch {
    return null;
  }
}

async function retag(image: string, ref: string) {
  const { repo, tag } = splitRef(ref);
  await docker().getImage(image).tag({ repo, tag });
}

function finish(r: Pick<ImageUpdateRow, "id">, outcome: ImageUpdateRow["outcome"], message: string) {
  run("UPDATE image_updates SET outcome = ?, message = ?, finished_at = ? WHERE id = ?", outcome, message, now(), r.id);
}

const stopService = (project: string, configFile: string, service: string) => host("docker", composeArgs(project, configFile, "stop", "-t", "30", service), { timeoutMs: 2 * 60_000 });
const upService = (project: string, configFile: string, service: string, recreate = false) =>
  host("docker", composeArgs(project, configFile, "up", "-d", "--no-build", "--no-deps", ...(recreate ? ["--force-recreate"] : []), service), { timeoutMs: 5 * 60_000 });

/** True while Gluon, Quark or an app is mid-update, its check included. */
export function imageUpdateRunning(): boolean {
  return !!g.__gluonImageUpdating || !!one("SELECT id FROM image_updates WHERE outcome = 'running'");
}

/** Runs `fn` as the only image update; false when another one (or Gluon's own) is going. */
export async function exclusively(fn: () => Promise<void>): Promise<boolean> {
  if (g.__gluonImageUpdating) return false;
  if (one("SELECT id FROM self_updates WHERE outcome = 'running'") || one("SELECT id FROM image_updates WHERE outcome = 'running'")) return false;
  g.__gluonImageUpdating = true;
  try {
    await fn();
    return true;
  } finally {
    g.__gluonImageUpdating = false;
  }
}

/** Failed automatic updates of this app's tag onto this registry image. */
export function failuresOnto(appId: string, ref: string, remoteDigest: string): number {
  return one<{ n: number }>("SELECT COUNT(*) AS n FROM image_updates WHERE app_id = ? AND ref = ? AND remote_digest = ? AND outcome = 'failed'", appId, ref, remoteDigest)?.n ?? 0;
}

export function lastAttemptAt(appId: string): number {
  return one<{ t: number | null }>("SELECT MAX(started_at) AS t FROM image_updates WHERE app_id = ?", appId)?.t ?? 0;
}

/** Puts the state (Quark) and the image that were there before back, and recreates the service on them. */
async function goBack(r: ImageUpdateRow, app: ImageApp, flavor: Flavor): Promise<boolean> {
  let restored = true;
  if (r.snapshot) {
    await stopService(app.id, app.configFile, r.service).catch(() => undefined);
    try {
      restoreSnapshot(r.snapshot);
    } catch (e) {
      restored = false;
      console.error(`[gluon] couldn't put ${r.app_id}'s data back from ${r.snapshot}`, e);
    }
  }
  await retag(r.prev_image, r.ref);
  await upService(app.id, app.configFile, r.service, true).catch(() => undefined);
  invalidateApps();
  return (await flavor.verify(r.container, r.prev_image, VERIFY_MS)) && restored;
}

function failed(app: Pick<ImageApp, "id" | "name">, cause: string) {
  raise({
    id: `image-update:${app.id}`,
    kind: "image-update",
    severity: "attention",
    subject: app.id,
    title: `${app.name} couldn't update on its own`,
    cause,
    remedy: { action: "", label: `Open ${app.name}`, href: `/apps/${encodeURIComponent(app.id)}` },
  });
}

export async function runImageUpdate(app: ImageApp, c: { container: string; service: string; ref: string; imageId: string }, remoteDigest: string, flavor: Flavor) {
  // Refused while a person moves or updates the app.
  const lock = lockApps([app.id], `${app.name} is updating`);
  const row: ImageUpdateRow = {
    id: newId(),
    kind: flavor.kind,
    app_id: app.id,
    container: c.container,
    service: c.service,
    ref: c.ref,
    prev_image: c.imageId,
    new_image: null,
    remote_digest: remoteDigest,
    snapshot: null,
    started_at: now(),
    outcome: "running",
  };
  run(
    "INSERT INTO image_updates (id, kind, app_id, container, service, ref, prev_image, remote_digest, started_at, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running')",
    row.id,
    row.kind,
    row.app_id,
    row.container,
    row.service,
    row.ref,
    row.prev_image,
    row.remote_digest,
    row.started_at,
  );
  systemEvent({ action: "app.update", target: app.id, summary: `Started an automatic update of ${app.name}` });

  try {
    try {
      await host("docker", composeArgs(app.id, app.configFile, "pull", c.service), { timeoutMs: 15 * 60_000 });
    } catch {
      // The tag may have moved before the pull broke off.
      await retag(c.imageId, c.ref).catch(() => undefined);
      finish(row, "interrupted", "Couldn't download the new image. Nothing was changed.");
      systemEvent({ action: "app.update", target: app.id, summary: `Couldn't download a newer ${app.name}; it carries on as it was`, outcome: "failed" });
      return;
    }
    const pulled = (await docker().getImage(c.ref).inspect()).Id;
    if (pulled === c.imageId) {
      finish(row, "ok", "Already on the newest image.");
      return;
    }
    row.new_image = pulled;
    run("UPDATE image_updates SET new_image = ? WHERE id = ?", pulled, row.id);

    if (flavor.snapshot) {
      // Stopped for the copy, so its database files are consistent with each other.
      const mounts = ((await inspect(c.container))?.Mounts ?? []).map((m) => ({ source: m.Source, destination: m.Destination }));
      try {
        await stopService(app.id, app.configFile, c.service);
        row.snapshot = takeSnapshot(app.id, row.id, mounts);
        run("UPDATE image_updates SET snapshot = ? WHERE id = ?", row.snapshot, row.id);
      } catch (e) {
        await retag(c.imageId, c.ref).catch(() => undefined);
        await upService(app.id, app.configFile, c.service).catch(() => undefined);
        if (e instanceof SnapshotTooBig) {
          // Every day would end the same way; the next image gets a fresh try.
          finish(row, "failed", `Its data (${e.message}) is too large to copy before updating.`);
          failed(app, `Gluon copies ${app.name}'s data before updating it, so it can go back, and that data is too large (${e.message}). Update it from its page.`);
        } else {
          finish(row, "interrupted", "Couldn't copy its data first, so nothing was changed.");
        }
        systemEvent({ action: "app.update", target: app.id, summary: `Didn't update ${app.name}: couldn't copy its data first`, outcome: "failed" });
        return;
      }
    }

    const up = await upService(app.id, app.configFile, c.service)
      .then(() => true)
      .catch(() => false);
    invalidateApps();
    if (up && (await flavor.verify(c.container, pulled, VERIFY_MS))) {
      finish(row, "ok", `${app.name} is running the new image.`);
      resolve(`image-update:${app.id}`, `${app.name} updated`);
      systemEvent({ action: "app.update", target: app.id, summary: `Updated ${app.name} automatically` });
      // Nothing goes back to it now; a container still using it keeps it.
      await docker()
        .getImage(c.imageId)
        .remove()
        .catch(() => undefined);
      return;
    }
    const back = await goBack(row, app, flavor);
    finish(row, "failed", back ? "The new image didn't start, so it went back to the one it had." : "The new image didn't start, and the one it had hasn't come back yet.");
    const last = failuresOnto(app.id, c.ref, remoteDigest) >= flavor.maxFailures;
    failed(
      app,
      back
        ? `The new version didn't answer within ${flavor.verifyWords}, so ${app.name} went back to the version it had. ${last ? "Gluon won't install that version again on its own." : "Gluon tries it once more tomorrow."}`
        : `The new version didn't answer, and the version it had hasn't come back yet. Restart ${app.name} from its page.`,
    );
    systemEvent({ action: "app.update", target: app.id, summary: back ? `${app.name}'s automatic update didn't start, so it went back` : `${app.name}'s automatic update didn't start`, outcome: "failed" });
  } finally {
    lock.release();
    invalidateApps();
    publish("apps.changed", { id: app.id });
  }
}

/** An update a restart cut short: keep the new image if the app answers on it, otherwise go back. */
async function recover() {
  for (const r of all<ImageUpdateRow>("SELECT * FROM image_updates WHERE outcome = 'running'")) {
    const flavor = flavors.get(r.kind);
    if (!flavor) continue;
    const app = await flavor.findApp(r.app_id).catch(() => null);
    if (r.new_image && (await flavor.verify(r.container, r.new_image, 30_000))) {
      finish(r, "ok", "The new image was running after Gluon restarted.");
      continue;
    }
    if (!app?.configFile) {
      await retag(r.prev_image, r.ref).catch(() => undefined);
      finish(r, "interrupted", "Gluon restarted during the update.");
      continue;
    }
    const info = await inspect(r.container);
    if (info?.Image === r.prev_image) {
      // Stopped before the swap: the old container never went away, and its data was only read. It
      // may still be stopped from the copy.
      await retag(r.prev_image, r.ref).catch(() => undefined);
      if (!info.State.Running) await upService(app.id, app.configFile, r.service).catch(() => undefined);
      finish(r, "interrupted", "Gluon restarted before the new image was used.");
      continue;
    }
    const back = await goBack(r, app, flavor).catch(() => false);
    finish(r, back ? "interrupted" : "failed", back ? "Gluon restarted during the update, so it went back to the image it had." : "Gluon restarted during the update and the image it had hasn't come back yet.");
    if (!back) failed(app, `Gluon restarted while it was updating ${app.name}, and ${app.name} hasn't come back. Restart it from its page.`);
  }
}

export async function recoverImageUpdates() {
  if (g.__gluonImageUpdating) return;
  g.__gluonImageUpdating = true;
  try {
    await recover();
  } catch (e) {
    console.error("[gluon] finishing an interrupted image update failed", e);
  } finally {
    g.__gluonImageUpdating = false;
  }
}
