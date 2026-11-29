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
