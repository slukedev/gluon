import { z } from "zod";
import { param } from "@/app/api/docker/params";
import { route } from "@/server/api";
import { audit } from "@/server/audit";
import { notFound } from "@/server/errors";
import { appAutoStatus, appMode, setAppMode } from "@/server/updates/app-updates";

const SAID = { follow: (id: string) => `Set automatic updates for ${id} to follow Settings`, always: (id: string) => `Turned on automatic updates for ${id}`, never: (id: string) => `Turned off automatic updates for ${id}` };

export const GET = route({ auth: "admin" }, async ({ params }) => {
  const s = await appAutoStatus(param(params.id));
  if (!s) throw notFound("That app");
  return s;
});

const body = z.object({ mode: z.enum(["follow", "always", "never"]) });

/** Automatic updates install new code on their own, so changing this asks for the password again, like the server's switch. */
export const PUT = route({ auth: "admin", body, recent: true }, async ({ params, body, user, ip, zone }) => {
  const id = param(params.id);
  const before = appMode(id);
  const s = await appAutoStatus(id);
  if (!s) throw notFound("That app");
  if (before !== body.mode) {
    setAppMode(id, body.mode);
    audit(user, { action: "app.settings", target: id, summary: SAID[body.mode](id), detail: { autoUpdate: { before, after: body.mode } } }, { ip, zone });
  }
  return (await appAutoStatus(id)) ?? s;
});
