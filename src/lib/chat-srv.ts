/**
 * The DNS SRV records a chat domain needs. Chat apps (RFC 6120 3.2) and other servers ask DNS for
 * these first and only fall back to the domain on 5222 or 5269 when there are none, so a server on
 * any other port is invisible to them without the records. Shared with the client.
 */

export type SrvService = "xmpp-client" | "xmpps-client" | "xmpp-server";

export const SRV_STANDARD: Record<SrvService, number> = { "xmpp-client": 5222, "xmpps-client": 5223, "xmpp-server": 5269 };
export const SRV_PRIORITY = 0;
export const SRV_WEIGHT = 5;

export interface SrvWant {
  service: SrvService;
  name: string;
  port: number;
  target: string;
  priority: number;
  weight: number;
  /** The port isn't the standard one, so apps can't find it without this record. */
  required: boolean;
}

export interface SrvSeen {
  target: string;
  port: number;
  priority: number;
  weight: number;
}

export interface SrvCheck extends SrvWant {
  seen: SrvSeen[];
  state: "ok" | "missing" | "wrong";
}

/** The published host ports of a chat domain. null: not offered (no direct TLS, no federation). */
export interface ChatPublished {
  c2s: number;
  tls: number | null;
  s2s: number | null;
}

/** Lowercase, no trailing dot, international names in their ASCII (xn--) form. null when it isn't a DNS name. */
export function asciiName(name: string): string | null {
  const n = name.trim().replace(/\.$/, "").toLowerCase();
  if (!n || n.length > 253 || /[\s/:@?#[\]\\]/.test(n)) return null;
  try {
    const host = new URL(`http://${n}/`).hostname;
    if (!host.includes(".") || /^\d+(\.\d+){3}$/.test(host) || host.startsWith("[")) return null;
    return host.split(".").every((l) => l.length > 0 && l.length <= 63) ? host : null;
  } catch {
    return null;
  }
}

export function srvWants(domain: string, p: ChatPublished, target: string = domain): SrvWant[] {
  const d = asciiName(domain);
  const t = asciiName(target);
  if (!d || !t) return [];
  const one = (service: SrvService, port: number | null): SrvWant[] =>
    port === null ? [] : [{ service, name: `_${service}._tcp.${d}`, port, target: t, priority: SRV_PRIORITY, weight: SRV_WEIGHT, required: port !== SRV_STANDARD[service] }];
  return [...one("xmpp-client", p.c2s), ...one("xmpps-client", p.tls), ...one("xmpp-server", p.s2s)];
}

const same = (a: string, b: string) => asciiName(a) === asciiName(b);

/**
 * Apps try the lowest priority first, so every record there has to lead here: one stale record at
 * the top sends some apps to the old place. A record that isn't there is fine only on the
 * standard port, where apps look next anyway.
 */
export function judgeSrv(want: SrvWant, seen: SrvSeen[]): SrvCheck {
  if (!seen.length) return { ...want, seen, state: want.required ? "missing" : "ok" };
  const top = Math.min(...seen.map((s) => s.priority));
  const first = seen.filter((s) => s.priority === top);
  const right = first.every((s) => s.target !== "." && s.port === want.port && same(s.target, want.target));
  return { ...want, seen, state: right ? "ok" : "wrong" };
}

export function compareSrv(wants: SrvWant[], seen: (name: string) => SrvSeen[]): SrvCheck[] {
  return wants.map((w) => judgeSrv(w, seen(w.name)));
}

/** What to add or change at the DNS provider: every record, once any is off, so the set agrees. */
export function srvFixes(checks: SrvCheck[]): SrvWant[] {
  if (checks.every((c) => c.state === "ok")) return [];
  return checks.filter((c) => c.required || c.seen.length > 0).map(({ seen: _seen, state: _state, ...w }) => w);
}

/** As a zone file line, for pasting into providers that take one. */
export const srvZoneLine = (w: Pick<SrvWant, "name" | "priority" | "weight" | "port" | "target">) => `${w.name}. 3600 IN SRV ${w.priority} ${w.weight} ${w.port} ${w.target}.`;

const LABEL: Record<SrvService, string> = { "xmpp-client": "Chat apps", "xmpps-client": "Chat apps using TLS", "xmpp-server": "Other chat servers" };
export const srvLabel = (s: SrvService) => LABEL[s];

/** One plain sentence for the most important broken record: sign-in first, then federation. */
export function srvProblem(checks: SrvCheck[], server: string): string | null {
  const order: SrvService[] = ["xmpp-client", "xmpp-server", "xmpps-client"];
  const bad = order.map((s) => checks.find((c) => c.service === s && c.state !== "ok")).find(Boolean);
  if (!bad) return null;
  const who = LABEL[bad.service];
  if (bad.state === "missing") return `${who} look for port ${SRV_STANDARD[bad.service]}, but ${server} is on ${bad.port}.`;
  const top = [...bad.seen].sort((a, b) => a.priority - b.priority)[0]!;
  if (top.target === ".") return `DNS tells ${who.toLowerCase()} that ${bad.name.replace(/^_[^.]+\._tcp\./, "")} offers no chat, but ${server} is on port ${bad.port}.`;
  return `DNS sends ${who.toLowerCase()} to ${top.target} port ${top.port}, but ${server} is on ${bad.target} port ${bad.port}.`;
}

/** A chat domain's DNS as the chat server's page shows it. */
export interface ChatDnsView {
  domain: string;
  routeId: string;
  appId: string | null;
  server: string;
  wants: SrvWant[];
  /** null until DNS has been asked (or when it couldn't be). */
  checks: SrvCheck[] | null;
  fixes: SrvWant[];
  managed: boolean;
  /** Cloudflare's last pass couldn't write a record (one Gluon didn't make is in the way, say). */
  conflict: string | null;
  checkedAt: number | null;
}

/** The records a finding asks for, read back from its detail (they come from the database as plain JSON). */
export function srvRecordsOf(detail: Record<string, unknown> | null): SrvWant[] {
  const list = Array.isArray(detail?.records) ? (detail.records as unknown[]) : [];
  return list.filter((r): r is SrvWant => {
    const x = r as Partial<SrvWant>;
    return typeof x?.name === "string" && typeof x.target === "string" && Number.isInteger(x.port) && Number.isInteger(x.priority) && Number.isInteger(x.weight);
  });
}
