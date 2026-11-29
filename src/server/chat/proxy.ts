import "server-only";
import { docker } from "../docker/client";
import { AppError } from "../errors";
import { CADDY_CONTAINER } from "../network/caddy-certs";
import { CADDY_HOST, CADDY_HTTP_PORT, CADDY_PORT } from "../network/probes";
import { httpsMode, type SubdomainRoute } from "../caddy/routes";
import { pickCaddyNetwork, type CaddyNet, type NetworkEntry } from "./proxy-net";
import { sameList, trustedProxiesIn, withTrustedProxies } from "./quark-toml";
import { quarkCtl } from "./quark";
import { probeWebChat, type WebChatResult } from "./web-probe";

type G = typeof globalThis & { __gluonCaddyNet?: { at: number; value: CaddyNet | null; id: string | null } };
const g = globalThis as G;

/** Caddy's network and its addresses there, read from Docker at most once a minute. */
export async function caddyNetwork(maxAgeMs = 60_000): Promise<CaddyNet | null> {
  const hit = g.__gluonCaddyNet;
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.value;
  let value: CaddyNet | null = null;
  let id: string | null = hit?.id ?? null;
  try {
    const info = await docker().getContainer(CADDY_CONTAINER).inspect();
    value = pickCaddyNetwork(info.NetworkSettings?.Networks as Record<string, NetworkEntry> | undefined);
    id = info.Id ?? null;
  } catch {
    value = hit?.value ?? null;
  }
  g.__gluonCaddyNet = { at: Date.now(), value, id };
  return value;
}

/** Caddy's container as Gluon last saw it, for telling its Docker events apart. */
export const caddyRef = () => ({ name: CADDY_CONTAINER, id: g.__gluonCaddyNet?.id ?? null });

export async function containerNetworks(id: string): Promise<Record<string, NetworkEntry>> {
  const info = await docker().getContainer(id).inspect();
  return (info.NetworkSettings?.Networks ?? {}) as Record<string, NetworkEntry>;
}

/**
 * Sets `[http] trusted_proxies` in quark.toml through Quark itself, which checks the file and
 * applies it to new connections straight away. Returns the text from before, or null when nothing
 * needed changing.
 */
export async function applyTrustedProxies(t: { id: string }, list: string[]): Promise<string | null> {
  const { text } = await quarkCtl<{ file: string; text: string }>(t, "config.get");
  if (sameList(trustedProxiesIn(text), list)) return null;
  const next = withTrustedProxies(text, list);
  if (next === null) throw new AppError("quark_config", "Quark's config sets http as an inline table, so Gluon can't add trusted_proxies to it. Move it to an [http] section.", 409);
  const check = await quarkCtl<{ ok: boolean; line: number | null; message: string }>(t, "config.check", { text: next }, 30_000);
  if (!check.ok) throw new AppError("quark_config", `Quark didn't accept trusted_proxies${check.line ? ` on line ${check.line}` : ""}: ${check.message}`, 409);
  await quarkCtl<{ ok: true }>(t, "config.set", { text: next.endsWith("\n") ? next : `${next}\n` }, 30_000);
  return text;
}

export const restoreQuarkConfig = (t: { id: string }, text: string) => quarkCtl<{ ok: true }>(t, "config.set", { text }, 30_000);

/** Web chat on a chat route, as a browser reaches it through Caddy. */
export function webChatThroughCaddy(r: SubdomainRoute, timeoutMs = 8000): Promise<WebChatResult> {
  const plain = httpsMode(r) === "http";
  return probeWebChat({ domain: r.host, host: CADDY_HOST, port: plain ? CADDY_HTTP_PORT : CADDY_PORT, plain, timeoutMs });
}
