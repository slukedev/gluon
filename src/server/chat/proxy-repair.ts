import type { FindingInput } from "../findings";
import type { SubdomainRoute, XmppSettings } from "../caddy/routes";
import type { ChatServerKind } from "@/lib/chat-types";
import { QUARK_CONTAINER_PORTS } from "@/lib/chat-ports";
import { onNetwork, type CaddyNet } from "./proxy-net";
import { attachToProxy } from "./quark-compose";
import type { WebChatResult } from "./web-probe";

/**
 * Moving a chat server Gluon installed onto Caddy's network, for installs made before Gluon did
 * that. Only Gluon's own compose file is rewritten, and only while it's exactly what Gluon last
 * wrote. The chat server alone is recreated; web chat is then tried through Caddy, and anything that
 * doesn't answer puts the compose file, the address and the trust setting back as they were.
 */

export type ChatRoute = SubdomainRoute & { xmpp: XmppSettings };

export const PROXY_KIND = "chat.proxy";
export const WEB_KIND = "chat.web";
export const proxyFindingId = (appId: string) => `${PROXY_KIND}:${appId}`;
export const webFindingId = (routeId: string) => `${WEB_KIND}:${routeId}`;
/** A move that had to be put back isn't tried again for a day, unless someone asks. */
export const RETRY_AFTER_MS = 24 * 3600_000;

export interface ChatContainer {
  id: string;
  name: string;
}

export interface ChatSite {
  appId: string;
  appName: string;
  kind: ChatServerKind;
  container: ChatContainer;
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
  /** null when the compose file isn't one Gluon wrote for this chat server. */
  ownCompose: (site: ChatSite) => OwnCompose | null;
  readCompose: (appId: string) => Promise<{ content: string; hash: string }>;
  applyCompose: (appId: string, content: string, hash: string) => Promise<{ ok: boolean; message: string }>;
  /** The running chat server once its console answers, or null after a minute. */
  waitForServer: (site: ChatSite) => Promise<ChatContainer | null>;
  /**
   * Points the server's trusted proxies at Caddy (quark.toml, or Prosody's gluon.cfg.lua). Returns
   * the config from before, or null when it already said this.
   */
  trust: (site: ChatSite, t: ChatContainer, addresses: string[]) => Promise<string | null>;
  restoreConfig: (site: ChatSite, t: ChatContainer, text: string) => Promise<unknown>;
  setXmpp: (routeId: string, xmpp: XmppSettings) => Promise<unknown>;
  verify: (route: ChatRoute) => Promise<WebChatResult>;
  /** The app builder's records follow the file, so the next publish keeps Caddy's network. */
  recordPublished: (site: ChatSite, published: string, network: string) => void;
  lastFailure: (appId: string) => number | null;
  raise: (f: FindingInput) => unknown;
  resolve: (id: string) => unknown;
  now: () => number;
  /** Between tries at web chat after the move. */
  pause: (ms: number) => Promise<void>;
}

export type RepairOutcome =
  | { kind: "moved" }
  | { kind: "joined" }
  | { kind: "already" }
  | { kind: "rolled-back"; why: string }
  | { kind: "theirs" }
  | { kind: "no-network" }
  | { kind: "waiting" };

const why = (r: WebChatResult) => [r.bosh.ok ? null : `BOSH: ${r.bosh.problem}`, r.websocket.ok ? null : `WebSocket: ${r.websocket.problem}`].filter(Boolean).join(" ");
const clip = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\.$/, "");
const quoted = (list: string[]) => list.map((a) => `"${a}"`).join(", ");

/** What to change in the compose file, and what Gluon does after, in the words of each server's config. */
function fixSteps(kind: ChatServerKind, network: string, port: number | null, addresses: string[]): string {
  return kind === "quark"
    ? `add the service to the ${network} network, remove the ${port}:5280 port, and set [http] trusted_proxies in quark.toml to ${quoted(addresses)}. Gluon then points the address at the container.`
    : `add the service to the ${network} network and remove the ${port}:5280 port. Gluon then points the address at the container and has Prosody trust only Caddy (${quoted(addresses)}).`;
}

/** For a compose file Gluon didn't write: what to change, in one or two sentences. */
export function theirsFinding(site: ChatSite, route: ChatRoute, caddy: CaddyNet | null): FindingInput {
  const port = route.xmpp.http_port;
  const name = site.appName;
  return {
    id: proxyFindingId(site.appId),
    kind: PROXY_KIND,
    severity: "attention",
    subject: site.appId,
    title: `Web chat on ${route.host} goes through a published port`,
    cause: caddy
      ? `Caddy reaches ${name} through port ${port} on the host, so it sees Docker's gateway instead of Caddy and can turn web chat down. In ${name}'s compose file, ${fixSteps(site.kind, caddy.network, port, caddy.addresses)}`
      : `Caddy reaches ${name} through port ${port} on the host, so it sees Docker's gateway instead of Caddy and can turn web chat down. Put Caddy on a Docker network of its own, and Gluon can move ${name} onto it.`,
    detail: { route: route.id, network: caddy?.network ?? null, caddy: caddy?.addresses ?? [] },
    remedy: { action: "", label: "Open the compose file", href: `/apps/${encodeURIComponent(site.appId)}?tab=compose` },
  };
}

function failedFinding(site: ChatSite, route: ChatRoute, message: string, at: number, compose: boolean): FindingInput {
  return {
    id: proxyFindingId(site.appId),
    kind: PROXY_KIND,
    severity: "attention",
    subject: site.appId,
    title: compose ? `Couldn't move ${site.appName} onto Caddy's network` : `Couldn't send web chat to ${site.appName} on Caddy's network`,
    cause: `${message} Gluon put everything back as it was, so web chat on ${route.host} works as before. It tries again tomorrow.`,
    detail: { route: route.id, failedAt: at },
    remedy: { action: "chat.proxy.retry", label: "Try again", params: { app: site.appId } },
  };
}

async function webAnswers(route: ChatRoute, deps: RepairDeps, tries: number): Promise<WebChatResult | null> {
  let last: WebChatResult | null = null;
  for (let i = 0; i < tries; i++) {
    if (i) await deps.pause(3000);
    last = await deps.verify(route);
    if (last.ok) break;
  }
  return last;
}

/** Keeps the trust setting on Caddy's current address; only for config Gluon writes itself. */
export async function followCaddy(site: ChatSite, route: ChatRoute, deps: Pick<RepairDeps, "caddy" | "ownCompose" | "trust" | "networksOf">): Promise<boolean> {
  if (!route.xmpp.http_host) return false;
  const caddy = await deps.caddy();
  if (!caddy) return false;
  // Prosody's trust lives in gluon.cfg.lua, which Gluon writes; quark.toml only when Gluon set Quark up.
  if (site.kind === "quark" && !deps.ownCompose(site)) return false;
  if (!onNetwork(await deps.networksOf(site.container.id).catch(() => null), caddy.network)) return false;
  return (await deps.trust(site, site.container, caddy.addresses).catch(() => null)) !== null;
}

/**
 * Web chat turned on for a chat server already on Caddy's network: the address goes to the container
 * and its trust follows Caddy straight away, so web chat works as soon as it's on.
 */
export async function webSideOnCaddy(site: ChatSite, route: ChatRoute, deps: Pick<RepairDeps, "caddy" | "ownCompose" | "trust" | "networksOf"> & { save: (xmpp: XmppSettings) => Promise<unknown> }): Promise<boolean> {
  const xmpp: XmppSettings = { ...route.xmpp, http_port: QUARK_CONTAINER_PORTS.http, http_host: site.container.name };
  await deps.save(xmpp);
  return followCaddy(site, { ...route, xmpp }, deps);
}

export async function moveChatToProxy(site: ChatSite, route: ChatRoute, deps: RepairDeps, opts: { force?: boolean; tries?: number } = {}): Promise<RepairOutcome> {
  const tries = opts.tries ?? 5;
  if (route.xmpp.http_host) {
    await followCaddy(site, route, deps);
    deps.resolve(proxyFindingId(site.appId));
    return { kind: "already" };
  }
  if (!route.xmpp.http_port) return { kind: "already" };
  const caddy = await deps.caddy();
  const failed = deps.lastFailure(site.appId);
  const waiting = !opts.force && failed !== null && deps.now() - failed < RETRY_AFTER_MS;

  // Someone already put the chat server on Caddy's network: the address and trust follow, the file stays theirs.
  if (caddy && onNetwork(await deps.networksOf(site.container.id).catch(() => null), caddy.network)) {
    if (waiting) return { kind: "waiting" };
    let before: string | null;
    try {
      before = await deps.trust(site, site.container, caddy.addresses);
    } catch (e) {
      deps.raise(failedFinding(site, route, `${site.appName} didn't take Caddy's address as its proxy (${clip(e)}).`, deps.now(), false));
      return { kind: "rolled-back", why: clip(e) };
    }
    const back = async (message: string) => {
      await deps.setXmpp(route.id, route.xmpp).catch(() => undefined);
      if (before !== null) await deps.restoreConfig(site, site.container, before).catch(() => undefined);
      deps.raise(failedFinding(site, route, message, deps.now(), false));
      return { kind: "rolled-back" as const, why: message };
    };
    try {
      await deps.setXmpp(route.id, { ...route.xmpp, http_host: site.container.name, http_port: QUARK_CONTAINER_PORTS.http });
    } catch (e) {
      return back(`Caddy didn't take the new address (${clip(e)}).`);
    }
    const last = await webAnswers(route, deps, tries);
    if (!last?.ok) return back(`Web chat didn't answer through Caddy afterwards (${last ? why(last) : "not tried"}).`);
    deps.resolve(proxyFindingId(site.appId));
    return { kind: "joined" };
  }

  const own = deps.ownCompose(site);
  const disk = own ? await deps.readCompose(site.appId).catch(() => null) : null;
  const next = own && disk && disk.content === own.published ? attachToProxy(disk.content, caddy?.network ?? "proxy") : null;
  const draft = next && own ? attachToProxy(own.draft, caddy?.network ?? "proxy") : null;
  if (!own || !disk || !next || !draft) {
    deps.raise(theirsFinding(site, route, caddy));
    return { kind: "theirs" };
  }
  if (!caddy) {
    deps.raise(theirsFinding(site, route, null));
    return { kind: "no-network" };
  }
  if (waiting) return { kind: "waiting" };

  const fail = async (message: string, steps: { route?: boolean; config?: string | null; compose?: boolean }) => {
    if (steps.route) await deps.setXmpp(route.id, route.xmpp).catch(() => undefined);
    const t = steps.config || steps.compose ? await deps.waitForServer(site) : null;
    if (t && steps.config) await deps.restoreConfig(site, t, steps.config).catch(() => undefined);
    if (steps.compose) {
      const now = await deps.readCompose(site.appId).catch(() => null);
      if (now && now.content !== disk.content) await deps.applyCompose(site.appId, disk.content, now.hash).catch(() => undefined);
    }
    deps.raise(failedFinding(site, route, message, deps.now(), true));
    return { kind: "rolled-back" as const, why: message };
  };

  const applied = await deps.applyCompose(site.appId, next.text, disk.hash).catch((e: Error) => ({ ok: false, message: e.message }));
  // applyCompose puts the old file back itself when the new one doesn't start.
  if (!applied.ok) return fail(`${site.appName} didn't start on Caddy's network (${applied.message.replace(/\.$/, "")}).`, {});
  const t = await deps.waitForServer(site);
  if (!t || !onNetwork(await deps.networksOf(t.id).catch(() => null), caddy.network)) return fail(`${site.appName} didn't come back on the ${caddy.network} network.`, { compose: true });
  let before: string | null;
  try {
    before = await deps.trust(site, t, caddy.addresses);
  } catch (e) {
    return fail(`${site.appName} didn't take Caddy's address as its proxy (${clip(e)}).`, { compose: true });
  }
  try {
    await deps.setXmpp(route.id, { ...route.xmpp, http_host: t.name, http_port: QUARK_CONTAINER_PORTS.http });
  } catch (e) {
    return fail(`Caddy didn't take the new address (${clip(e)}).`, { config: before, compose: true });
  }
  const last = await webAnswers(route, deps, tries);
  if (!last?.ok) return fail(`Web chat didn't answer through Caddy afterwards (${last ? why(last) : "not tried"}).`, { route: true, config: before, compose: true });
  deps.recordPublished(site, next.text, caddy.network);
  deps.resolve(proxyFindingId(site.appId));
  return { kind: "moved" };
}

/** Web chat through Caddy turned down: in plain words, with what Gluon set. */
export function webFinding(route: ChatRoute, site: Pick<ChatSite, "appId" | "kind" | "appName"> | null, r: WebChatResult, trusted: string[] | null): FindingInput {
  const refused = [r.bosh.problem, r.websocket.problem].some((p) => p && /turned down|ended the BOSH|closed the WebSocket/.test(p));
  const where = site?.kind === "prosody" ? "trusted_proxies in Gluon's gluon.cfg.lua" : "[http] trusted_proxies in quark.toml";
  return {
    id: webFindingId(route.id),
    kind: WEB_KIND,
    severity: "attention",
    subject: site?.appId ?? route.host,
    title: `Web chat doesn't work on ${route.host}`,
    cause: `${why(r)}${refused && trusted ? ` ${site?.appName ?? "The chat server"} should trust Caddy (${trusted.join(", ")}) as its proxy; check ${where}.` : ""}`.trim(),
    detail: { route: route.id, bosh: r.bosh, websocket: r.websocket },
    remedy: site ? { action: "", label: `Open ${site.appName}'s config`, href: `/apps/${encodeURIComponent(site.appId)}?tab=chat` } : { action: "", label: "Check the address", href: `/network?route=${encodeURIComponent(route.id)}` },
  };
}
