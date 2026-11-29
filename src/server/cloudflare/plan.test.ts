import { describe, expect, it } from "vitest";
import { MARK, plan, planRoutes, wanted, type ExistingRecord, type PlanInput, type PlanRoute } from "./plan";
import { planSrv, routeSrvWants } from "./srv-plan";

const route = (host: string, extra: Partial<PlanRoute> = {}): PlanRoute => ({ host, name: host.split(".")[0]!, enabled: true, web: true, direct: false, ...extra });
const input = (extra: Partial<PlanInput> = {}): PlanInput => ({
  zone: "example.com",
  baseDomain: "example.com",
  routes: [],
  ipv4: "203.0.113.7",
  ipv6: null,
  proxy: true,
  ...extra,
});
let n = 0;
const rec = (name: string, type: string, content: string, proxied: boolean, comment: string | null = MARK): ExistingRecord => ({ id: `r${++n}`, name, type, content, proxied, comment });
const A = (proxied: boolean) => ({ type: "A", content: "203.0.113.7", proxied });

describe("wanted", () => {
  it("proxies the base domain and the wildcard, and gives chat and direct addresses their own unproxied records", () => {
    const { wants } = wanted(input({ routes: [route("photos.example.com"), route("chat.example.com", { web: false }), route("tv.example.com", { direct: true })] }));
    expect(Object.fromEntries(wants.map((w) => [w.name, w.records]))).toEqual({
      "example.com": [A(true)],
      "*.example.com": [A(true)],
      "chat.example.com": [A(false)],
      "tv.example.com": [A(false)],
    });
  });

  it("with the proxy off, the wildcard covers chat and direct names and nothing else needs a record", () => {
    const { wants } = wanted(input({ proxy: false, routes: [route("photos.example.com"), route("chat.example.com", { web: false })] }));
    expect(Object.fromEntries(wants.map((w) => [w.name, w.records]))).toEqual({ "example.com": [A(true)], "*.example.com": [A(false)] });
  });

  it("never proxies a name Cloudflare's free certificate doesn't cover", () => {
    const { wants } = wanted(input({ baseDomain: "home.example.com", ipv6: "2001:db8::7", routes: [route("a.b.example.com"), route("blog.example.com"), route("other.net")] }));
    const byName = Object.fromEntries(wants.map((w) => [w.name, w.records.map((r) => `${r.type}:${r.proxied}`)]));
    expect(byName).toEqual({
      "home.example.com": ["A:true", "AAAA:true"],
      "*.home.example.com": ["A:false", "AAAA:false"],
      "a.b.example.com": ["A:false", "AAAA:false"],
      "blog.example.com": ["A:true", "AAAA:true"],
    });
  });
});

describe("another domain on the same token", () => {
  it("gives a name its own proxied record, with no base domain or wildcard written there", () => {
    const { wants } = wanted(input({ zone: "leech.party", baseDomain: "", routes: [route("media.leech.party"), route("leech.party"), route("chat.leech.party", { web: false })] }));
    expect(Object.fromEntries(wants.map((w) => [w.name, w.records]))).toEqual({
      "media.leech.party": [A(true)],
      "leech.party": [A(true)],
      "chat.leech.party": [A(false)],
    });
  });
});

describe("plan", () => {
  it("creates what's missing, fixes its own stale records and leaves everything else in the zone alone", () => {
    const p = plan(input({ routes: [route("a.b.example.com")] }), [
      rec("example.com", "A", "198.51.100.1", true),
      rec("example.com", "MX", "mail.example.com", false, null),
      rec("mail.example.com", "A", "192.0.2.9", false, null),
    ]);
    expect(p.actions.map((a) => `${a.op} ${a.name} ${a.record.content} ${a.record.proxied}`)).toEqual([
      "update example.com 203.0.113.7 true",
      "create *.example.com 203.0.113.7 true",
      "create a.b.example.com 203.0.113.7 false",
    ]);
  });

  it("won't touch a name held by records it didn't make, until that name is handed over", () => {
    const existing = [rec("example.com", "A", "198.51.100.1", true, null), rec("*.example.com", "A", "203.0.113.7", true, "set by hand")];
    const before = plan(input(), existing);
    expect(before.names.map((x) => x.state)).toEqual(["conflict", "ok"]);
    expect(before.actions).toEqual([]);
    const after = plan(input(), existing, ["example.com"]);
    expect(after.actions).toEqual([{ op: "update", name: "example.com", id: existing[0]!.id, record: A(true) }]);
  });

  it("without an internet address it deletes nothing, not even its own records", () => {
    const existing = [rec("example.com", "A", "203.0.113.7", true), rec("*.example.com", "A", "203.0.113.7", true), rec("tv.example.com", "A", "203.0.113.7", false), rec("gone.deep.example.com", "A", "203.0.113.7", false)];
    const p = plan(input({ ipv4: null, routes: [route("tv.example.com", { direct: true })] }), existing);
    expect(p.actions).toEqual([]);
    expect(p.problems).toHaveLength(1);
  });

  it("replaces a CNAME with an A record, deleting first so Cloudflare accepts it", () => {
    const p = plan(input(), [rec("example.com", "CNAME", "old.example.net", true), rec("*.example.com", "A", "203.0.113.7", true)]);
    expect(p.actions.map((a) => `${a.op} ${a.record.type}`)).toEqual(["delete CNAME", "create A"]);
  });

  it("removes its own record when an address is unpublished, but not a hand-made one at a name it never wanted", () => {
    const p = plan(input(), [
      rec("example.com", "A", "203.0.113.7", true),
      rec("*.example.com", "A", "203.0.113.7", true),
      rec("old.deep.example.com", "A", "203.0.113.7", false),
      rec("keep.deep.example.com", "A", "203.0.113.7", false, null),
    ]);
    expect(p.actions).toEqual([{ op: "delete", name: "old.deep.example.com", id: expect.any(String), record: A(false) }]);
  });

  it("doesn't let someone else's record at a name the wildcard covers go unseen, since it beats the wildcard", () => {
    const base = [rec("example.com", "A", "203.0.113.7", true), rec("*.example.com", "A", "203.0.113.7", true)];
    const stale = rec("photos.example.com", "A", "198.51.100.1", false, null);
    const p = plan(input({ routes: [route("photos.example.com")] }), [...base, stale]);
    expect(p.names.find((x) => x.name === "photos.example.com")).toMatchObject({ state: "conflict", want: [A(true)] });
    expect(p.actions).toEqual([]);
    // Handed over, it's brought in line with the wildcard; Gluon's own leftover there is just removed.
    expect(plan(input({ routes: [route("photos.example.com")] }), [...base, stale], ["photos.example.com"]).actions).toEqual([{ op: "update", name: "photos.example.com", id: stale.id, record: A(true) }]);
    const mine = rec("photos.example.com", "A", "203.0.113.7", true);
    expect(plan(input({ routes: [route("photos.example.com")] }), [...base, mine]).actions).toEqual([{ op: "delete", name: "photos.example.com", id: mine.id, record: A(true) }]);
  });

  it("treats a trailing dot and capitals in Cloudflare's names as the same name", () => {
    const p = plan(input(), [rec("Example.COM.", "A", "203.0.113.7", true), rec("*.example.com", "A", "203.0.113.7", true)]);
    expect(p.actions).toEqual([]);
  });
});

describe("game addresses and other names", () => {
  const base = [rec("example.com", "A", "203.0.113.7", true), rec("*.example.com", "A", "203.0.113.7", true)];

  it("points game addresses straight here, leaning on a kept wildcard instead of a record each", () => {
    const games = [{ host: "survival.mc.example.com", why: "Minecraft" }, { host: "creative.mc.example.com", why: "Minecraft" }, { host: "valheim.example.com", why: "Valheim" }];
    const without = wanted(input({ games }));
    expect(without.wants.filter((w) => w.name.includes("mc") || w.name.startsWith("valheim")).map((w) => `${w.name} ${w.records[0]!.proxied}`)).toEqual([
      "survival.mc.example.com false",
      "creative.mc.example.com false",
      // One level under the base, but the base wildcard is proxied, so a game needs its own record.
      "valheim.example.com false",
    ]);
    const withWild = wanted(input({ games, kept: [{ name: "mc.example.com", proxied: false }, { name: "*.mc.example.com", proxied: false }] }));
    expect(withWild.wants.map((w) => w.name)).toEqual(["example.com", "*.example.com", "*.mc.example.com", "valheim.example.com", "mc.example.com"]);
    expect(withWild.covered.map((c) => c.name)).toEqual(["survival.mc.example.com", "creative.mc.example.com"]);
  });

  it("won't proxy a kept name Cloudflare's certificate doesn't cover, even when asked", () => {
    const { wants } = wanted(input({ kept: [{ name: "*.mc.example.com", proxied: true }, { name: "shop.example.com", proxied: true }] }));
    expect(Object.fromEntries(wants.map((w) => [w.name, w.records[0]!.proxied]))).toMatchObject({ "*.mc.example.com": false, "shop.example.com": true });
  });

  it("leaves names another updater still writes alone, without counting their records as leftovers", () => {
    const theirs = [rec("mc.example.com", "A", "198.51.100.1", false, null), rec("mc.example.com", "AAAA", "2001:db8::1", false, null), rec("old.example.com", "A", "203.0.113.7", false)];
    const p = plan(input({ kept: [{ name: "mc.example.com", proxied: false }], defer: ["mc.example.com", "old.example.com"] }), [...base, ...theirs], ["mc.example.com"]);
    expect(p.actions).toEqual([]);
    expect(p.names.find((n) => n.name === "mc.example.com")).toMatchObject({ state: "deferred", foreign: false });
    expect(p.names.some((n) => n.name === "old.example.com")).toBe(false);
    // Once it stops, Gluon brings the handed-over name in line: one A record, no stale AAAA.
    const after = plan(input({ kept: [{ name: "mc.example.com", proxied: false }] }), [...base, ...theirs], ["mc.example.com"]);
    expect(after.actions.map((a) => `${a.op} ${a.name} ${a.record.type}`)).toEqual(["delete mc.example.com AAAA", "delete old.example.com A", "update mc.example.com A"]);
  });

  it("removes handed-over records once their name is no longer kept, but nobody else's", () => {
    const handed = rec("play.example.com", "A", "203.0.113.7", false, "set by hand");
    const other = rec("other.example.com", "A", "203.0.113.7", false, null);
    const p = plan(input(), [...base, handed, other], ["play.example.com"]);
    expect(p.actions).toEqual([{ op: "delete", name: "play.example.com", id: handed.id, record: A(false) }]);
  });

  it("deletes nothing when the game addresses couldn't be read", () => {
    const mine = rec("survival.mc.example.com", "A", "203.0.113.7", false);
    expect(plan(input({ partial: true }), [...base, mine]).actions).toEqual([]);
    expect(plan(input(), [...base, mine]).actions).toHaveLength(1);
  });
});

describe("wildcards and the names beneath them", () => {
  it("gives a name its own record when something sits beneath it, since the wildcard no longer answers", () => {
    const off = input({ proxy: false, games: [{ host: "mc.example.com", why: "Minecraft" }], kept: [{ name: "*.mc.example.com", proxied: false }] });
    expect(wanted(off).wants.map((w) => w.name)).toContain("mc.example.com");
    // A record beneath it that Gluon doesn't keep counts too.
    const p = plan(input({ proxy: false, games: [{ host: "mc.example.com", why: "Minecraft" }] }), [rec("example.com", "A", "203.0.113.7", true), rec("*.example.com", "A", "203.0.113.7", false), rec("_srv.mc.example.com", "TXT", "x", false, null)]);
    expect(p.actions.map((a) => `${a.op} ${a.name}`)).toEqual(["create mc.example.com"]);
  });

  it("lets a web address keep its proxy when the same name is also kept by hand", () => {
    const { wants, covered } = wanted(input({ routes: [route("shop.example.com")], kept: [{ name: "shop.example.com", proxied: false }] }));
    expect(wants.some((w) => w.name === "shop.example.com")).toBe(false);
    expect(covered.map((c) => c.name)).toEqual(["shop.example.com"]);
  });

  it("still plans a deferred name the wildcard covers, so its records count in the handoff", () => {
    const theirs = rec("photos.example.com", "A", "198.51.100.1", true, null);
    const p = plan(input({ routes: [route("photos.example.com")], defer: ["photos.example.com"] }), [rec("example.com", "A", "203.0.113.7", true), rec("*.example.com", "A", "203.0.113.7", true), theirs]);
    expect(p.names.find((n) => n.name === "photos.example.com")).toMatchObject({ state: "deferred", foreign: true });
    expect(p.actions).toEqual([]);
  });
});

describe("chat SRV records", () => {
  const D = "chat.example.com";
  const chatRoute = (ports: { c2s: number; tls?: number | null; s2s: number | null }, extra: Record<string, unknown> = {}) => ({
    type: "subdomain",
    enabled: true,
    host: D,
    backend: { port: ports.c2s },
    xmpp: { s2s_port: ports.s2s, tls_port: ports.tls ?? null },
    ...extra,
  });
  const srv = (name: string, port: number, comment: string | null = MARK, target = D, priority = 0, weight = 5) => ({ id: `s${++n}`, name, comment, srv: { priority, weight, port, target } });
  const C = `_xmpp-client._tcp.${D}`;
  const T = `_xmpps-client._tcp.${D}`;
  const S = `_xmpp-server._tcp.${D}`;

  it("creates every record for a chat server on moved ports, and none for a standard one", () => {
    const alt = planSrv(routeSrvWants([chatRoute({ c2s: 5322, tls: 5323, s2s: 5369 })]), []);
    expect(alt.actions).toEqual([
      { op: "create", name: C, data: { priority: 0, weight: 5, port: 5322, target: D } },
      { op: "create", name: T, data: { priority: 0, weight: 5, port: 5323, target: D } },
      { op: "create", name: S, data: { priority: 0, weight: 5, port: 5369, target: D } },
    ]);
    const std = planSrv(routeSrvWants([chatRoute({ c2s: 5222, tls: 5223, s2s: 5269 })]), []);
    expect(std.actions).toEqual([]);
    expect(std.names.map((x) => x.state)).toEqual(["skip", "skip", "skip"]);
  });

  it("ignores addresses that are off, and isn't fooled by non-chat routes", () => {
    expect(routeSrvWants([chatRoute({ c2s: 5322, s2s: null }, { enabled: false }), { type: "subdomain", host: "web.example.com", backend: { port: 8080 } }, { type: "path", host: D }])).toEqual([]);
  });

  it("moves its own records when the ports change, and removes its own duplicates", () => {
    const p = planSrv(routeSrvWants([chatRoute({ c2s: 5422, s2s: null })]), [srv(C, 5322), srv(C, 5222)]);
    expect(p.actions.map((a) => a.op)).toEqual(["delete", "update"]);
    expect(p.actions[1]).toMatchObject({ op: "update", name: C, data: { port: 5422 } });
  });

  it("leaves records it didn't make alone when they point elsewhere, but takes them as right when they agree", () => {
    const wants = routeSrvWants([chatRoute({ c2s: 5322, s2s: 5369 })]);
    const p = planSrv(wants, [srv(C, 5222, null), srv(S, 5369, "made by hand", D, 0, 10)]);
    expect(p.actions).toEqual([]);
    expect(p.names.find((x) => x.name === C)?.state).toBe("conflict");
    // Same place, different weight: apps land in the same spot, so nobody's record is rewritten.
    expect(p.names.find((x) => x.name === S)?.state).toBe("ok");
  });

  it("rewrites a name the admin handed to Gluon like one of its own", () => {
    const p = planSrv(routeSrvWants([chatRoute({ c2s: 5322, s2s: null })]), [srv(C, 5222, null)], [C.toUpperCase()]);
    expect(p.actions).toMatchObject([{ op: "update", name: C, data: { port: 5322 } }]);
  });

  it("fixes its own stale record on a standard install instead of skipping it", () => {
    const p = planSrv(routeSrvWants([chatRoute({ c2s: 5222, s2s: 5269 })]), [srv(C, 5322)]);
    expect(p.actions).toMatchObject([{ op: "update", name: C, data: { port: 5222 } }]);
  });

  it("cleans up its own chat records once federation is off or the address is gone, and nobody else's", () => {
    const p = planSrv(routeSrvWants([chatRoute({ c2s: 5322, s2s: null })]), [
      srv(C, 5322),
      srv(S, 5369),
      srv("_xmpp-server._tcp.old.example.com", 5369),
      srv("_xmpp-server._tcp.theirs.example.com", 5269, null),
      srv("_sip._tcp.example.com", 5060),
    ]);
    expect(p.actions.map((a) => `${a.op} ${a.name}`)).toEqual([`delete ${S}`, "delete _xmpp-server._tcp.old.example.com"]);
  });

  it("matches international domains in their ASCII form", () => {
    const p = planSrv(routeSrvWants([{ ...chatRoute({ c2s: 5322, s2s: null }), host: "chat.bücher.example" }]), [srv("_xmpp-client._tcp.chat.xn--bcher-kva.example", 5322, MARK, "chat.xn--bcher-kva.example")]);
    expect(p.actions).toEqual([]);
    expect(p.names[0]!.state).toBe("ok");
  });
});

describe("chat names and the call relay", () => {
  const routes = planRoutes(
    [
      { type: "subdomain", host: "talk.example.com", name: "Chat", xmpp: {} },
      { type: "subdomain", host: "photos.example.com", name: "Photos" },
      { type: "redirect", name: "Short" },
    ],
    [{ host: "turn.example.com" }, { host: "talk.example.com" }],
  );

  it("gives the chat domain and the relay's own name DNS-only records, even with web names proxied", () => {
    expect(routes.map((r) => [r.host, r.web])).toEqual([
      ["talk.example.com", false],
      ["photos.example.com", true],
      ["turn.example.com", false],
    ]);
    const { wants } = wanted(input({ routes }));
    expect(Object.fromEntries(wants.map((w) => [w.name, w.records]))).toMatchObject({ "talk.example.com": [A(false)], "turn.example.com": [A(false)], "*.example.com": [A(true)] });
  });

  it("turns its own proxied chat record DNS-only, but leaves someone else's proxied one as a conflict until it's handed over", () => {
    const mine = plan(input({ routes }), [rec("talk.example.com", "A", "203.0.113.7", true)]);
    expect(mine.names.find((x) => x.name === "talk.example.com")!.actions).toEqual([{ op: "update", name: "talk.example.com", id: expect.any(String), record: A(false) }]);
    const theirs = [rec("talk.example.com", "A", "203.0.113.7", true, null)];
    const p = plan(input({ routes }), theirs);
    expect(p.names.find((x) => x.name === "talk.example.com")).toMatchObject({ state: "conflict", have: [A(true)], actions: [] });
    expect(plan(input({ routes }), theirs, ["talk.example.com"]).names.find((x) => x.name === "talk.example.com")!.actions).toEqual([{ op: "update", name: "talk.example.com", id: theirs[0]!.id, record: A(false) }]);
  });

  it("keeps the relay's record while the chat servers' settings aren't known", () => {
    const left = [rec("turn.example.com", "A", "203.0.113.7", false)];
    const deletes = (p: ReturnType<typeof plan>) => p.actions.filter((a) => a.op === "delete").map((a) => a.name);
    expect(deletes(plan(input({ routes: planRoutes([]), partial: true }), left))).toEqual([]);
    expect(deletes(plan(input({ routes: planRoutes([]) }), left))).toEqual(["turn.example.com"]);
  });
});
