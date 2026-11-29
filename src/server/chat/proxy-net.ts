import net from "node:net";

/**
 * Caddy has to reach the chat server's web side on a network they share. Through a published host
 * port the chat server sees Docker's gateway instead of Caddy, and the gateway stands for every
 * process on the host, so it can never be the address that's trusted to say a request was HTTPS.
 */

export interface CaddyNet {
  /** The Docker network Caddy and the chat server share. */
  network: string;
  /** Caddy's own addresses on it: the only ones the chat server trusts as its proxy. */
  addresses: string[];
}

export interface NetworkEntry {
  IPAddress?: string;
  GlobalIPv6Address?: string;
  Gateway?: string;
}

const BUILT_IN = new Set(["bridge", "host", "none"]);

/** A user-made network Caddy is on ("proxy" when there is one), with its addresses there. */
export function pickCaddyNetwork(networks: Record<string, NetworkEntry> | null | undefined, preferred = "proxy"): CaddyNet | null {
  const names = Object.keys(networks ?? {})
    .filter((n) => !BUILT_IN.has(n) && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(n))
    .sort((a, b) => (a === preferred ? -1 : b === preferred ? 1 : a.localeCompare(b)));
  for (const name of names) {
    const e = networks![name]!;
    const addresses = [e.IPAddress, e.GlobalIPv6Address].filter((a): a is string => !!a && net.isIP(a) !== 0 && a !== e.Gateway);
    if (addresses.length) return { network: name, addresses };
  }
  return null;
}

/** The container joined `network`, by its Docker network settings. */
export const onNetwork = (networks: Record<string, unknown> | null | undefined, network: string) => !!networks && Object.hasOwn(networks, network);

export interface CaddyRef {
  name: string;
  /** Its container id when known; a recreated Caddy has a new one, which its start event announces. */
  id: string | null;
}

/** Docker events that can change Caddy's address: it started (again), was renamed, or joined or left a network. */
export function isCaddyEvent(e: { type: string; action: string; id: string; attrs: Record<string, string> }, caddy: CaddyRef): boolean {
  if (e.type === "container") {
    if (e.action === "rename") return e.attrs.name === caddy.name || (e.attrs.oldName ?? "").replace(/^\//, "") === caddy.name || (!!caddy.id && e.id === caddy.id);
    return (e.action === "start" || e.action === "restart" || e.action === "unpause") && (e.attrs.name === caddy.name || (!!caddy.id && e.id === caddy.id));
  }
  if (e.type === "network") return (e.action === "connect" || e.action === "disconnect") && !!caddy.id && e.attrs.container === caddy.id;
  return false;
}

/** Runs `fn` once things go quiet for `ms`: a recreated Caddy sends several events in a row. */
export function debounce(fn: () => void, ms: number): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      fn();
    }, ms);
    timer.unref?.();
  };
}
