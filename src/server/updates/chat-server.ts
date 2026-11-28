import "server-only";
import { all, now, one } from "../db";
import { chatApps } from "../chat/backend";
import { quarkCtl } from "../chat/quark";
import { getSetting } from "../settings";
import { systemEvent } from "../audit";
import { QUARK_IMAGE_RE } from "@/lib/service-kind";
import { runningImages } from "./apps";
import { decideImageAuto } from "./policy";
import { exclusively, inspect, recoverImageUpdates, registerFlavor, runImageUpdate, VERIFY_MS, type Flavor } from "./image-update";

export { splitRef } from "./image-update";

/**
 * Quark is the chat server Gluon installs and runs, from a moving tag (ghcr.io/slukedev/quark:edge),
 * so it follows Gluon's own automatic updates. Its state is copied while it is stopped (chat-data.ts)
 * and the update is kept only if Quark answers its console on the new image; otherwise the state and
 * the image both go back.
 */

/** Running `image`, healthy by Docker's own check if it has one, and Quark answers its console. */
async function answers(container: string, image: string, waitMs = VERIFY_MS): Promise<boolean> {
  const end = Date.now() + waitMs;
  for (;;) {
    const info = await inspect(container);
    const health = info?.State.Health?.Status;
    if (info?.State.Running && info.Image === image && health !== "unhealthy" && health !== "starting") {
      try {
        await quarkCtl({ id: info.Id }, "status", {}, 8000);
        return true;
      } catch {
        /* still starting */
      }
    }
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 3000));
  }
}

const quark: Flavor = {
  kind: "chat",
  snapshot: true,
  verify: answers,
  verifyWords: "two minutes",
  maxFailures: 1,
  async findApp(appId) {
    const app = (await chatApps().catch(() => [])).find((x) => x.app.id === appId)?.app;
    return app?.configFile ? { id: app.id, name: app.name, configFile: app.configFile } : null;
  },
};
registerFlavor(quark);

/** Called from the updates job; never while Gluon itself is updating. */
export async function updateChatServers(opts: { install?: boolean } = {}) {
  await exclusively(async () => {
    const settings = getSetting("updates");
    const quarks = (await chatApps({ running: true })).filter(({ app, kind }) => kind === "quark" && !!app.configFile && !app.umbrel && !app.self);
    if (!quarks.length) return;
    const images = await runningImages();
    for (const { app } of quarks) {
      const ctr = app.containers.find((x) => x.state === "running" && !!x.service && images.some((i) => i.container === x.name && QUARK_IMAGE_RE.test(i.ref)));
      const img = ctr && images.find((i) => i.container === ctr.name);
      if (!ctr?.service || !img) continue;
      const check = one<{ status: "same" | "newer" | "unknown" | "skipped"; remote_digest: string | null }>(
        "SELECT status, remote_digest FROM app_image_checks WHERE ref = ? AND image_id = ?",
        img.ref,
        img.imageId,
      );
      const decision = decideImageAuto({
        auto: settings.auto,
        windowHour: settings.hour,
        hour: new Date().getHours(),
        now: now(),
        check: check ? { status: check.status, remoteDigest: check.remote_digest } : null,
        lastAttemptAt: one<{ t: number | null }>("SELECT MAX(started_at) AS t FROM image_updates WHERE app_id = ?", app.id)?.t ?? 0,
        failedDigests: all<{ d: string }>("SELECT remote_digest AS d FROM image_updates WHERE app_id = ? AND outcome = 'failed' AND remote_digest IS NOT NULL", app.id).map((r) => r.d),
      });
      if (decision === "install" && opts.install !== false) {
        await runImageUpdate(
          { id: app.id, name: app.name, configFile: app.configFile! },
          { container: ctr.name, service: ctr.service, ref: img.ref, imageId: img.imageId },
          check!.remote_digest!,
          quark,
        ).catch((e) => systemEvent({ action: "app.update", target: app.id, summary: `${app.name}'s automatic update stopped: ${(e as Error).message}`, outcome: "failed" }));
      }
    }
  });
}

/** Finishes every image update a restart cut short, Quark's and other apps' alike. */
export const recoverChatServerUpdates = recoverImageUpdates;
