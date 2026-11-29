import { describe, expect, it } from "vitest";
import type { FindingInput } from "../findings";
import type { XmppSettings } from "../caddy/routes";
import { moveQuarkToProxy, proxyFindingId, RETRY_AFTER_MS, webFinding, type ChatRoute, type RepairDeps } from "./proxy-repair";
import { boshBody, judgeBosh, judgeWs, readFrames, wsFrame, type WebChatResult } from "./web-probe";

const CADDY = { network: "proxy", addresses: ["172.30.0.2"] };
const T0 = 1_700_000_000_000;

const published = `# Quark, made with Gluon's app builder.

services:
  quark:
    image: ghcr.io/slukedev/quark:edge
    ports:
      - "5322:5222"
      - "5380:5280"
name: quark
`;
const draft = `# Quark, the chat (XMPP) server, set up by Gluon.
services:
  quark:
    image: ghcr.io/slukedev/quark:edge
    ports:
      - "5322:5222"
      # Web chat
      - "5380:5280"
`;

const route = (xmpp: Partial<XmppSettings> = {}): ChatRoute => ({
  id: "chat-1",
  type: "subdomain",
  name: "Chat",
  enabled: true,
  app: "quark",
  host: "chat.example.com",
  backend: { host: "host.docker.internal", port: 5322, tls: false },
  xmpp: { s2s_port: 5369, http_port: 5380, cert_sync: { container: "quark-quark-1", dir: "/etc/quark/certs" }, ...xmpp },
});

const good: WebChatResult = { ok: true, bosh: { ok: true, problem: null }, websocket: { ok: true, problem: null } };
const refused: WebChatResult = { ok: false, bosh: { ok: false, problem: "The chat server ended the BOSH session straight away (policy-violation)." }, websocket: { ok: true, problem: null } };

/** Everything the move touches, kept in memory and logged in order. */
function world(o: { own?: boolean; disk?: string; verify?: WebChatResult[]; caddy?: typeof CADDY | null; up?: boolean; networks?: string[]; trustFails?: boolean; failedAt?: number | null } = {}) {
  const log: string[] = [];
  const findings = new Map<string, FindingInput>();
  const state = { disk: o.disk ?? published, toml: '[server]\ndomain = "chat.example.com"\n', xmpp: route().xmpp as XmppSettings, recorded: null as null | { published: string; network: string } };
  const results = [...(o.verify ?? [good])];
  const deps: RepairDeps = {
    caddy: async () => (o.caddy === undefined ? CADDY : o.caddy),
    networksOf: async () => Object.fromEntries((o.networks ?? (state.disk.includes("- proxy") ? ["quark_default", "proxy"] : ["quark_default"])).map((n) => [n, {}])),
    ownCompose: () => (o.own === false ? null : { published, draft }),
    readCompose: async () => ({ content: state.disk, hash: `h:${state.disk.length}` }),
    applyCompose: async (_id, content, hash) => {
      log.push(`compose ${content.includes("5380:5280") ? "old" : "new"}`);
      if (hash !== `h:${state.disk.length}`) return { ok: false, message: "The file changed on the server since you opened it." };
      if (o.up === false && !content.includes("5380:5280")) return { ok: false, message: "network proxy declared as external, but could not be found" };
      state.disk = content;
      return { ok: true, message: "Quark is running with the new configuration." };
    },
    waitForQuark: async () => ({ id: "c1", name: "quark-quark-1" }),
    trust: async (_t, list) => {
      log.push(`trust ${list.join(",")}`);
      if (o.trustFails) throw new Error("Quark didn't accept trusted_proxies on line 3");
      const before = state.toml;
      if (before.includes(list[0]!)) return null;
      state.toml = `${before}\n[http]\ntrusted_proxies = ["${list.join('", "')}"]\n`;
      return before;
    },
    restoreConfig: async (_t, text) => {
      log.push("config back");
      state.toml = text;
    },
    setXmpp: async (_id, xmpp) => {
      log.push(`route ${xmpp.http_host ? `${xmpp.http_host}:${xmpp.http_port}` : `:${xmpp.http_port}`}`);
      state.xmpp = xmpp;
    },
    verify: async () => {
      log.push("verify");
      return results.length > 1 ? results.shift()! : results[0]!;
    },
    recordPublished: (_id, p, network) => {
      state.recorded = { published: p, network };
    },
    lastFailure: () => o.failedAt ?? null,
    raise: (f) => findings.set(f.id, f),
    resolve: (id) => findings.delete(id),
    now: () => T0,
    pause: async () => undefined,
  };
  return { deps, log, findings, state };
}

const site = { appId: "quark", appName: "Quark", container: { id: "c1", name: "quark-quark-1" } };

describe("moving a Gluon-installed Quark onto Caddy's network", () => {
  it("rewrites its own file, recreates Quark, trusts Caddy, points the address at the container and checks web chat", async () => {
    const w = world();
    expect(await moveQuarkToProxy(site, route(), w.deps)).toEqual({ kind: "moved" });
    expect(w.log).toEqual(["compose new", "trust 172.30.0.2", "route quark-quark-1:5280", "verify"]);
    expect(w.state.disk).not.toContain("5380:5280");
    expect(w.state.disk).toContain("- proxy");
    expect(w.state.toml).toContain('trusted_proxies = ["172.30.0.2"]');
    expect(w.state.xmpp).toMatchObject({ http_host: "quark-quark-1", http_port: 5280, s2s_port: 5369 });
    expect(w.state.recorded).toEqual({ published: w.state.disk, network: "proxy" });
    expect(w.findings.size).toBe(0);
  });

  it("gives Caddy a few tries to pick the new address up before calling it a failure", async () => {
    const w = world({ verify: [refused, refused, good] });
    expect(await moveQuarkToProxy(site, route(), w.deps)).toEqual({ kind: "moved" });
    expect(w.log.filter((l) => l === "verify")).toHaveLength(3);
  });

  it("puts the address, quark.toml and the compose file back when web chat doesn't answer, and says so", async () => {
    const w = world({ verify: [refused] });
    const out = await moveQuarkToProxy(site, route(), w.deps, { tries: 2 });
    expect(out.kind).toBe("rolled-back");
    expect(w.log).toEqual(["compose new", "trust 172.30.0.2", "route quark-quark-1:5280", "verify", "verify", "route :5380", "config back", "compose old"]);
    expect(w.state.disk).toBe(published);
    expect(w.state.xmpp).toEqual(route().xmpp);
    expect(w.state.toml).not.toContain("trusted_proxies");
    expect(w.state.recorded).toBeNull();
    const f = w.findings.get(proxyFindingId("quark"))!;
    expect(f.title).toBe("Couldn't move Quark onto Caddy's network");
    expect(f.cause).toContain("BOSH: The chat server ended the BOSH session straight away (policy-violation).");
    expect(f.cause).toContain("Gluon put everything back as it was");
    expect(f.detail).toMatchObject({ failedAt: T0 });
    expect(f.remedy).toMatchObject({ action: "chat.proxy.retry", params: { app: "quark" } });
  });

  it("stops before touching anything else when Quark won't start on the network", async () => {
    const w = world({ up: false });
    expect((await moveQuarkToProxy(site, route(), w.deps)).kind).toBe("rolled-back");
    expect(w.log).toEqual(["compose new"]);
    expect(w.state.disk).toBe(published);
    expect(w.findings.get(proxyFindingId("quark"))?.cause).toMatch(/^Quark didn't start on Caddy's network \(network proxy declared as external, but could not be found\)\./);
  });

  it("goes back when Quark came up without joining the network, or wouldn't take Caddy's address", async () => {
    const off = world({ networks: ["quark_default"] });
    expect((await moveQuarkToProxy(site, route(), off.deps)).kind).toBe("rolled-back");
    expect(off.log).toEqual(["compose new", "compose old"]);
    const bad = world({ trustFails: true });
    expect((await moveQuarkToProxy(site, route(), bad.deps)).kind).toBe("rolled-back");
    expect(bad.log).toEqual(["compose new", "trust 172.30.0.2", "compose old"]);
    expect(bad.state.xmpp.http_host).toBeUndefined();
  });

  it("never edits a compose file Gluon didn't write, and explains the fix instead", async () => {
    const w = world({ own: false });
    expect(await moveQuarkToProxy(site, route(), w.deps)).toEqual({ kind: "theirs" });
    expect(w.log).toEqual([]);
    const f = w.findings.get(proxyFindingId("quark"))!;
    expect(f.title).toBe("Web chat on chat.example.com goes through a published port");
    expect(f.cause).toBe(
      'Caddy reaches Quark through port 5380 on the host, so it sees Docker\'s gateway instead of Caddy and can turn web chat down. In Quark\'s compose file, add the service to the proxy network, remove the 5380:5280 port, and set [http] trusted_proxies in quark.toml to "172.30.0.2"; Gluon then points the address at the container.',
    );
  });

  it("treats its own file as the person's once they've edited it on disk", async () => {
    const w = world({ disk: published.replace("5322:5222", "5422:5222") });
    expect(await moveQuarkToProxy(site, route(), w.deps)).toEqual({ kind: "theirs" });
    expect(w.log).toEqual([]);
  });

  it("waits a day after a move it had to put back, unless asked", async () => {
    const w = world({ failedAt: T0 - RETRY_AFTER_MS + 60_000 });
    expect(await moveQuarkToProxy(site, route(), w.deps)).toEqual({ kind: "waiting" });
    expect(w.log).toEqual([]);
    expect((await moveQuarkToProxy(site, route(), w.deps, { force: true })).kind).toBe("moved");
  });

  it("says what's missing when Caddy has no network of its own", async () => {
    const w = world({ caddy: null });
    expect(await moveQuarkToProxy(site, route(), w.deps)).toEqual({ kind: "no-network" });
    expect(w.log).toEqual([]);
    expect(w.findings.get(proxyFindingId("quark"))?.cause).toMatch(/Put Caddy on a Docker network of its own/);
  });

  it("once moved, only keeps Quark trusting Caddy's current address", async () => {
    const w = world();
    expect(await moveQuarkToProxy(site, route({ http_host: "quark-quark-1", http_port: 5280 }), w.deps)).toEqual({ kind: "already" });
    expect(w.log).toEqual(["trust 172.30.0.2"]);
    const theirs = world({ own: false });
    await moveQuarkToProxy(site, route({ http_host: "quark-quark-1", http_port: 5280 }), theirs.deps);
    expect(theirs.log).toEqual([]);
  });
});

describe("web chat through Caddy", () => {
  it("reads a BOSH answer", () => {
    expect(judgeBosh(200, "<body xmlns='http://jabber.org/protocol/httpbind' sid='x' wait='5'/>", null)).toEqual({ ok: true, problem: null });
    expect(judgeBosh(200, "<body type='terminate' condition='policy-violation' xmlns='http://jabber.org/protocol/httpbind'/>", null).problem).toBe("The chat server ended the BOSH session straight away (policy-violation).");
    expect(judgeBosh(403, "BOSH requires an encrypted connection\n", null).problem).toBe("The chat server turned down BOSH (HTTP 403: BOSH requires an encrypted connection).");
    expect(judgeBosh(502, "", null).problem).toBe("Caddy couldn't reach the chat server's web side (HTTP 502).");
    expect(judgeBosh(200, "<html>It works</html>", null).ok).toBe(false);
    expect(judgeBosh(null, "", "Caddy didn't answer in time.").problem).toBe("Caddy didn't answer in time.");
    expect(boshBody("chat.example.com", 7)).toContain("rid='7' to='chat.example.com'");
  });

  it("masks frames it sends and reads frames that arrive in pieces", () => {
    const sent = wsFrame("<open/>", Buffer.from([1, 2, 3, 4]));
    expect(sent[0]).toBe(0x81);
    expect(sent[1]).toBe(0x80 | 7);
    expect(readFrames(sent).frames).toEqual([{ op: 1, text: "<open/>" }]);
    const long = "x".repeat(300);
    const server = Buffer.concat([Buffer.from([0x81, 126, 1, 44]), Buffer.from(long), Buffer.from([0x88, 4, 0x03, 0xe8]), Buffer.from("no")]);
    const part = readFrames(server.subarray(0, 100));
    expect(part.frames).toEqual([]);
    expect(part.rest.length).toBe(100);
    expect(readFrames(server).frames).toEqual([
      { op: 1, text: long },
      { op: 8, text: "no" },
    ]);
  });

  it("knows a stream that opened from one that was turned down", () => {
    expect(judgeWs([{ op: 1, text: '<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" from="chat.example.com" version="1.0"/>' }])).toEqual({ ok: true, problem: null });
    expect(judgeWs([{ op: 1, text: '<stream:error xmlns:stream="http://etherx.jabber.org/streams"><policy-violation xmlns="urn:ietf:params:xml:ns:xmpp-streams"/></stream:error>' }])?.problem).toBe("The chat server turned down the WebSocket stream (policy-violation).");
    expect(judgeWs([{ op: 1, text: '<close xmlns="urn:ietf:params:xml:ns:xmpp-framing"/>' }])?.ok).toBe(false);
    expect(judgeWs([{ op: 8, text: "unencrypted" }])?.problem).toBe("The chat server closed the WebSocket (unencrypted).");
    expect(judgeWs([{ op: 9, text: "" }])).toBeNull();
  });

  it("turns a refusal into a finding that says what Quark should trust", () => {
    const f = webFinding(route({ http_host: "quark-quark-1", http_port: 5280 }), "quark", refused, ["172.30.0.2"]);
    expect(f).toMatchObject({ id: "chat.web:chat-1", title: "Web chat doesn't work on chat.example.com", remedy: { href: "/apps/quark?tab=chat" } });
    expect(f.cause).toBe("BOSH: The chat server ended the BOSH session straight away (policy-violation). Quark should trust Caddy (172.30.0.2) as its proxy; check [http] trusted_proxies in quark.toml.");
    const down = webFinding(route(), null, { ok: false, bosh: { ok: false, problem: "Caddy couldn't reach the chat server's web side (HTTP 502)." }, websocket: { ok: true, problem: null } }, ["172.30.0.2"]);
    expect(down.cause).toBe("BOSH: Caddy couldn't reach the chat server's web side (HTTP 502).");
  });
});
