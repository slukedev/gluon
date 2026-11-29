import type { FindingInput } from "../findings";
import type { SubdomainRoute, XmppSettings } from "../caddy/routes";
import { QUARK_CONTAINER_PORTS } from "@/lib/chat-ports";
import { onNetwork, type CaddyNet } from "./proxy-net";
import { attachToProxy } from "./quark-compose";
import type { WebChatResult } from "./web-probe";

/**
 * Moving a Gluon-installed Quark onto Caddy's network, for installs made before Gluon did that.
 * Only Gluon's own compose file is rewritten, and only while it's exactly what Gluon last wrote.
 * Quark alone is recreated; web chat is then tried through Caddy, and anything that doesn't answer
 * puts the compose file, the address and quark.toml back as they were.
 */

export type ChatRoute = SubdomainRoute & { xmpp: XmppSettings };

export const PROXY_KIND = "chat.proxy";
export const WEB_KIND = "chat.web";
export const proxyFindingId = (appId: string) => `${PROXY_KIND}:${appId}`;
export const webFindingId = (routeId: string) => `${WEB_KIND}:${routeId}`;
/** A move that had to be put back isn't tried again for a day, unless someone asks. */
export const RETRY_AFTER_MS = 24 * 3600_000;

export interface QuarkContainer {
  id: string;
  name: string;
}

export interface OwnCompose {
  /** What Gluon last wrote to docker-compose.yml. */
  published: string;
  /** The app builder's copy, which Gluon writes out again on the next publish. */
  draft: string;
}

export interface RepairDeps {
  caddy: () => Promise<CaddyNet | null>;
  networksOf: (containerId: string) => Promise<Record<string, unknown> | null>;
  /** null when the compose file isn't one Gluon wrote for Quark. */
  ownCompose: (appId: string) => OwnCompose | null;
  readCompose: (appId: string) => Promise<{ content: string; hash: string }>;
  applyCompose: (appId: string, content: string, hash: string) => Promise<{ ok: boolean; message: string }>;
  /** The running Quark container once its console answers, or null after a minute. */
  waitForQuark: (appId: string) => Promise<QuarkContainer | null>;
  /** Returns quark.toml's text from before, or null when it already said this. */
  trust: (t: QuarkContainer, addresses: string[]) => Promise<string | null>;
  restoreConfig: (t: QuarkContainer, text: string) => Promise<unknown>;
  setXmpp: (routeId: string, xmpp: XmppSettings) => Promise<unknown>;
  verify: (route: ChatRoute) => Promise<WebChatResult>;
  /** The app builder's records follow the file, so the next publish keeps Caddy's network. */
  recordPublished: (appId: string, published: string, network: string) => void;
  lastFailure: (appId: string) => number | null;
  raise: (f: FindingInput) => unknown;
  resolve: (id: string) => unknown;
  now: () => number;
  /** Between tries at web chat after the move. */
  pause: (ms: number) => Promise<void>;
}

export type RepairOutcome =
  | { kind: "moved" }
  | { kind: "already" }
  | { kind: "rolled-back"; why: string }
  | { kind: "theirs" }
  | { kind: "no-network" }
  | { kind: "waiting" };

const why = (r: WebChatResult) => [r.bosh.ok ? null : `BOSH: ${r.bosh.problem}`, r.websocket.ok ? null : `WebSocket: ${r.websocket.problem}`].filter(Boolean).join(" ");

/** For a compose file Gluon didn't write: what to change, in one or two sentences. */
export function theirsFinding(appId: string, appName: string, route: ChatRoute, caddy: CaddyNet | null): FindingInput {
  const port = route.xmpp.http_port;
  return {
    id: proxyFindingId(appId),
    kind: PROXY_KIND,
    severity: "attention",
    subject: appId,
    title: `Web chat on ${route.host} goes through a published port`,
    cause: caddy
      ? `Caddy reaches ${appName} through port ${port} on the host, so it sees Docker's gateway instead of Caddy and can turn web chat down. In ${appName}'s compose file, add the service to the ${caddy.network} network, remove the ${port}:5280 port, and set [http] trusted_proxies in quark.toml to ${caddy.addresses.map((a) => `"${a}"`).join(", ")}; Gluon then points the address at the container.`
      : `Caddy reaches ${appName} through port ${port} on the host, so it sees Docker's gateway instead of Caddy and can turn web chat down. Put Caddy on a Docker network of its own, and Gluon can move ${appName} onto it.`,
    detail: { route: route.id, network: caddy?.network ?? null, caddy: caddy?.addresses ?? [] },
    remedy: { action: "", label: "Open the compose file", href: `/apps/${encodeURIComponent(appId)}?tab=compose` },
  };
}

function failedFinding(appId: string, appName: string, route: ChatRoute, message: string, at: number): FindingInput {
  return {
    id: proxyFindingId(appId),
    kind: PROXY_KIND,
    severity: "attention",
    subject: appId,
    title: `Couldn't move ${appName} onto Caddy's network`,
    cause: `${message} Gluon put everything back as it was, so web chat on ${route.host} works as before. It tries again tomorrow.`,
    detail: { route: route.id, failedAt: at },
    remedy: { action: "chat.proxy.retry", label: "Try again", params: { app: appId } },
  };
}

export async function moveQuarkToProxy(site: { appId: string; appName: string; container: QuarkContainer }, route: ChatRoute, deps: RepairDeps, opts: { force?: boolean; tries?: number } = {}): Promise<RepairOutcome> {
  const caddy = await deps.caddy();
  if (route.xmpp.http_host) {
    if (caddy && deps.ownCompose(site.appId)) await deps.trust(site.container, caddy.addresses).catch(() => null);
    deps.resolve(proxyFindingId(site.appId));
    return { kind: "already" };
  }
  if (!route.xmpp.http_port) return { kind: "already" };
  const own = deps.ownCompose(site.appId);
  const disk = own ? await deps.readCompose(site.appId).catch(() => null) : null;
  const next = own && disk && disk.content === own.published ? attachToProxy(disk.content, caddy?.network ?? "proxy") : null;
  const draft = next && own ? attachToProxy(own.draft, caddy?.network ?? "proxy") : null;
  if (!own || !disk || !next || !draft) {
    deps.raise(theirsFinding(site.appId, site.appName, route, caddy));
    return { kind: "theirs" };
  }
  if (!caddy) {
    deps.raise(theirsFinding(site.appId, site.appName, route, null));
    return { kind: "no-network" };
  }
  const failed = deps.lastFailure(site.appId);
  if (!opts.force && failed !== null && deps.now() - failed < RETRY_AFTER_MS) return { kind: "waiting" };

  const fail = async (message: string, steps: { route?: boolean; config?: string | null; compose?: boolean }) => {
    if (steps.route) await deps.setXmpp(route.id, route.xmpp).catch(() => undefined);
    const t = steps.config || steps.compose ? await deps.waitForQuark(site.appId) : null;
    if (t && steps.config) await deps.restoreConfig(t, steps.config).catch(() => undefined);
    if (steps.compose) {
      const now = await deps.readCompose(site.appId).catch(() => null);
      if (now && now.content !== disk.content) await deps.applyCompose(site.appId, disk.content, now.hash).catch(() => undefined);
    }
    deps.raise(failedFinding(site.appId, site.appName, route, message, deps.now()));
    return { kind: "rolled-back" as const, why: message };
  };

  const applied = await deps.applyCompose(site.appId, next.text, disk.hash).catch((e: Error) => ({ ok: false, message: e.message }));
  // applyCompose puts the old file back itself when the new one doesn't start.
  if (!applied.ok) return fail(`Quark didn't start on Caddy's network (${applied.message.replace(/\.$/, "")}).`, {});
  const t = await deps.waitForQuark(site.appId);
  if (!t || !onNetwork(await deps.networksOf(t.id).catch(() => null), caddy.network)) return fail(`Quark didn't come back on the ${caddy.network} network.`, { compose: true });
  let before: string | null;
  try {
    before = await deps.trust(t, caddy.addresses);
  } catch (e) {
    return fail(`Quark didn't take Caddy's address as its proxy (${(e as Error).message.replace(/\.$/, "")}).`, { compose: true });
  }
  try {
    await deps.setXmpp(route.id, { ...route.xmpp, http_host: t.name, http_port: QUARK_CONTAINER_PORTS.http });
  } catch (e) {
    return fail(`Caddy didn't take the new address (${(e as Error).message.replace(/\.$/, "")}).`, { config: before, compose: true });
  }
  let last: WebChatResult | null = null;
  for (let i = 0; i < (opts.tries ?? 5); i++) {
    if (i) await deps.pause(3000);
    last = await deps.verify(route);
    if (last.ok) break;
  }
  if (!last?.ok) return fail(`Web chat didn't answer through Caddy afterwards (${last ? why(last) : "not tried"}).`, { route: true, config: before, compose: true });
  deps.recordPublished(site.appId, next.text, caddy.network);
  deps.resolve(proxyFindingId(site.appId));
  return { kind: "moved" };
}

/** Web chat through Caddy turned down: in plain words, with what Gluon set. */
export function webFinding(route: ChatRoute, appId: string | null, r: WebChatResult, trusted: string[] | null): FindingInput {
  const refused = [r.bosh.problem, r.websocket.problem].some((p) => p && /turned down|ended the BOSH|closed the WebSocket/.test(p));
  return {
    id: webFindingId(route.id),
    kind: WEB_KIND,
    severity: "attention",
    subject: appId ?? route.host,
    title: `Web chat doesn't work on ${route.host}`,
    cause: `${why(r)}${refused && trusted ? ` Quark should trust Caddy (${trusted.join(", ")}) as its proxy; check [http] trusted_proxies in quark.toml.` : ""}`.trim(),
    detail: { route: route.id, bosh: r.bosh, websocket: r.websocket },
    remedy: appId ? { action: "", label: "Open Quark's config", href: `/apps/${encodeURIComponent(appId)}?tab=chat` } : { action: "", label: "Check the address", href: `/network?route=${encodeURIComponent(route.id)}` },
  };
}
