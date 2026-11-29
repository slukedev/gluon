import { portText, type NeedStateT } from "@/lib/router-types";
import type { ManagedName } from "@/lib/cloudflare-types";
import type { FindingInput } from "../findings";

/** Pure: a chat server's router and Cloudflare checks turned into findings. */

export const PORTS_KIND = "chat.ports";
export const PROXY_KIND = "chat.proxy";
export const portsFindingId = (group: string) => `${PORTS_KIND}:${group}`;
export const proxyFindingId = (name: string) => `${PROXY_KIND}:${name}`;

export interface PortsVerdictInput {
  /** The chat app, or the chat domain for a chat server Gluon didn't install. */
  group: string;
  appId: string | null;
  domain: string;
  /** Quark, Prosody, or "the chat server". */
  server: string;
  model: string | null;
  needs: Pick<NeedStateT, "need" | "status" | "device">[];
}

const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

export function portsFinding(v: PortsVerdictInput): FindingInput | null {
  const missing = v.needs.filter((n) => n.status === "missing");
  const elsewhere = v.needs.filter((n) => n.status === "elsewhere");
  if (!missing.length && !elsewhere.length) return null;
  const signIn = [...missing, ...elsewhere].some((n) => n.need.key.startsWith("chat-c2s"));
  const router = v.model ? `your ${v.model}` : "your router";
  const parts = [
    missing.length ? `${router.charAt(0).toUpperCase()}${router.slice(1)} doesn't forward ${list(missing.map((n) => portText(n.need)))}.` : null,
    ...elsewhere.map((n) => `${portText(n.need)} goes to ${n.device ?? "another device"}, not this server.`),
  ].filter(Boolean);
  const fix = missing.length > 0 && v.appId;
  return {
    id: portsFindingId(v.group),
    kind: PORTS_KIND,
    severity: signIn ? "fault" : "attention",
    subject: v.appId ?? v.domain,
    title: signIn ? `Chat apps outside your home can't reach ${v.domain}` : `Part of ${v.server} at ${v.domain} is blocked by the router`,
    cause: `${parts.join(" ")}${fix ? " Gluon can forward them to this server." : elsewhere.length ? " Change it under NAT/Gaming on the router if it should come here." : ""}`,
    detail: { domain: v.domain, app: v.appId, ports: [...missing, ...elsewhere].map((n) => ({ key: n.need.key, ports: portText(n.need), status: n.status, device: n.device })) },
    remedy: fix
      ? { action: "chat.ports.fix", label: missing.length === 1 ? "Forward the port" : `Forward ${missing.length} ports`, params: { app: v.appId } }
      : { action: "", label: "Open the router page", href: "/network/router" },
  };
}

export interface ProxyVerdictInput {
  name: string;
  /** The chat domain it belongs to (the same name, or the domain whose call relay this is). */
  domain: string;
  relay: boolean;
  appId: string | null;
  /**
   * conflict: Cloudflare holds the name and someone else's proxied records are there. deferred:
   * cloudflare-ddns writes it, proxied. dns: Gluon doesn't hold the name and public DNS answers
   * with Cloudflare's addresses.
   */
  via: "conflict" | "deferred" | "dns";
  /** Gluon has a Cloudflare connection (for another domain, when via is dns). */
  connected?: boolean;
}

export function proxyFinding(v: ProxyVerdictInput): FindingInput {
  const what = v.relay ? `Calls on ${v.domain} use ${v.name}` : `Chat apps sign in to ${v.name}`;
  const ask =
    v.via === "conflict"
      ? `A proxied record Gluon didn't make is there. Gluon can replace it with a DNS-only one pointing at this network.`
      : v.via === "deferred"
        ? `cloudflare-ddns keeps it proxied. Mark ${v.name} as not proxied in its settings, or stop cloudflare-ddns and Gluon takes it over.`
        : `Turn off the proxy for ${v.name} in Cloudflare's DNS settings (a grey cloud, DNS only)${v.connected ? "." : ", or connect Cloudflare in Settings, Integrations and Gluon keeps it that way."}`;
  return {
    id: proxyFindingId(v.name),
    kind: PROXY_KIND,
    severity: v.relay ? "attention" : "fault",
    subject: v.appId ?? v.domain,
    title: `${v.name} goes through Cloudflare's proxy`,
    cause: `${what}, and Cloudflare's proxy only carries web traffic. ${ask}`,
    detail: { name: v.name, domain: v.domain, via: v.via },
    remedy:
      v.via === "conflict"
        ? {
            action: "chat.proxy.fix",
            label: "Make it DNS-only",
            params: { name: v.name },
            confirm: { title: `Replace the records for ${v.name}?`, consequences: [`Gluon removes the proxied records at ${v.name} and adds DNS-only ones pointing at this network.`, "Gluon keeps them up to date from then on, as it does for your other addresses."] },
          }
        : { action: "", label: v.via === "dns" ? "Open Cloudflare settings" : "Open Integrations", href: "/settings/integrations#cloudflare" },
  };
}

/**
 * How a chat name ends up proxied, if it does. With Cloudflare holding the name, its last pass says
 * (Gluon's own records for chat are always DNS-only); otherwise public DNS does. "unknown": neither
 * has answered, so an open finding stays as it is.
 */
export function proxyVia(name: string, cf: { holds: boolean; names: Pick<ManagedName, "name" | "state" | "have">[] | null }, dnsProxied: boolean | null): ProxyVerdictInput["via"] | "unknown" | null {
  if (cf.holds) {
    if (!cf.names) return "unknown";
    const n = cf.names.find((x) => x.name === name);
    if (!n || !n.have.some((h) => h.proxied)) return null;
    return n.state === "conflict" ? "conflict" : n.state === "deferred" ? "deferred" : null;
  }
  return dnsProxied === null ? "unknown" : dnsProxied ? "dns" : null;
}
