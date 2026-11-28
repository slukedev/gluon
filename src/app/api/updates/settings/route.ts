import { z } from "zod";
import { route } from "@/server/api";
import { audit } from "@/server/audit";
import { getSetting, setSetting } from "@/server/settings";
import { forgetCheck, reconsider, status } from "@/server/updates";
import { CHANNEL_NAME, normalizeChannel } from "@/lib/updates-types";

const body = z.object({
  auto: z.boolean(),
  /** "stable" | "nightly" ("releases" / "main" from older pages still accepted). */
  channel: z.preprocess(normalizeChannel, z.enum(["stable", "nightly"])),
  hour: z.number().int().min(0).max(23),
  method: z.enum(["github", "umbrel", "casaos"]),
  nightlyTiming: z.enum(["asap", "hour"]).default("hour"),
  /** Left out by older pages, which keep what's saved. */
  apps: z.boolean().optional(),
  system: z.boolean().optional(),
  reboot: z.boolean().optional(),
});

const SWITCHES = [
  ["auto", "automatic updates"],
  ["apps", "automatic app updates"],
  ["system", "automatic system updates"],
  ["reboot", "restarting when updates need it"],
] as const;

/** Automatic updates install code from the internet as root, so changing any of this asks for the password again. */
export const PUT = route({ auth: "admin", body, recent: true }, async ({ user, body, ip, zone }) => {
  const before = getSetting("updates");
  const after = setSetting("updates", { ...before, ...Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)) });
  const switched = after.channel !== before.channel;
  if (switched) forgetCheck();

  const said: string[] = [];
  if (switched) said.push(`Switched Gluon updates to ${CHANNEL_NAME[after.channel]}`);
  for (const [key, what] of SWITCHES) if (after[key] !== before[key]) said.push(`${after[key] ? "Turned on" : "Turned off"} ${what}`);
  if (!said.length) said.push("Changed how Gluon updates");
  audit(user, { action: switched ? "gluon.update.channel" : "gluon.update.settings", target: "gluon", summary: said.join("; "), detail: { before, after } }, { ip, zone });

  const fresh = await status(switched);
  if (switched) reconsider();
  return fresh;
});
