import "server-only";
import os from "node:os";
import { z } from "zod";
import { one, run } from "./db";
import { normalizeChannel } from "@/lib/updates-types";

/** Each key has a default so reads never fail. */
const schemas = {
  /** Gluon shares the host's network, so it sees the machine's own hostname. */
  serverName: z.string().min(1).max(40).default(() => (os.hostname().split(".")[0] || "server").slice(0, 40)),
  /** The public name Gluon is reached at from outside (e.g. gluon.example.com), or "" for none. */
  publicHost: z.string().max(253).default(""),
  baseDomain: z.string().max(253).default(""),
  homeNetworks: z.array(z.string().max(64)).max(32).default([]),
  /** Older on/off switch for admins away from home; read only when mfaPolicy hasn't been set. */
  requireMfaAway: z.boolean().default(true),
  /** Who needs two-step sign-in, and where. null on servers that haven't chosen: follows requireMfaAway. */
  mfaPolicy: z.enum(["off", "admins-away", "admins", "everyone-away", "everyone"]).nullable().default(null),
  passwordPolicy: z
    .object({
      minLength: z.number().int().min(4).max(64),
      notUsername: z.boolean(),
      lettersAndNumbers: z.boolean(),
    })
    .default({ minLength: 8, notUsername: true, lettersAndNumbers: false }),
  sessionDays: z.number().int().min(1).max(90).default(30),
  /** Days of inactivity before a session used from outside home has to sign in again (≤ sessionDays). */
  awaySessionDays: z.number().int().min(1).max(90).default(7),
  householdCanSeeStatus: z.boolean().default(true),
  memberDefaultRoots: z.array(z.string()).default([]),
  weatherLocation: z
    .object({ name: z.string(), lat: z.number(), lon: z.number() })
    .nullable()
    .default(null),
  digest: z.object({ enabled: z.boolean(), hour: z.number().int().min(0).max(23) }).default({ enabled: false, hour: 9 }),
  thresholds: z
    .object({
      diskAttention: z.number().min(50).max(99),
      diskFault: z.number().min(50).max(100),
      tempAttention: z.number().min(40).max(110),
      certDays: z.number().int().min(1).max(60),
      memoryAttention: z.number().min(50).max(100),
    })
    .default({ diskAttention: 85, diskFault: 95, tempAttention: 80, certDays: 14, memoryAttention: 92 }),
  /**
   * Tokens are sealed with the server key; `adopted` are names whose existing records the admin
   * handed to Gluon.
   */
  cloudflare: z
    .object({
      token: z.string(),
      tokenHint: z.string().nullable(),
      /** The domain that holds the base domain. */
      zone: z.object({ id: z.string(), name: z.string(), accountId: z.string(), accountName: z.string() }),
      /** Every domain the token can see; addresses in any of them get their records from Gluon. */
      zones: z.array(z.object({ id: z.string(), name: z.string(), accountId: z.string(), accountName: z.string() })).max(500).default([]),
      /** Domains Gluon has written records in, so it looks there for its own records to remove. */
      touched: z.array(z.string()).max(500).default([]),
      connectedAt: z.number(),
      ipv6: z.boolean().default(false),
      /** Web addresses go through Cloudflare's proxy, unless marked direct. */
      proxied: z.boolean().default(true),
      adopted: z.array(z.string().max(253)).max(500).default([]),
      /** Names kept pointed here beyond the addresses, like the ones an older updater kept. */
      kept: z.array(z.object({ name: z.string().max(253), proxied: z.boolean().default(false) })).max(200).default([]),
    })
    .nullable()
    .default(null),
  /** Which home server OS Gluon works alongside: where apps are installed, updated and removed. */
  platform: z.enum(["auto", "umbrel", "casaos", "none"]).default("auto"),
  setupDone: z.boolean().default(false),
  /** Older copies stored the channel as "releases" / "main"; those still read. */
  updates: z
    .object({
      auto: z.boolean(),
      channel: z.preprocess(normalizeChannel, z.enum(["stable", "nightly"])),
      hour: z.number().int().min(0).max(23),
      method: z.enum(["github", "umbrel", "casaos"]),
      nightlyTiming: z.enum(["asap", "hour"]).default("hour"),
      apps: z.boolean().default(false),
      system: z.boolean().default(false),
      reboot: z.boolean().default(false),
    })
    .default({ auto: false, channel: "stable", hour: 4, method: "github", nightlyTiming: "hour", apps: false, system: false, reboot: false }),
} as const;

export type SettingKey = keyof typeof schemas;
export type SettingValue<K extends SettingKey> = z.infer<(typeof schemas)[K]>;

export function getSetting<K extends SettingKey>(key: K): SettingValue<K> {
  const row = one<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
  const schema = schemas[key] as unknown as z.ZodType<SettingValue<K>>;
  if (!row) return schema.parse(undefined);
  const parsed = schema.safeParse(JSON.parse(row.value));
  return parsed.success ? parsed.data : schema.parse(undefined);
}

export function setSetting<K extends SettingKey>(key: K, value: SettingValue<K>) {
  const schema = schemas[key] as unknown as z.ZodType<SettingValue<K>>;
  const v = schema.parse(value);
  run(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    key,
    JSON.stringify(v),
  );
  return v;
}

export function settingSchema<K extends SettingKey>(key: K) {
  return schemas[key];
}

/** Where links in notifications and invites point: the public name, else this server on the LAN. */
export function publicBaseUrl(): string {
  const host = getSetting("publicHost").trim();
  if (host) return `https://${host}`;
  return `http://${os.hostname()}:${process.env.PORT ?? "8130"}`;
}
