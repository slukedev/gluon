import { asciiName, srvWants, type SrvWant } from "@/lib/chat-srv";
import type { SrvData } from "./api";
import { MARK } from "./plan";

/**
 * Pure: the SRV records a zone should hold for its chat domains. Ownership works as for addresses:
 * Gluon rewrites records it made or was handed, and leaves anyone else's alone unless they already
 * say exactly the same thing.
 */

export interface ExistingSrv {
  id: string;
  name: string;
  comment: string | null;
  srv: SrvData | null;
}

export type SrvAction = { op: "create"; name: string; data: SrvData } | { op: "update"; name: string; id: string; data: SrvData } | { op: "delete"; name: string; id: string };

export interface SrvNamePlan {
  name: string;
  /** skip: a standard port with no records, which apps find without one. */
  state: "ok" | "change" | "conflict" | "skip";
  want: SrvData | null;
  have: SrvData[];
  actions: SrvAction[];
}

const CHAT_SRV_RE = /^_(xmpp-client|xmpps-client|xmpp-server)\._tcp\./;
const norm = (n: string) => asciiName(n) ?? n.trim().toLowerCase().replace(/\.$/, "");
const sameData = (a: SrvData | null, b: SrvData) => !!a && a.port === b.port && a.priority === b.priority && a.weight === b.weight && norm(a.target) === norm(b.target);
/** What apps care about: where the lowest priority sends them. Weight alone isn't worth a rewrite of someone else's record. */
const leadsThere = (a: SrvData | null, b: SrvData) => !!a && a.port === b.port && norm(a.target) === norm(b.target);

export function planSrv(wants: SrvWant[], existing: ExistingSrv[], adopted: Iterable<string> = []): { names: SrvNamePlan[]; actions: SrvAction[] } {
  const taken = new Set([...adopted].map(norm));
  const mine = (r: ExistingSrv) => r.comment === MARK || taken.has(norm(r.name));
  const byName = new Map<string, ExistingSrv[]>();
  for (const r of existing) byName.set(norm(r.name), [...(byName.get(norm(r.name)) ?? []), r]);
  const names: SrvNamePlan[] = [];

  for (const w of wants) {
    const name = norm(w.name);
    const want: SrvData = { priority: w.priority, weight: w.weight, port: w.port, target: w.target };
    const have = byName.get(name) ?? [];
    byName.delete(name);
    const row = { name, want, have: have.flatMap((h) => (h.srv ? [h.srv] : [])) };
    if (have.length === 1 && sameData(have[0]!.srv, want)) {
      names.push({ ...row, state: "ok", actions: [] });
      continue;
    }
    if (!have.length && !w.required) {
      names.push({ ...row, state: "skip", actions: [] });
      continue;
    }
    const foreign = have.filter((h) => !mine(h));
    if (foreign.length) {
      const top = Math.min(...have.map((h) => h.srv?.priority ?? 0));
      const fine = have.filter((h) => (h.srv?.priority ?? 0) === top).every((h) => leadsThere(h.srv, want));
      names.push({ ...row, state: fine ? "ok" : "conflict", actions: [] });
      continue;
    }
    const [first, ...rest] = have;
    const actions: SrvAction[] = first ? [{ op: "update", name, id: first.id, data: want }] : [{ op: "create", name, data: want }];
    for (const r of rest) actions.push({ op: "delete", name, id: r.id });
    names.push({ ...row, state: "change", actions });
  }

  // Gluon's own chat records for a domain or service no longer published (federation turned off).
  for (const [name, have] of byName) {
    if (!CHAT_SRV_RE.test(name)) continue;
    const own = have.filter((h) => h.comment === MARK);
    if (!own.length) continue;
    names.push({ name, state: "change", want: null, have: own.flatMap((h) => (h.srv ? [h.srv] : [])), actions: own.map((h) => ({ op: "delete" as const, name, id: h.id })) });
  }

  const order = { delete: 0, update: 1, create: 2 } as const;
  const actions = names.flatMap((n) => n.actions).sort((a, b) => order[a.op] - order[b.op]);
  return { names, actions };
}

interface ChatRouteLike {
  type: string;
  enabled?: boolean;
  host?: string;
  backend?: { port: number };
  xmpp?: { s2s_port: number | null; tls_port?: number | null } | null;
}

/** The records every chat address on Network needs, from the ports it says the server is on. */
export function routeSrvWants(routes: ChatRouteLike[]): SrvWant[] {
  return routes.flatMap((r) => (r.type === "subdomain" && r.enabled !== false && r.xmpp && r.host && r.backend ? srvWants(r.host, { c2s: r.backend.port, tls: r.xmpp.tls_port ?? null, s2s: r.xmpp.s2s_port }) : []));
}
