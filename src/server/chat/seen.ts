import "server-only";
import { asciiName } from "@/lib/chat-srv";
import type { ChatSnapshot } from "@/lib/chat-types";
import { getState, setState } from "../notify/state";
import type { HostSeen } from "./port-needs";

/**
 * What each chat server last said about federation and calls, kept from every snapshot (the chat
 * page polls them) so router and DNS work needn't ask the chat server. Stored too, so a restart or
 * a stopped chat server doesn't make its ports look unneeded.
 */

type Seen = { at: number; hosts: Map<string, HostSeen> };
type G = typeof globalThis & { __gluonChatSeen?: Map<string, Seen> };
const mem = () => ((globalThis as G).__gluonChatSeen ??= new Map());
const key = (appId: string) => `chat.seen:${appId}`;

export function noteChatSeen(appId: string, snap: Pick<ChatSnapshot, "hosts">) {
  const hosts = new Map<string, HostSeen>();
  for (const h of snap.hosts) hosts.set(asciiName(h.host) ?? h.host.toLowerCase(), { federation: !!h.settings.federation, calls: !!h.settings.calls?.on, relayHost: h.settings.calls?.host || h.host });
  const before = JSON.stringify([...(stored(appId)?.hosts ?? [])]);
  mem().set(appId, { at: Date.now(), hosts });
  if (JSON.stringify([...hosts]) === before) return;
  setState(key(appId), [...hosts]);
  // A port or the relay's name came or went: the router and DNS follow soon, not at the next pass.
  void import("./router-check").then((m) => m.scheduleChatRouter()).catch(() => undefined);
  void import("../cloudflare/service").then((m) => m.scheduleSync()).catch(() => undefined);
}

function stored(appId: string): Seen | undefined {
  const hit = mem().get(appId);
  if (hit) return hit;
  const rows = getState<[string, HostSeen][]>(key(appId));
  if (!Array.isArray(rows)) return undefined;
  const seen = { at: 0, hosts: new Map(rows) };
  mem().set(appId, seen);
  return seen;
}

export const chatSeen = (appId: string) => stored(appId)?.hosts;
/** How long since the chat server itself last said; Infinity when only the stored answer is known. */
export const chatSeenAge = (appId: string) => {
  const s = stored(appId);
  return s && s.at ? Date.now() - s.at : Infinity;
};
