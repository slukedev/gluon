import { asciiName, srvFixes, srvProblem, type ChatPublished, type SrvCheck } from "@/lib/chat-srv";
import type { FindingInput } from "../findings";

/** Pure: the chat domain's DNS check turned into a finding, or null when apps can find the server. */

export const SRV_KIND = "chat.srv";
export const srvFindingId = (domain: string) => `${SRV_KIND}:${asciiName(domain) ?? domain}`;

export interface SrvVerdictInput {
  domain: string;
  /** Quark, Prosody, or the address's name for a chat server Gluon didn't install. */
  server: string;
  checks: SrvCheck[];
  /** Cloudflare holds the domain and Gluon may write there. */
  managed: boolean;
  appId: string | null;
  routeId: string;
  /** Cloudflare couldn't take the records, in its words (one Gluon didn't make is in the way). */
  blocked?: string | null;
}

export function srvFinding(v: SrvVerdictInput): FindingInput | null {
  const problem = srvProblem(v.checks, v.server);
  if (!problem) return null;
  const records = srvFixes(v.checks);
  const signIn = v.checks.some((c) => c.service === "xmpp-client" && c.state !== "ok");
  const stale = v.checks.some((c) => c.state === "wrong");
  const title = signIn ? (stale ? `DNS sends chat apps to the wrong place for ${v.domain}` : `Chat apps can't find ${v.domain}`) : `Other chat servers can't find ${v.domain}`;
  const ask = v.blocked ? v.blocked : v.managed ? "Gluon can set these DNS records in Cloudflare:" : stale ? "Change these DNS records:" : "Add these DNS records:";
  const fix = v.managed && !v.blocked;
  return {
    id: srvFindingId(v.domain),
    kind: SRV_KIND,
    severity: signIn ? "fault" : "attention",
    subject: v.domain,
    title,
    cause: `${problem} ${ask}`,
    detail: { domain: v.domain, route: v.routeId, records },
    remedy: fix
      ? { action: "chat.srv.fix", label: stale ? "Fix the records" : "Add the records", params: { domain: v.domain } }
      : { action: "", label: v.appId ? "Open the chat server" : "Open the address", href: v.appId ? `/apps/${encodeURIComponent(v.appId)}?tab=chat` : `/network?route=${encodeURIComponent(v.routeId)}` },
  };
}

/**
 * The host ports a chat container really publishes for 5222, 5223 and 5269, falling back to what
 * the address on Network says. Federation and direct TLS stay off when the address has them off.
 */
export function publishedPorts(mappings: { host: number; container: number; proto: string }[] | null, route: { c2s: number; tls: number | null; s2s: number | null }): ChatPublished {
  const hostOf = (container: number) => mappings?.find((m) => m.proto === "tcp" && m.container === container && m.host > 0)?.host ?? null;
  return {
    c2s: hostOf(5222) ?? route.c2s,
    tls: hostOf(5223) ?? route.tls,
    s2s: route.s2s === null ? null : (hostOf(5269) ?? route.s2s),
  };
}
