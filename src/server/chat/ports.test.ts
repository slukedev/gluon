import { describe, expect, it } from "vitest";
import { parseCompose, parsePortString, readServices } from "@/lib/builder/compose";
import { alternatePortNotes, pickPortSet, QUARK_ALT_PORTS, QUARK_PORT_SETS, QUARK_PORTS, quarkPortsFrom, type QuarkPorts } from "@/lib/chat-ports";
import { asciiName, compareSrv, srvFixes, srvProblem, srvRecordsOf, srvWants, srvZoneLine, type SrvSeen } from "@/lib/chat-srv";
import { publishedPorts, srvFinding } from "./srv-verdict";
import { checkableCompose, installSettings, quarkRecipe } from "./recipe";

const install = { server: "quark" as const, domain: "rustxmpp.example.com", username: "luke", settings: installSettings("rustxmpp.example.com") };

/** What serverChecks does with a compose, against a fixed set of ports in use ("5222/tcp"). */
function clashes(used: Set<string>) {
  return async (ports: QuarkPorts) => {
    const parsed = parseCompose(checkableCompose(quarkRecipe({ ...install, ports }).compose));
    if (!parsed.ok) throw new Error("bad compose");
    return readServices(parsed.doc)
      .flatMap((s) => s.ports)
      .filter((p) => p.raw === null && p.host && used.has(`${p.host}/${p.proto}`))
      .map((p) => `Port ${p.host} is already used by prosody.`);
  };
}

describe("picking Quark's ports", () => {
  it("uses the standard ports when nothing holds them", async () => {
    expect(await pickPortSet(QUARK_PORT_SETS, clashes(new Set()))).toEqual({ ports: QUARK_PORTS, conflicts: [] });
  });

  it("moves to the first alternate set beside Prosody and coturn", async () => {
    const used = new Set(["5222/tcp", "5269/tcp", "5280/tcp", "5281/tcp", "3478/tcp", "3478/udp"]);
    expect((await pickPortSet(QUARK_PORT_SETS, clashes(used))).ports).toEqual(QUARK_ALT_PORTS[0]);
  });

  it("notices a clash anywhere in the relay range", async () => {
    const r = await pickPortSet(QUARK_PORT_SETS, clashes(new Set(["49180/udp", "49230/udp"])));
    expect(r.ports).toEqual(QUARK_ALT_PORTS[1]);
  });

  it("gives up with the standard set's clashes when every set is taken", async () => {
    const r = await pickPortSet(QUARK_PORT_SETS, clashes(new Set(["5222/tcp", "5322/tcp", "5422/tcp"])));
    expect(r).toEqual({ ports: null, conflicts: ["Port 5222 is already used by prosody."] });
  });

  it("stops checking once a set is free", async () => {
    const seen: number[] = [];
    await pickPortSet(QUARK_PORT_SETS, async (p) => (seen.push(p.c2s), p.c2s === 5222 ? ["taken"] : []));
    expect(seen).toEqual([5222, 5322]);
  });
});

describe("writing port ranges out for the check", () => {
  it("lists every relay port and leaves the rest alone", () => {
    const out = checkableCompose('    ports:\n      - "5322:5222"\n      - "49210-49212:49210-49212/udp"\n');
    expect(out).toBe('    ports:\n      - "5322:5222"\n      - "49210:49210/udp"\n      - "49211:49211/udp"\n      - "49212:49212/udp"\n');
    expect(parsePortString("49211:49211/udp")).toMatchObject({ host: 49211, proto: "udp", raw: null });
  });

  it("keeps a range it can't split one to one", () => {
    const line = '      - "1000-1010:2000-2005/udp"';
    expect(checkableCompose(line)).toBe(line);
  });
});

describe("reading the ports back from the running container", () => {
  const alt = QUARK_ALT_PORTS[0]!;
  const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => ({ host: a + i, container: a + i, proto: "udp" as const }));

  it("finds the moved ports and the relay", () => {
    const mappings = [
      { host: 5322, container: 5222, proto: "tcp" as const },
      { host: 5323, container: 5223, proto: "tcp" as const },
      { host: 5369, container: 5269, proto: "tcp" as const },
      { host: 5380, container: 5280, proto: "tcp" as const },
      { host: 3479, container: 3479, proto: "tcp" as const },
      { host: 3479, container: 3479, proto: "udp" as const },
      ...range(49210, 49250),
    ];
    expect(quarkPortsFrom(mappings)).toEqual(alt);
  });

  it("falls back to the standard ports when it can't see any", () => {
    expect(quarkPortsFrom([])).toEqual(QUARK_PORTS);
  });
});

describe("what the person has to set up", () => {
  const alt = QUARK_ALT_PORTS[0]!;

  it("names the SRV records with the moved ports", () => {
    expect(srvWants("rustxmpp.example.com", alt).map(({ name, port, required }) => ({ name, port, required }))).toEqual([
      { name: "_xmpp-client._tcp.rustxmpp.example.com", port: 5322, required: true },
      { name: "_xmpps-client._tcp.rustxmpp.example.com", port: 5323, required: true },
      { name: "_xmpp-server._tcp.rustxmpp.example.com", port: 5369, required: true },
    ]);
  });

  it("says why, which records, and what to forward", () => {
    const [why, dns, router] = alternatePortNotes("rustxmpp.example.com", alt);
    expect(why).toMatch(/^Another chat server already uses the standard chat ports, so Quark uses 5322/);
    expect(dns).toContain("_xmpp-client._tcp.rustxmpp.example.com pointing at rustxmpp.example.com port 5322");
    expect(dns).toContain("_xmpps-client._tcp.rustxmpp.example.com pointing at rustxmpp.example.com port 5323");
    expect(dns).toContain("_xmpp-server._tcp.rustxmpp.example.com pointing at rustxmpp.example.com port 5369");
    expect(router).toBe("On your router, forward TCP 5322, 5323 and 5369, TCP and UDP 3479, and UDP 49210-49250 to this server.");
  });
});

const D = "chat.example.com";
const at = (port: number, target = D, priority = 0, weight = 5): SrvSeen => ({ target, port, priority, weight });
const dns = (m: Record<string, SrvSeen[]>) => (name: string) => m[name] ?? [];

describe("SRV records: what DNS should say against what it says", () => {
  const alt = { c2s: 5322, tls: 5323, s2s: 5369 };

  it("asks for every record when the ports moved and DNS has none", () => {
    const checks = compareSrv(srvWants(D, alt), dns({}));
    expect(checks.map((c) => c.state)).toEqual(["missing", "missing", "missing"]);
    expect(srvProblem(checks, "Quark")).toBe("Chat apps look for port 5222, but Quark is on 5322.");
    expect(srvFixes(checks).map(srvZoneLine)).toEqual([
      "_xmpp-client._tcp.chat.example.com. 3600 IN SRV 0 5 5322 chat.example.com.",
      "_xmpps-client._tcp.chat.example.com. 3600 IN SRV 0 5 5323 chat.example.com.",
      "_xmpp-server._tcp.chat.example.com. 3600 IN SRV 0 5 5369 chat.example.com.",
    ]);
  });

  it("is happy with a standard install that has no records, since apps fall back to the domain", () => {
    const checks = compareSrv(srvWants(D, { c2s: 5222, tls: 5223, s2s: 5269 }), dns({}));
    expect(checks.every((c) => c.state === "ok")).toBe(true);
    expect(srvFixes(checks)).toEqual([]);
  });

  it("catches a standard install whose old records still send apps elsewhere, and only asks to change those", () => {
    const checks = compareSrv(srvWants(D, { c2s: 5222, tls: 5223, s2s: 5269 }), dns({ [`_xmpp-client._tcp.${D}`]: [at(5322, "old.example.net")] }));
    expect(checks[0]!.state).toBe("wrong");
    expect(srvProblem(checks, "Quark")).toBe("DNS sends chat apps to old.example.net port 5322, but Quark is on chat.example.com port 5222.");
    expect(srvFixes(checks).map((w) => w.name)).toEqual([`_xmpp-client._tcp.${D}`]);
  });

  it("judges by the lowest priority: a right record behind a stale one at the top still breaks sign-in", () => {
    const checks = compareSrv(srvWants(D, alt), dns({ [`_xmpp-client._tcp.${D}`]: [at(5322, D, 10), at(5222, D, 0)], [`_xmpps-client._tcp.${D}`]: [at(5323)], [`_xmpp-server._tcp.${D}`]: [at(5369)] }));
    expect(checks.map((c) => c.state)).toEqual(["wrong", "ok", "ok"]);
    // A right record at the top with a fallback lower down is fine.
    const fine = compareSrv(srvWants(D, alt), dns({ [`_xmpp-client._tcp.${D}`]: [at(5322, D, 0), at(5222, "backup.example.com", 20)] }));
    expect(fine[0]!.state).toBe("ok");
  });

  it("treats a target of \".\" as a domain that says it has no chat", () => {
    const checks = compareSrv(srvWants(D, alt), dns({ [`_xmpp-client._tcp.${D}`]: [at(5322, ".")] }));
    expect(checks[0]!.state).toBe("wrong");
    expect(srvProblem(checks, "Quark")).toBe("DNS tells chat apps that chat.example.com offers no chat, but Quark is on port 5322.");
  });

  it("compares targets without caring about case or a trailing dot, but does care about the host", () => {
    const right = compareSrv(srvWants(D, alt), dns({ [`_xmpp-client._tcp.${D}`]: [at(5322, "CHAT.Example.com.")] }));
    expect(right[0]!.state).toBe("ok");
    const elsewhere = compareSrv(srvWants(D, alt), dns({ [`_xmpp-client._tcp.${D}`]: [at(5322, "xmpp.example.com")] }));
    expect(elsewhere[0]!.state).toBe("wrong");
  });

  it("leaves out what isn't offered: no federation, no direct TLS", () => {
    expect(srvWants(D, { c2s: 5322, tls: null, s2s: null }).map((w) => w.service)).toEqual(["xmpp-client"]);
    // Federation alone on a moved port is still worth saying, in its own words.
    const checks = compareSrv(srvWants(D, { c2s: 5222, tls: null, s2s: 5369 }), dns({}));
    expect(srvProblem(checks, "Prosody")).toBe("Other chat servers look for port 5269, but Prosody is on 5369.");
  });

  it("writes international and odd domains the way DNS holds them", () => {
    expect(asciiName("Bücher.Example.")).toBe("xn--bcher-kva.example");
    expect(srvWants("chat.bücher.example", alt)[0]!.name).toBe("_xmpp-client._tcp.chat.xn--bcher-kva.example");
    expect(srvWants("chat.bücher.example", alt)[0]!.target).toBe("chat.xn--bcher-kva.example");
    for (const bad of ["", "localhost", "203.0.113.7", "a b.example.com", "chat.example.com/x", `${"a".repeat(64)}.example.com`]) expect(srvWants(bad, alt)).toEqual([]);
  });

  it("follows the ports the container really publishes, keeping off what the address turned off", () => {
    const maps = [
      { host: 5422, container: 5222, proto: "tcp" },
      { host: 5423, container: 5223, proto: "tcp" },
      { host: 5469, container: 5269, proto: "tcp" },
      { host: 3480, container: 3480, proto: "udp" },
    ];
    expect(publishedPorts(maps, { c2s: 5322, tls: 5323, s2s: 5369 })).toEqual({ c2s: 5422, tls: 5423, s2s: 5469 });
    expect(publishedPorts(maps, { c2s: 5322, tls: null, s2s: null })).toEqual({ c2s: 5422, tls: 5423, s2s: null });
    expect(publishedPorts(null, { c2s: 5322, tls: null, s2s: 5369 })).toEqual({ c2s: 5322, tls: null, s2s: 5369 });
  });
});

describe("the DNS finding", () => {
  const checks = compareSrv(srvWants(D, { c2s: 5322, tls: 5323, s2s: 5369 }), dns({}));

  it("says what's wrong in plain words and carries the records", () => {
    const f = srvFinding({ domain: D, server: "Quark", checks, managed: false, appId: "quark", routeId: "chat-1" })!;
    expect(f).toMatchObject({ id: "chat.srv:chat.example.com", kind: "chat.srv", severity: "fault", title: "Chat apps can't find chat.example.com" });
    expect(f.cause).toBe("Chat apps look for port 5222, but Quark is on 5322. Add these DNS records:");
    expect(srvRecordsOf(f.detail ?? null)).toHaveLength(3);
    expect(f.remedy).toEqual({ action: "", label: "Open the chat server", href: "/apps/quark?tab=chat" });
  });

  it("offers to set them when Cloudflare holds the domain, and says why not when it can't", () => {
    expect(srvFinding({ domain: D, server: "Quark", checks, managed: true, appId: "quark", routeId: "chat-1" })!.remedy).toEqual({ action: "chat.srv.fix", label: "Add the records", params: { domain: D } });
    const blocked = srvFinding({ domain: D, server: "Quark", checks, managed: true, blocked: "Records Gluon didn't make are at _xmpp-client._tcp.chat.example.com.", appId: "quark", routeId: "chat-1" })!;
    expect(blocked.cause).toBe("Chat apps look for port 5222, but Quark is on 5322. Records Gluon didn't make are at _xmpp-client._tcp.chat.example.com.");
    expect(blocked.remedy?.action).toBe("");
  });

  it("is only attention when sign-in works and federation doesn't, and nothing when all is right", () => {
    const s2s = compareSrv(srvWants(D, { c2s: 5222, tls: null, s2s: 5369 }), dns({}));
    expect(srvFinding({ domain: D, server: "Quark", checks: s2s, managed: false, appId: null, routeId: "chat-1" })).toMatchObject({ severity: "attention", title: "Other chat servers can't find chat.example.com", remedy: { href: "/network?route=chat-1" } });
    const fine = compareSrv(srvWants(D, { c2s: 5322, tls: null, s2s: null }), dns({ [`_xmpp-client._tcp.${D}`]: [at(5322)] }));
    expect(srvFinding({ domain: D, server: "Quark", checks: fine, managed: false, appId: null, routeId: "chat-1" })).toBeNull();
  });

  it("reads back only well-formed records from a finding's stored detail", () => {
    expect(srvRecordsOf({ records: [{ name: "x", target: "y", port: 1, priority: 0, weight: 5 }, { name: "x", port: "1" }, null, "nope"] })).toHaveLength(1);
    expect(srvRecordsOf(null)).toEqual([]);
  });
});
