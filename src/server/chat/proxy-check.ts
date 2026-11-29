import "server-only";
import { registerCheck, registerRemedy } from "../alerts/engine";
import { AppError } from "../errors";
import { getFinding, raise, resolve, resolveMissing } from "../findings";
import { httpsMode, tryReadConfig, type XmppSettings } from "../caddy/routes";
import { getApp, invalidateApps, listApps, type AppSummary } from "../docker/apps";
import { applyCompose, readCompose } from "../docker/compose";
import { addVersion, latestVersionFiles, listAppRows, markPublished, saveSpec } from "../appstore/db";
import { saveRoutesAsGluon } from "../network/routes-service";
import { probeHttpViaCaddy } from "../network/probes";
import { lockedBy, withAppLock } from "../apps/lock";
import { QUARK_IMAGE_RE } from "@/lib/service-kind";
import { applyTrustedProxies, caddyNetwork, containerNetworks, restoreQuarkConfig, webChatThroughCaddy } from "./proxy";
import { quarkFor, quarkStatus } from "./quark";
import { QUARK_COMPOSE_HEADER } from "./recipe";
import { attachToProxy } from "./quark-compose";
import { moveQuarkToProxy, PROXY_KIND, proxyFindingId, WEB_KIND, webFinding, webFindingId, type ChatRoute, type QuarkContainer, type RepairDeps } from "./proxy-repair";

/** A fresh start waits a little: Caddy and Quark may still be coming up after the host restarted. */
const SETTLE_S = 120;

function gluonRow(appId: string) {
  return listAppRows().find((r) => r.appId === appId && r.status === "published" && r.target === "compose" && r.spec.compose.startsWith(QUARK_COMPOSE_HEADER)) ?? null;
}

async function waitForQuark(appId: string, ms = 60_000): Promise<QuarkContainer | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      invalidateApps();
      const t = await quarkFor(appId);
      await quarkStatus(t);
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
  ownCompose(appId) {
    const row = gluonRow(appId);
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
  waitForQuark: (appId) => waitForQuark(appId),
  trust: (t, addresses) => applyTrustedProxies(t, addresses),
  restoreConfig: (t, text) => restoreQuarkConfig(t, text),
  setXmpp: (routeId, xmpp: XmppSettings) =>
    saveRoutesAsGluon((routes) => routes.map((r) => (r.id === routeId && r.type === "subdomain" && r.xmpp ? { ...r, xmpp } : r)), xmpp.http_host ? `Sent the chat address's web side to ${xmpp.http_host} on Caddy's network` : "Put the chat address's web side back on its published port"),
  verify: (route) => webChatThroughCaddy(route),
  recordPublished(appId, published, network) {
    const row = gluonRow(appId);
    const latest = row ? latestVersionFiles(row.id) : null;
    if (!row || !latest) return;
    const moved = (text: string) => attachToProxy(text, network)?.text ?? text;
    const revision = row.publishedRevision + 1;
    const version = row.publishedVersion ?? row.spec.details.version;
    const base = row.publishedSpec ?? row.spec;
    const edited = row.publishedSpec ? JSON.stringify(row.spec) !== JSON.stringify({ ...row.publishedSpec, details: { ...row.publishedSpec.details, releaseNotes: "" } }) : false;
    // The next publish writes out the builder's copy, so it has to say the same as the file now does.
    addVersion(row.id, { revision, version, files: { ...latest.files, "docker-compose.yml": published }, storeCommit: null, sourceCommit: null, images: latest.images, userId: null, username: "Gluon" });
    markPublished(row.id, { target: "compose", appId, version, spec: { ...base, compose: moved(base.compose) }, revision });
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

function quarkOf(apps: AppSummary[], appId: string | undefined): { app: AppSummary; container: QuarkContainer } | null {
  const app = appId ? apps.find((a) => a.id === appId) : undefined;
  const c = app?.containers.find((x) => QUARK_IMAGE_RE.test(x.image) && x.state === "running");
  return app && c ? { app, container: { id: c.id, name: c.name } } : null;
}

type G = typeof globalThis & { __gluonWebFails?: Map<string, number> };
const fails = () => (((globalThis as G).__gluonWebFails ??= new Map()));

export async function runChatWeb(opts: { force?: string } = {}): Promise<void> {
  const cfg = tryReadConfig();
  if (!cfg) return;
  const apps = await listApps();
  const openProxy = new Set<string>();
  const openWeb = new Set<string>();
  const routes = cfg.routes.filter((r): r is ChatRoute => r.type === "subdomain" && r.enabled !== false && !!r.xmpp?.http_port && httpsMode(r) !== "none");
  for (const route of routes) {
    const q = quarkOf(apps, route.app);
    if (!q) {
      // Stopped, or not Quark: whatever was open stays until it can be looked at again.
      if (route.app) {
        openProxy.add(proxyFindingId(route.app));
        openWeb.add(webFindingId(route.id));
      }
      continue;
    }
    const appId = q.app.id;
    if (!route.xmpp.http_host) {
      const settled = process.uptime() > SETTLE_S && (await probeHttpViaCaddy(route.host, "/.well-known/host-meta", 5000, httpsMode(route) === "http")).status !== null;
      if (!settled || lockedBy(appId)) {
        if (getFinding(proxyFindingId(appId))?.resolvedAt === null) openProxy.add(proxyFindingId(appId));
        continue;
      }
      const out = await withAppLock([appId], `Moving ${q.app.name} onto Caddy's network`, () => moveQuarkToProxy({ appId, appName: q.app.name, container: q.container }, route, liveRepairDeps, { force: opts.force === appId }));
      if (out.kind !== "moved" && out.kind !== "already") openProxy.add(proxyFindingId(appId));
      continue;
    }
    await moveQuarkToProxy({ appId, appName: q.app.name, container: q.container }, route, liveRepairDeps);
    const r = await webChatThroughCaddy(route);
    const n = r.ok ? 0 : (fails().get(route.id) ?? 0) + 1;
    fails().set(route.id, n);
    if (n >= 2 || (n === 1 && getFinding(webFindingId(route.id))?.resolvedAt === null)) {
      const caddy = await caddyNetwork();
      raise(webFinding(route, appId, r, caddy?.addresses ?? null));
      openWeb.add(webFindingId(route.id));
    }
  }
  resolveMissing(PROXY_KIND, openProxy);
  resolveMissing(WEB_KIND, openWeb);
}

registerCheck("chat-web", 15 * 60_000, () => runChatWeb());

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
