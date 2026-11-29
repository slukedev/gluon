import "server-only";
import { registerCheck, registerRemedy } from "../alerts/engine";
import { AppError } from "../errors";
import { getFinding, listAllOpen, raise, resolveMissing } from "../findings";
import { tryReadConfig } from "../caddy/routes";
import { inZone } from "../cloudflare/plan";
import { resolveName } from "../network/probes";
import { lastStatus } from "../network/status";
import { asciiName } from "@/lib/chat-srv";
import { CHAT_SERVER_NAME } from "@/lib/chat-types";
import { chatApps, chatSnapshot } from "./backend";
import { chatSeenAge } from "./seen";
import { portsFinding, PORTS_KIND, proxyFinding, PROXY_KIND, proxyFindingId, proxyVia } from "./router-verdict";

/**
 * In the background, every few minutes and soon after a chat server's ports or settings change:
 * keeps Gluon's own router forwards for chat in step, says which ports the router doesn't forward,
 * and which chat names Cloudflare's proxy is in front of.
 */

const SEEN_MS = 9 * 60_000;

const stillOpen = (kind: string) => new Set(listAllOpen().filter((f) => f.kind === kind).map((f) => f.id));

/** Reads each running chat server's settings when Gluon hasn't for a while (the chat page usually has). */
async function refreshSeen() {
  for (const { app } of await chatApps({ running: true }).catch(() => [])) {
    if (chatSeenAge(app.id) > SEEN_MS) await chatSnapshot(app.id).catch(() => undefined);
  }
}

async function checkPorts() {
  const svc = await import("../router/service");
  let state: Awaited<ReturnType<typeof svc.syncChatForwards>>;
  try {
    state = await svc.syncChatForwards();
  } catch (e) {
    // The router didn't answer this time: what was found before still stands.
    console.warn("[gluon] chat ports: couldn't read the router", e instanceof Error ? e.message : e);
    return;
  }
  const open = new Set<string>();
  if (state) {
    const kinds = new Map((await chatApps().catch(() => [])).map((c) => [c.app.id, CHAT_SERVER_NAME[c.kind]]));
    const groups = new Map<string, typeof state.needs>();
    for (const n of state.needs) {
      const g = n.appId ?? n.domain;
      if (g) groups.set(g, [...(groups.get(g) ?? []), n]);
    }
    for (const [group, needs] of groups) {
      const domain = needs.find((n) => n.domain)?.domain;
      if (!domain) continue;
      const appId = needs[0]!.appId;
      const f = portsFinding({ group, appId, domain, server: (appId && kinds.get(appId)) || "the chat server", model: state.model, needs });
      if (!f) continue;
      raise(f);
      open.add(f.id);
    }
  }
  resolveMissing(PORTS_KIND, open);
}

async function checkProxies() {
  const cfg = tryReadConfig();
  const { needsDetail } = await import("../router/service");
  const { addressSyncState } = await import("../cloudflare/service");
  const chat = (await needsDetail()).chat;
  const names = new Map<string, { domain: string; relay: boolean; appId: string | null }>();
  for (const r of cfg?.routes ?? []) {
    const d = r.type === "subdomain" && r.enabled !== false && r.xmpp ? asciiName(r.host) : null;
    if (d && !names.has(d)) names.set(d, { domain: d, relay: false, appId: r.type === "subdomain" ? (r.app ?? null) : null });
  }
  for (const t of chat.turnHosts) if (!names.has(t.host)) names.set(t.host, { domain: t.domain, relay: true, appId: t.appId });
  const cf = addressSyncState();
  const publicIp = lastStatus()?.publicIp ?? { v4: null, v6: [] };
  const before = stillOpen(PROXY_KIND);
  const open = new Set<string>();
  for (const [name, v] of names) {
    const holds = cf.connected && cf.zones.some((z) => inZone(name, z.name.toLowerCase()));
    const dns = holds ? null : await resolveName(name, publicIp).catch(() => null);
    const via = proxyVia(name, { holds, names: cf.names }, dns && dns.status !== "error" ? dns.proxied : null);
    if (via === "unknown") {
      if (before.has(proxyFindingId(name))) open.add(proxyFindingId(name));
      continue;
    }
    if (!via) continue;
    const f = proxyFinding({ name, ...v, via, connected: cf.connected });
    raise(f);
    open.add(f.id);
  }
  resolveMissing(PROXY_KIND, open);
}

type G = typeof globalThis & { __gluonChatRouter?: { busy: Promise<void> | null; timer: ReturnType<typeof setTimeout> | null } };
const st = () => ((globalThis as G).__gluonChatRouter ??= { busy: null, timer: null });

/** One pass at a time; callers that arrive meanwhile share it. */
export function runChatRouter(): Promise<void> {
  const s = st();
  s.busy ??= (async () => {
    await refreshSeen();
    await checkPorts();
    await checkProxies();
  })().finally(() => {
    s.busy = null;
  });
  return s.busy;
}

/** Soon, coalescing a burst of changes (a save that moves several ports). */
export function scheduleChatRouter(ms = 5_000) {
  const s = st();
  if (s.timer) clearTimeout(s.timer);
  s.timer = setTimeout(() => {
    s.timer = null;
    void runChatRouter().catch((e: unknown) => console.warn("[gluon] chat ports check failed", e));
  }, ms);
  s.timer.unref?.();
}

registerCheck("chat-router", 10 * 60_000, () => runChatRouter());

registerRemedy("chat.ports.fix", {
  recent: true,
  async run({ user, params, where }) {
    if (user.role !== "admin") throw new AppError("forbidden", "Only admins can change the router.", 403);
    const appId = typeof params.app === "string" ? params.app : "";
    if (!appId) throw new AppError("invalid", "Which chat server?", 400);
    const { forwardChat } = await import("../router/service");
    const { done } = await forwardChat(user, where, appId);
    return { message: done.length ? `${done.join(". ")}.` : "Everything was already forwarded." };
  },
});

registerRemedy("chat.proxy.fix", {
  recent: true,
  async run({ user, params, where }) {
    if (user.role !== "admin") throw new AppError("forbidden", "Only admins can change DNS records.", 403);
    const name = asciiName(String(params.name ?? ""));
    const cf = await import("../cloudflare/service");
    const state = cf.addressSyncState();
    const n = name ? state.names?.find((x) => x.name === name) : undefined;
    // Only a chat name the check flagged: this isn't a way to take over any name in the zone.
    if (!name || !n || getFinding(proxyFindingId(name))?.resolvedAt !== null) throw new AppError("not_found", "Gluon doesn't keep that name in Cloudflare any more.", 404);
    if (n.state !== "conflict") return { message: `${name} is already DNS-only.` };
    await cf.adopt(user, where, [name]);
    const after = cf.addressSyncState().names?.find((x) => x.name === name);
    if (after && (after.state === "error" || after.state === "conflict")) throw new AppError("cloudflare_refused", after.message ?? `Cloudflare didn't take the change for ${name}.`, 502);
    return { message: `${name} is DNS-only now. Chat apps reach it within a few minutes.` };
  },
});
