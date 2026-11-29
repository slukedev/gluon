import { asciiName } from "@/lib/chat-srv";
import { quarkPortsFrom } from "@/lib/chat-ports";
import { chatServerOf } from "@/lib/service-kind";
import type { PortNeed } from "../router/plan";
import { publishedPorts } from "./srv-verdict";
import { RELAY_PORTS, TURN_PORT } from "./turn";

/**
 * Pure: the ports each chat server needs from the internet, from the host ports it really
 * publishes. With SRV records pointing apps at the published port, the public port is that same
 * port, so a moved server (5322 instead of 5222) needs 5322 forwarded, not 5222.
 */

/** Every label is also the router's service name, so each fits SERVICE_NAME_MAX (15). */
export const CHAT_LABELS = { c2s: "Chat sign-in", tls: "Chat over TLS", s2s: "Chat federation", turn: "Call relay", media: "Call media" } as const;
const LABEL_SET = new Set<string>(Object.values(CHAT_LABELS));

/** A service name Gluon gave a chat need ("Chat sign-in", or "Chat sign-in 2" when the first was taken). */
export const chatLabelOf = (service: string): string | null => {
  const base = service.replace(/ \d+$/, "");
  return LABEL_SET.has(base) ? base : null;
};

export interface ChatNeed {
  need: PortNeed;
  /** The chat domain it serves; null for the call relay, which serves every domain of its server. */
  domain: string | null;
  appId: string | null;
}

/** What a chat domain's own settings say, as Gluon last read them. */
export interface HostSeen {
  federation: boolean;
  calls: boolean;
  /** Where chat apps are told to find the call relay. */
  relayHost: string;
}

interface Mapping {
  host: number;
  container: number;
  proto: "tcp" | "udp";
}

export interface ChatAppLike {
  id: string;
  containers: { image: string; state: string; ports: Mapping[] }[];
}

export interface ChatRouteLike {
  type: string;
  enabled?: boolean;
  host?: string;
  app?: string;
  backend?: { port: number };
  xmpp?: { s2s_port: number | null; tls_port?: number | null } | null;
}

export interface ChatNeedsInput {
  routes: ChatRouteLike[];
  /** null: Docker didn't answer, so whether chat servers are still installed isn't known. */
  apps: ChatAppLike[] | null;
  /** What each chat app said about its domains the last time it was asked; undefined when it never answered. */
  seen: (appId: string) => Map<string, HostSeen> | undefined;
}

export interface ChatNeeds {
  needs: ChatNeed[];
  /** Every chat server answered: a need missing from the list really isn't needed. */
  sure: boolean;
  /** The call relay's public name, where it isn't one of the chat domains themselves. */
  turnHosts: { host: string; domain: string; appId: string }[];
}

const COTURN = /(^|\/)coturn(\/|:|$)/i;

export function chatPortNeeds(input: ChatNeedsInput): ChatNeeds {
  const needs: ChatNeed[] = [];
  const turnHosts: ChatNeeds["turnHosts"] = [];
  let sure = input.apps !== null;
  const add = (n: ChatNeed) => {
    if (!needs.some((x) => x.need.key === n.need.key)) needs.push(n);
  };
  const apps = input.apps ?? [];
  const relay = apps.find((a) => a.containers.some((c) => COTURN.test(c.image)));
  const domains = new Set<string>();
  const chatApps = new Map<string, { app: ChatAppLike; kind: "quark" | "prosody"; domains: string[] }>();

  for (const r of input.routes) {
    if (r.type !== "subdomain" || r.enabled === false || !r.xmpp || !r.host || !r.backend) continue;
    const domain = asciiName(r.host);
    if (!domain || domains.has(domain)) continue;
    const app = r.app ? apps.find((a) => a.id === r.app) : undefined;
    // An address whose chat server was uninstalled: nothing listens there any more.
    if (r.app && input.apps && !app) continue;
    domains.add(domain);
    const said = app ? input.seen(app.id) : undefined;
    if (app && !said) sure = false;
    const c = app?.containers.find((x) => chatServerOf(x.image));
    const p = publishedPorts(c?.ports ?? null, { c2s: r.backend.port, tls: r.xmpp.tls_port ?? null, s2s: r.xmpp.s2s_port });
    const one = (key: string, label: string, why: string, port: number) => add({ need: { key: `${key}:${domain}`, label, why, min: port, max: port, hostPort: port, protocol: "tcp" }, domain, appId: app?.id ?? null });
    one("chat-c2s", CHAT_LABELS.c2s, `Chat apps sign in to ${domain}.`, p.c2s);
    if (p.tls !== null) one("chat-tls", CHAT_LABELS.tls, `Chat apps that start with TLS sign in to ${domain}.`, p.tls);
    if (p.s2s !== null && said?.get(domain)?.federation !== false) one("chat-s2s", CHAT_LABELS.s2s, `Other chat servers deliver messages to ${domain}.`, p.s2s);
    if (app && c) {
      const kind = chatServerOf(c.image)!;
      const entry = chatApps.get(app.id) ?? { app, kind, domains: [] };
      entry.domains.push(domain);
      chatApps.set(app.id, entry);
    }
  }

  for (const { app, kind, domains: served } of chatApps.values()) {
    const seen = input.seen(app.id);
    if (!seen) continue;
    const on = served.map((d) => ({ domain: d, host: seen.get(d) })).filter((x) => x.host?.calls);
    if (!on.length) continue;
    let turn: number, min: number, max: number, key: string;
    if (kind === "quark") {
      const q = quarkPortsFrom(app.containers.flatMap((c) => (chatServerOf(c.image) === "quark" ? c.ports : [])));
      [turn, min, max, key] = [q.turn, q.relayMin, q.relayMax, `:${app.id}`];
    } else {
      // Prosody hands out logins for coturn, which runs on the host's own network at fixed ports.
      if (!relay) continue;
      [turn, min, max, key] = [TURN_PORT, RELAY_PORTS.min, RELAY_PORTS.max, ""];
    }
    add({ need: { key: `calls-turn${key}`, label: CHAT_LABELS.turn, why: "Chat apps ask the relay for a route for calls.", min: turn, max: turn, hostPort: turn, protocol: "both" }, domain: null, appId: app.id });
    add({ need: { key: `calls-media${key}`, label: CHAT_LABELS.media, why: "Voice and video between homes and on mobile data.", min, max, hostPort: min, protocol: "udp" }, domain: null, appId: app.id });
    for (const x of on) {
      const host = asciiName(x.host!.relayHost);
      if (host && !domains.has(host) && !turnHosts.some((t) => t.host === host)) turnHosts.push({ host, domain: x.domain, appId: app.id });
    }
  }
  return { needs, sure, turnHosts };
}

