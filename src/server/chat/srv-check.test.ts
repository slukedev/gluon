import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoutesConfig } from "../caddy/routes";
import type { AppSummary } from "../docker/apps";
import type { SrvSeen } from "@/lib/chat-srv";
import type { SrvSyncName } from "@/lib/cloudflare-types";

// A real findings table, so the finding's whole life is what the person would see.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gluon-chat-dns-"));
process.env.GLUON_DATA = dir;

vi.mock("../alerts/engine", () => ({ registerCheck: () => undefined, registerRemedy: () => undefined }));
vi.mock("../network/routes-service", () => ({ saveRoutesAsGluon: async () => undefined }));
vi.mock("../network/xmpp-probe", () => ({ resolveSrv: async () => ({ records: [], error: null }) }));
vi.mock("../docker/apps", () => ({ listApps: async () => [] }));

type Check = typeof import("./srv-check");
type Findings = typeof import("../findings");
type Db = typeof import("../db");
let c: Check;
let f: Findings;
let db: Db;

beforeAll(async () => {
  db = await import("../db");
  f = await import("../findings");
  c = await import("./srv-check");
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const D = "chat.example.com";
const ID = `chat.srv:${D}`;
const T0 = 1_700_000_000_000;

function routes(ports: { c2s: number; s2s: number | null; tls?: number }): RoutesConfig {
  return {
    base_domain: "example.com",
    fallback: { name: "Home", backend: { host: "host.docker.internal", port: 80, tls: false } },
    routes: [{ id: "chat-1", type: "subdomain", name: "Chat", enabled: true, app: "quark", host: D, backend: { host: "host.docker.internal", port: ports.c2s, tls: false }, xmpp: { s2s_port: ports.s2s, http_port: 5280, http_host: "quark-quark-1", tls_port: ports.tls ?? null, cert_sync: null } }],
  };
}

const quark = (maps: [number, number][]): AppSummary =>
  ({ id: "quark", name: "Quark", containers: [{ id: "c1", name: "quark-quark-1", image: "ghcr.io/slukedev/quark:edge", state: "running", ports: maps.map(([host, container]) => ({ host, container, proto: "tcp" })) }] }) as unknown as AppSummary;

function deps(o: { cfg: RoutesConfig; apps?: AppSummary[]; dns?: Record<string, SrvSeen[]>; dnsDown?: boolean; cf?: { connected: boolean; zones: { name: string }[]; srv: SrvSyncName[] | null }; now?: number }) {
  const saved: RoutesConfig["routes"][] = [];
  let cfg = o.cfg;
  const d: import("./srv-check").SrvDeps = {
    config: () => cfg,
    apps: async () => o.apps ?? [],
    resolve: async (name) => (o.dnsDown ? { records: [], error: "ETIMEOUT" } : { records: o.dns?.[name] ?? [], error: null }),
    cloudflare: async () => o.cf ?? { connected: false, zones: [], srv: null },
    savePorts: async (change) => {
      const next = change(cfg.routes);
      saved.push(next);
      cfg = { ...cfg, routes: next };
    },
    now: () => o.now ?? T0,
  };
  return { d, saved, cfg: () => cfg };
}

const at = (port: number, target = D): SrvSeen => ({ target, port, priority: 0, weight: 5 });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  db.run("DELETE FROM findings");
  const g = globalThis as { __gluonChatDns?: unknown };
  delete g.__gluonChatDns;
});

describe("the chat DNS check", () => {
  it("raises a finding with the records for moved ports, then clears it once DNS has them", async () => {
    const alt = routes({ c2s: 5322, s2s: 5369, tls: 5323 });
    const apps = [quark([[5322, 5222], [5323, 5223], [5369, 5269]])];
    await c.checkChatDns(deps({ cfg: alt, apps }).d);
    const open = f.getFinding(ID)!;
    expect(open).toMatchObject({ kind: "chat.srv", severity: "fault", title: `Chat apps can't find ${D}`, cause: "Chat apps look for port 5222, but Quark is on 5322. Add these DNS records:" });
    expect((open.detail?.records as unknown[]).length).toBe(3);

    // Later the lookups are cached, so a fresh answer is asked for by name, as the fix does.
    const fixed = { [`_xmpp-client._tcp.${D}`]: [at(5322)], [`_xmpps-client._tcp.${D}`]: [at(5323)], [`_xmpp-server._tcp.${D}`]: [at(5369)] };
    await c.checkChatDns(deps({ cfg: alt, apps, dns: fixed }).d, { fresh: Object.keys(fixed) });
    expect(f.getFinding(ID)!.resolvedAt).toBe(T0);
  });

  it("keeps an open finding as it is while DNS doesn't answer, rather than calling it fixed", async () => {
    const alt = routes({ c2s: 5322, s2s: null });
    await c.checkChatDns(deps({ cfg: alt }).d);
    expect(f.getFinding(ID)!.resolvedAt).toBeNull();
    vi.setSystemTime(T0 + 20 * 60_000);
    const views = await c.checkChatDns(deps({ cfg: alt, dnsDown: true, now: T0 + 20 * 60_000 }).d);
    expect(f.getFinding(ID)!.resolvedAt).toBeNull();
    expect(views[0]!.checks?.[0]?.state).toBe("missing");
    expect(views[0]!.checkedAt).toBe(T0);
  });

  it("speaks up about stale records on a standard install, and resolves when the address goes away", async () => {
    const std = routes({ c2s: 5222, s2s: 5269 });
    await c.checkChatDns(deps({ cfg: std, dns: { [`_xmpp-client._tcp.${D}`]: [at(5322, "old.example.net")] } }).d);
    expect(f.getFinding(ID)).toMatchObject({ title: `DNS sends chat apps to the wrong place for ${D}`, cause: "DNS sends chat apps to old.example.net port 5322, but the chat server is on chat.example.com port 5222. Change these DNS records:" });
    await c.checkChatDns(deps({ cfg: { ...std, routes: [] } }).d);
    expect(f.getFinding(ID)!.resolvedAt).not.toBeNull();
  });

  it("offers Cloudflare's fix when it holds the domain, and trusts Cloudflare's own answer while resolvers still cache the old one", async () => {
    const alt = routes({ c2s: 5322, s2s: null });
    const zones = [{ name: "example.com" }];
    await c.checkChatDns(deps({ cfg: alt, cf: { connected: true, zones, srv: null } }).d);
    expect(f.getFinding(ID)!.remedy).toEqual({ action: "chat.srv.fix", label: "Add the records", params: { domain: D } });
    await c.checkChatDns(deps({ cfg: alt, cf: { connected: true, zones, srv: [{ name: `_xmpp-client._tcp.${D}`, zone: "example.com", state: "changed", message: null }] } }).d);
    expect(f.getFinding(ID)!.resolvedAt).not.toBeNull();
  });

  it("explains a record someone else made in Cloudflare instead of offering a fix that can't work", async () => {
    const alt = routes({ c2s: 5322, s2s: null });
    const blocked: SrvSyncName = { name: `_xmpp-client._tcp.${D}`, zone: "example.com", state: "conflict", message: `Records Gluon didn't make are at _xmpp-client._tcp.${D}. Change or remove them in Cloudflare, and Gluon adds its own.` };
    await c.checkChatDns(deps({ cfg: alt, dns: { [`_xmpp-client._tcp.${D}`]: [at(5222)] }, cf: { connected: true, zones: [{ name: "example.com" }], srv: [blocked] } }).d);
    const open = f.getFinding(ID)!;
    expect(open.cause).toBe(`DNS sends chat apps to chat.example.com port 5222, but the chat server is on chat.example.com port 5322. ${blocked.message}`);
    expect(open.remedy?.action).toBe("");
  });

  it("follows the container when its ports were changed in the compose file", async () => {
    const w = deps({ cfg: routes({ c2s: 5322, s2s: 5369, tls: 5323 }), apps: [quark([[5422, 5222], [5423, 5223], [5469, 5269]])] });
    const views = await c.checkChatDns(w.d);
    expect(w.saved).toHaveLength(1);
    const r = w.cfg().routes[0]!;
    expect(r.type === "subdomain" && { c2s: r.backend.port, s2s: r.xmpp?.s2s_port, tls: r.xmpp?.tls_port, host: r.xmpp?.http_host }).toEqual({ c2s: 5422, s2s: 5469, tls: 5423, host: "quark-quark-1" });
    expect(views[0]!.wants.map((x) => x.port)).toEqual([5422, 5423, 5469]);
    // Nothing moved the second time round.
    await c.checkChatDns(w.d);
    expect(w.saved).toHaveLength(1);
  });

  it("shows the page the last answer and never looks anything up for it", async () => {
    const alt = routes({ c2s: 5322, s2s: null });
    const first = c.chatDnsFor("quark", alt);
    expect(first[0]).toMatchObject({ domain: D, checks: null, fixes: [{ name: `_xmpp-client._tcp.${D}`, port: 5322 }] });
    await c.checkChatDns(deps({ cfg: alt }).d);
    expect(c.chatDnsFor("quark", alt)[0]!.checks?.[0]?.state).toBe("missing");
    expect(c.chatDnsFor("someone-else", alt)).toEqual([]);
  });
});
