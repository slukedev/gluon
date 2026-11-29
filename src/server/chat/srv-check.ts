import "server-only";
import { registerCheck, registerRemedy } from "../alerts/engine";
import { AppError } from "../errors";
import { raise, resolveMissing } from "../findings";
import { tryReadConfig, type RoutesConfig, type SubdomainRoute } from "../caddy/routes";
import { listApps, type AppSummary } from "../docker/apps";
import { resolveSrv } from "../network/xmpp-probe";
import { saveRoutesAsGluon } from "../network/routes-service";
import { inZone } from "../cloudflare/plan";
import { chatServerOf } from "@/lib/service-kind";
import { CHAT_SERVER_NAME } from "@/lib/chat-types";
import { asciiName, compareSrv, srvFixes, srvWants, type ChatDnsView as DomainDns, type SrvCheck, type SrvSeen, type SrvWant } from "@/lib/chat-srv";
import type { SrvSyncName } from "@/lib/cloudflare-types";
import { publishedPorts, SRV_KIND, srvFinding } from "./srv-verdict";

/**
 * Chat apps and other servers find a chat domain through SRV records. This compares what DNS says
 * with the ports the chat server really publishes, in the background: lookups have a timeout and
 * are cached, and pages only ever read the last answer.
 */

type ChatRoute = SubdomainRoute & { xmpp: NonNullable<SubdomainRoute["xmpp"]> };

export interface SrvDeps {
  config: () => RoutesConfig | null;
  apps: () => Promise<AppSummary[]>;
  resolve: (name: string) => Promise<{ records: SrvSeen[]; error: string | null }>;
  cloudflare: () => Promise<{ connected: boolean; zones: { name: string }[]; srv: SrvSyncName[] | null }>;
  savePorts: (change: (routes: RoutesConfig["routes"]) => RoutesConfig["routes"], summary: string) => Promise<unknown>;
  now: () => number;
}

const LOOKUP_TTL = 9 * 60_000;

type G = typeof globalThis & { __gluonChatDns?: { lookups: Map<string, { at: number; records: SrvSeen[] }>; domains: Map<string, DomainDns>; busy: Promise<void> | null } };
const g = globalThis as G;
const st = () => (g.__gluonChatDns ??= { lookups: new Map(), domains: new Map(), busy: null });

const chatRoutes = (cfg: RoutesConfig | null): ChatRoute[] => (cfg?.routes ?? []).filter((r): r is ChatRoute => r.type === "subdomain" && r.enabled !== false && !!r.xmpp);

function chatContainer(apps: AppSummary[], appId: string | undefined) {
  const app = appId ? apps.find((a) => a.id === appId) : undefined;
  const c = app?.containers.find((x) => chatServerOf(x.image));
  return c ? { app: app!, container: c, kind: chatServerOf(c.image)! } : null;
}

/**
 * Ports move when someone edits the compose file; the address on Network follows, so the records
 * Gluon writes (and the checks on Network) use the ports apps really reach.
 */
export async function followPublishedPorts(deps: Pick<SrvDeps, "config" | "savePorts">, apps: AppSummary[]): Promise<number> {
  const moved = new Map<string, { c2s: number; tls: number | null; s2s: number | null }>();
  for (const r of chatRoutes(deps.config())) {
    const c = chatContainer(apps, r.app);
    if (!c || c.container.state !== "running") continue;
    const p = publishedPorts(c.container.ports, { c2s: r.backend.port, tls: r.xmpp.tls_port ?? null, s2s: r.xmpp.s2s_port });
    if (p.c2s !== r.backend.port || p.s2s !== r.xmpp.s2s_port || (p.tls ?? null) !== (r.xmpp.tls_port ?? null)) moved.set(r.id, p);
  }
  if (!moved.size) return 0;
  await deps.savePorts(
    (routes) =>
      routes.map((r) => {
        const p = moved.get(r.id);
        if (!p || r.type !== "subdomain" || !r.xmpp) return r;
        const { tls_port: _old, ...xmpp } = r.xmpp;
        return { ...r, backend: { ...r.backend, port: p.c2s }, xmpp: { ...xmpp, s2s_port: p.s2s, ...(p.tls !== null ? { tls_port: p.tls } : {}) } };
      }),
    `Followed the chat server's ports on ${[...moved.keys()].length === 1 ? "its address" : `${moved.size} addresses`}`,
  );
  return moved.size;
}

/** null when DNS didn't answer and there's no earlier answer; `at` is when the answer was had. */
async function lookup(deps: SrvDeps, name: string, fresh: boolean): Promise<{ records: SrvSeen[]; at: number } | null> {
  const cache = st().lookups;
  const hit = cache.get(name);
  if (!fresh && hit && deps.now() - hit.at < LOOKUP_TTL) return hit;
  const r = await deps.resolve(name);
  if (r.error) return hit ?? null;
  const answer = { at: deps.now(), records: r.records };
  cache.set(name, answer);
  return answer;
}

/** Cloudflare says it holds exactly these records now; public resolvers may still have the old answer cached. */
function cloudflareHas(cf: Awaited<ReturnType<SrvDeps["cloudflare"]>>, wants: SrvWant[]): boolean {
  if (!cf.srv) return false;
  return wants.every((w) => !w.required || cf.srv!.some((s) => s.name === w.name && (s.state === "ok" || s.state === "changed")));
}

export async function checkChatDns(deps: SrvDeps, opts: { fresh?: string[] } = {}): Promise<DomainDns[]> {
  const apps = await deps.apps().catch(() => [] as AppSummary[]);
  const moved = await followPublishedPorts(deps, apps).catch(() => 0);
  if (moved) void import("./router-check").then((m) => m.scheduleChatRouter()).catch(() => undefined);
  const cf = await deps.cloudflare().catch(() => ({ connected: false, zones: [], srv: null }));
  const out: DomainDns[] = [];
  const open = new Set<string>();
  const seenDomains = new Set<string>();
  for (const r of chatRoutes(deps.config())) {
    const domain = asciiName(r.host);
    if (!domain || seenDomains.has(domain)) continue;
    seenDomains.add(domain);
    const c = chatContainer(apps, r.app);
    const published = publishedPorts(c?.container.ports ?? null, { c2s: r.backend.port, tls: r.xmpp.tls_port ?? null, s2s: r.xmpp.s2s_port });
    const wants = srvWants(domain, published);
    const managed = cf.connected && cf.zones.some((z) => inZone(domain, z.name.toLowerCase()));
    const seen = new Map<string, SrvSeen[]>();
    let unknown = false;
    let answeredAt = deps.now();
    for (const w of wants) {
      const answer = await lookup(deps, w.name, !!opts.fresh?.includes(w.name));
      if (answer === null) unknown = true;
      else {
        seen.set(w.name, answer.records);
        answeredAt = Math.min(answeredAt, answer.at);
      }
    }
    const prev = st().domains.get(domain);
    const checks: SrvCheck[] | null = unknown ? (prev?.checks ?? null) : compareSrv(wants, (n) => seen.get(n) ?? []);
    const conflict = managed ? (cf.srv?.find((s) => wants.some((w) => w.name === s.name) && (s.state === "conflict" || s.state === "error"))?.message ?? null) : null;
    const settled = !!checks && managed && !conflict && cloudflareHas(cf, wants);
    const effective: SrvCheck[] | null = checks && settled ? checks.map((x: SrvCheck) => ({ ...x, state: "ok" as const })) : checks;
    const server = c ? CHAT_SERVER_NAME[c.kind] : "the chat server";
    const view: DomainDns = { domain, routeId: r.id, appId: c?.app.id ?? r.app ?? null, server, wants, checks: effective, fixes: effective ? srvFixes(effective) : [], managed, conflict, checkedAt: unknown ? (prev?.checkedAt ?? null) : answeredAt };
    st().domains.set(domain, view);
    out.push(view);
    if (!effective) {
      // DNS didn't answer this time: an open finding stays as it is rather than clearing.
      if (prev) open.add(`${SRV_KIND}:${domain}`);
      continue;
    }
    const f = srvFinding({ domain, server, checks: effective, managed, blocked: conflict, appId: view.appId, routeId: r.id });
    if (f) {
      raise(f);
      open.add(f.id);
    }
  }
  resolveMissing(SRV_KIND, open);
  for (const d of [...st().domains.keys()]) if (!seenDomains.has(d)) st().domains.delete(d);
  return out;
}

export const liveDeps: SrvDeps = {
  config: tryReadConfig,
  apps: () => listApps(),
  resolve: resolveSrv,
  cloudflare: async () => (await import("../cloudflare/service")).srvSyncState(),
  savePorts: saveRoutesAsGluon,
  now: Date.now,
};

/** One pass at a time; callers that arrive meanwhile share it. */
export function runChatDns(fresh?: string[]): Promise<void> {
  const s = st();
  s.busy ??= checkChatDns(liveDeps, { fresh })
    .then(() => undefined)
    .finally(() => {
      s.busy = null;
    });
  return s.busy;
}

/** What the chat server's page shows: the last answer, never a lookup on the request's path. */
export function chatDnsFor(appId: string, routes: RoutesConfig | null = tryReadConfig()): DomainDns[] {
  const s = st();
  const mine = chatRoutes(routes).filter((r) => r.app === appId);
  if (mine.some((r) => !s.domains.has(asciiName(r.host) ?? ""))) void runChatDns().catch(() => undefined);
  return mine.flatMap((r) => {
    const d = s.domains.get(asciiName(r.host) ?? "");
    if (d) return [d];
    const wants = srvWants(r.host, { c2s: r.backend.port, tls: r.xmpp.tls_port ?? null, s2s: r.xmpp.s2s_port });
    return [{ domain: asciiName(r.host) ?? r.host, routeId: r.id, appId, server: "the chat server", wants, checks: null, fixes: wants.filter((w) => w.required), managed: false, conflict: null, checkedAt: null }];
  });
}

registerCheck("chat-dns", 10 * 60_000, () => runChatDns());

registerRemedy("chat.srv.fix", {
  async run({ user, params }) {
    if (user.role !== "admin") throw new AppError("forbidden", "Only admins can change DNS records.", 403);
    const domain = asciiName(String(params.domain ?? ""));
    if (domain && !st().domains.has(domain)) await runChatDns();
    const d = domain ? st().domains.get(domain) : undefined;
    if (!domain || !d) throw new AppError("not_found", "That chat domain isn't on Network any more.", 404);
    const cf = await import("../cloudflare/service");
    const state = cf.srvSyncState();
    if (!state.connected || !state.zones.some((z) => inZone(domain, z.name.toLowerCase()))) throw new AppError("not_connected", `Cloudflare doesn't hold ${domain}, so add the records at your DNS provider.`, 409);
    await followPublishedPorts(liveDeps, await listApps().catch(() => []));
    await cf.sync();
    const after = cf.srvSyncState().srv ?? [];
    const bad = after.find((s) => s.name.endsWith(`._tcp.${domain}`) && (s.state === "conflict" || s.state === "error"));
    if (bad) throw new AppError("srv_blocked", bad.message ?? `Cloudflare didn't take the record for ${bad.name}.`, 409);
    await runChatDns(d.wants.map((w: SrvWant) => w.name));
    return { message: `Set the chat DNS records for ${domain} in Cloudflare. Chat apps see them within a few minutes.` };
  },
});
