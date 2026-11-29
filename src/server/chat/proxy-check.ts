import "server-only";
import { registerCheck, registerRemedy } from "../alerts/engine";
import { AppError } from "../errors";
import { getFinding, raise, resolve, resolveMissing } from "../findings";
import { httpsMode, tryReadConfig, type XmppSettings } from "../caddy/routes";
import { getApp, invalidateApps, listApps, type AppSummary } from "../docker/apps";
import { applyCompose, readCompose } from "../docker/compose";
import { onDockerEvent } from "../docker/events";
import { addVersion, latestVersionFiles, listAppRows, markPublished, saveSpec } from "../appstore/db";
import { saveRoutesAsGluon } from "../network/routes-service";
import { probeHttpViaCaddy } from "../network/probes";
import { lockedBy, withAppLock } from "../apps/lock";
import { onStart } from "../jobs";
import { chatServerOf } from "@/lib/service-kind";
import { applyTrustedProxies, caddyNetwork, caddyRef, containerNetworks, restoreQuarkConfig, webChatThroughCaddy } from "./proxy";
import { debounce, isCaddyEvent } from "./proxy-net";
import { quarkFor, quarkStatus } from "./quark";
import { chatSnapshot, prosodyFor, restoreProsodyConfig, trustProsodyProxies } from "./prosody";
import { PROSODY_COMPOSE_HEADER, QUARK_COMPOSE_HEADER } from "./recipe";
import { attachToProxy } from "./quark-compose";
import { followCaddy, moveChatToProxy, PROXY_KIND, proxyFindingId, WEB_KIND, webFinding, webFindingId, type ChatContainer, type ChatRoute, type ChatSite, type RepairDeps } from "./proxy-repair";

/** A fresh start waits a little: Caddy and the chat server may still be coming up after the host restarted. */
const SETTLE_S = 120;
const HEADER = { quark: QUARK_COMPOSE_HEADER, prosody: PROSODY_COMPOSE_HEADER } as const;

function gluonRow(site: Pick<ChatSite, "appId" | "kind">) {
  return listAppRows().find((r) => r.appId === site.appId && r.status === "published" && r.target === "compose" && r.spec.compose.startsWith(HEADER[site.kind])) ?? null;
}

async function waitForServer(site: ChatSite, ms = 60_000): Promise<ChatContainer | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      invalidateApps();
      if (site.kind === "quark") {
        const t = await quarkFor(site.appId);
        await quarkStatus(t);
        return { id: t.id, name: t.name };
      }
      const t = await prosodyFor(site.appId);
      await chatSnapshot(site.appId);
      return { id: t.id, name: t.name };
    } catch {
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  return null;
}

export const liveRepairDeps: RepairDeps = {
  caddy: () => caddyNetwork(0),
  networksOf: (id) => containerNetworks(id),
  ownCompose(site) {
    const row = gluonRow(site);
    const published = row ? latestVersionFiles(row.id)?.files["docker-compose.yml"] : undefined;
    return row && published ? { published, draft: row.spec.compose } : null;
  },
  readCompose: async (appId) => {
    const f = await readCompose(appId);
    return { content: f.content, hash: f.hash };
  },
  async applyCompose(appId, content, hash) {
    let done = { ok: false, message: "docker compose didn't finish." };
    await applyCompose(appId, content, hash, (e) => {
      if (e.type === "done") done = { ok: e.ok, message: e.message };
    });
    return done;
  },
  waitForServer: (site) => waitForServer(site),
  trust: (site, t, addresses) => (site.kind === "quark" ? applyTrustedProxies(t, addresses) : trustProsodyProxies(site.appId, addresses)),
  restoreConfig: (site, t, text) => (site.kind === "quark" ? restoreQuarkConfig(t, text) : restoreProsodyConfig(site.appId, text)),
  setXmpp: (routeId, xmpp: XmppSettings) =>
    saveRoutesAsGluon((routes) => routes.map((r) => (r.id === routeId && r.type === "subdomain" && r.xmpp ? { ...r, xmpp } : r)), xmpp.http_host ? `Sent the chat address's web side to ${xmpp.http_host} on Caddy's network` : "Put the chat address's web side back on its published port"),
  verify: (route) => webChatThroughCaddy(route),
  recordPublished(site, published, network) {
    const row = gluonRow(site);
    const latest = row ? latestVersionFiles(row.id) : null;
    if (!row || !latest) return;
    const moved = (text: string) => attachToProxy(text, network)?.text ?? text;
    const revision = row.publishedRevision + 1;
    const version = row.publishedVersion ?? row.spec.details.version;
    const base = row.publishedSpec ?? row.spec;
    const edited = row.publishedSpec ? JSON.stringify(row.spec) !== JSON.stringify({ ...row.publishedSpec, details: { ...row.publishedSpec.details, releaseNotes: "" } }) : false;
    // The next publish writes out the builder's copy, so it has to say the same as the file now does.
    addVersion(row.id, { revision, version, files: { ...latest.files, "docker-compose.yml": published }, storeCommit: null, sourceCommit: null, images: latest.images, userId: null, username: "Gluon" });
    markPublished(row.id, { target: "compose", appId: site.appId, version, spec: { ...base, compose: moved(base.compose) }, revision });
    if (edited) saveSpec(row.id, { ...row.spec, compose: moved(row.spec.compose) });
  },
  lastFailure(appId) {
    const f = getFinding(proxyFindingId(appId));
    const at = f && !f.resolvedAt ? f.detail?.failedAt : null;
    return typeof at === "number" ? at : null;
  },
  raise,
  resolve: (id) => resolve(id),
  now: Date.now,
  pause: (ms) => new Promise((r) => setTimeout(r, ms)),
};

function siteOf(apps: AppSummary[], appId: string | undefined): ChatSite | null {
  const app = appId ? apps.find((a) => a.id === appId) : undefined;
  const c = app?.containers.find((x) => !!chatServerOf(x.image) && x.state === "running");
  return app && c ? { appId: app.id, appName: app.name, kind: chatServerOf(c.image)!, container: { id: c.id, name: c.name } } : null;
}

const webRoutes = () =>
  (tryReadConfig()?.routes ?? []).filter((r): r is ChatRoute => r.type === "subdomain" && r.enabled !== false && !!r.xmpp?.http_port && httpsMode(r) !== "none");

type G = typeof globalThis & { __gluonWebFails?: Map<string, number>; __gluonCaddyFollow?: () => void };
const fails = () => (((globalThis as G).__gluonWebFails ??= new Map()));

export async function runChatWeb(opts: { force?: string } = {}): Promise<void> {
  if (!tryReadConfig()) return;
  const apps = await listApps();
  const openProxy = new Set<string>();
  const openWeb = new Set<string>();
  for (const route of webRoutes()) {
    const site = siteOf(apps, route.app);
    if (!site) {
      // Stopped, or not a chat server: whatever was open stays until it can be looked at again.
      if (route.app) {
        openProxy.add(proxyFindingId(route.app));
        openWeb.add(webFindingId(route.id));
      }
      continue;
    }
    if (!route.xmpp.http_host) {
      const settled = process.uptime() > SETTLE_S && (await probeHttpViaCaddy(route.host, "/.well-known/host-meta", 5000, httpsMode(route) === "http")).status !== null;
      if (!settled || lockedBy(site.appId)) {
        if (getFinding(proxyFindingId(site.appId))?.resolvedAt === null) openProxy.add(proxyFindingId(site.appId));
        continue;
      }
      const out = await withAppLock([site.appId], `Moving ${site.appName} onto Caddy's network`, () => moveChatToProxy(site, route, liveRepairDeps, { force: opts.force === site.appId }));
      if (out.kind !== "moved" && out.kind !== "joined" && out.kind !== "already") openProxy.add(proxyFindingId(site.appId));
      continue;
    }
    await moveChatToProxy(site, route, liveRepairDeps);
    const r = await webChatThroughCaddy(route);
    const n = r.ok ? 0 : (fails().get(route.id) ?? 0) + 1;
    fails().set(route.id, n);
    if (n >= 2 || (n === 1 && getFinding(webFindingId(route.id))?.resolvedAt === null)) {
      const caddy = await caddyNetwork();
      raise(webFinding(route, site, r, caddy?.addresses ?? null));
      openWeb.add(webFindingId(route.id));
    }
  }
  resolveMissing(PROXY_KIND, openProxy);
  resolveMissing(WEB_KIND, openWeb);
}

/** Every chat server Caddy reaches by name trusts Caddy's address as it is now. */
export async function followCaddyNow(deps: Pick<RepairDeps, "caddy" | "ownCompose" | "trust" | "networksOf"> = liveRepairDeps, apps?: AppSummary[]): Promise<number> {
  const list = apps ?? (await listApps());
  let changed = 0;
  for (const route of webRoutes()) {
    const site = siteOf(list, route.app);
    if (site && route.xmpp.http_host && (await followCaddy(site, route, deps))) changed++;
  }
  return changed;
}

registerCheck("chat-web", 15 * 60_000, () => runChatWeb());

onStart("chat-caddy-follow", () => {
  // A recreated Caddy gets a new address; the chat servers follow within seconds, not at the next pass.
  const g = globalThis as G;
  if (g.__gluonCaddyFollow) return;
  const soon = debounce(() => void followCaddyNow().catch(() => undefined), 3000);
  g.__gluonCaddyFollow = soon;
  void caddyNetwork(0).catch(() => null);
  onDockerEvent((e) => {
    if (isCaddyEvent(e, caddyRef())) soon();
  });
});

registerRemedy("chat.proxy.retry", {
  recent: true,
  async run({ user, params }) {
    if (user.role !== "admin") throw new AppError("forbidden", "Only admins can change apps.", 403);
    const appId = String(params.app ?? "");
    const app = await getApp(appId);
    if (!app) throw new AppError("not_found", "That app doesn't exist (any more).", 404);
    await runChatWeb({ force: appId });
    const f = getFinding(proxyFindingId(appId));
    if (f && !f.resolvedAt) throw new AppError("not_moved", f.cause ?? `${app.name} is still on its published port.`, 409);
    return { message: `${app.name} is on Caddy's network, and web chat answers through Caddy.` };
  },
});
