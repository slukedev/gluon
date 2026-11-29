import { describe, expect, it, vi } from "vitest";
import { debounce, isCaddyEvent } from "./proxy-net";
import type { FindingInput } from "../findings";
import type { XmppSettings } from "../caddy/routes";
import { followCaddy, moveChatToProxy, webSideOnCaddy, proxyFindingId, RETRY_AFTER_MS, webFinding, type ChatRoute, type ChatSite, type RepairDeps } from "./proxy-repair";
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
    waitForServer: async () => ({ id: "c1", name: "quark-quark-1" }),
    trust: async (_site, _t, list) => {
      log.push(`trust ${list.join(",")}`);
      if (o.trustFails) throw new Error("Quark didn't accept trusted_proxies on line 3");
      const before = state.toml;
      if (before.includes(list[0]!)) return null;
      state.toml = `${before}\n[http]\ntrusted_proxies = ["${list.join('", "')}"]\n`;
      return before;
    },
    restoreConfig: async (_site, _t, text) => {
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
    recordPublished: (_site, p, network) => {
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

const site: ChatSite = { appId: "quark", appName: "Quark", kind: "quark", container: { id: "c1", name: "quark-quark-1" } };

describe("moving a Gluon-installed Quark onto Caddy's network", () => {
  it("rewrites its own file, recreates Quark, trusts Caddy, points the address at the container and checks web chat", async () => {
    const w = world();
    expect(await moveChatToProxy(site, route(), w.deps)).toEqual({ kind: "moved" });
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
    expect(await moveChatToProxy(site, route(), w.deps)).toEqual({ kind: "moved" });
    expect(w.log.filter((l) => l === "verify")).toHaveLength(3);
  });

  it("puts the address, quark.toml and the compose file back when web chat doesn't answer, and says so", async () => {
    const w = world({ verify: [refused] });
    const out = await moveChatToProxy(site, route(), w.deps, { tries: 2 });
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
    expect((await moveChatToProxy(site, route(), w.deps)).kind).toBe("rolled-back");
    expect(w.log).toEqual(["compose new"]);
    expect(w.state.disk).toBe(published);
    expect(w.findings.get(proxyFindingId("quark"))?.cause).toMatch(/^Quark didn't start on Caddy's network \(network proxy declared as external, but could not be found\)\./);
  });

  it("goes back when Quark came up without joining the network, or wouldn't take Caddy's address", async () => {
    const off = world({ networks: ["quark_default"] });
    expect((await moveChatToProxy(site, route(), off.deps)).kind).toBe("rolled-back");
    expect(off.log).toEqual(["compose new", "compose old"]);
    const bad = world({ trustFails: true });
    expect((await moveChatToProxy(site, route(), bad.deps)).kind).toBe("rolled-back");
    expect(bad.log).toEqual(["compose new", "trust 172.30.0.2", "compose old"]);
    expect(bad.state.xmpp.http_host).toBeUndefined();
  });

  it("never edits a compose file Gluon didn't write, and explains the fix instead", async () => {
    const w = world({ own: false });
    expect(await moveChatToProxy(site, route(), w.deps)).toEqual({ kind: "theirs" });
    expect(w.log).toEqual([]);
    const f = w.findings.get(proxyFindingId("quark"))!;
    expect(f.title).toBe("Web chat on chat.example.com goes through a published port");
    expect(f.cause).toBe(
      'Caddy reaches Quark through port 5380 on the host, so it sees Docker\'s gateway instead of Caddy and can turn web chat down. In Quark\'s compose file, add the service to the proxy network, remove the 5380:5280 port, and set [http] trusted_proxies in quark.toml to "172.30.0.2". Gluon then points the address at the container.',
    );
  });

  it("treats its own file as the person's once they've edited it on disk", async () => {
    const w = world({ disk: published.replace("5322:5222", "5422:5222") });
    expect(await moveChatToProxy(site, route(), w.deps)).toEqual({ kind: "theirs" });
    expect(w.log).toEqual([]);
  });

  it("waits a day after a move it had to put back, unless asked", async () => {
    const w = world({ failedAt: T0 - RETRY_AFTER_MS + 60_000 });
    expect(await moveChatToProxy(site, route(), w.deps)).toEqual({ kind: "waiting" });
    expect(w.log).toEqual([]);
    expect((await moveChatToProxy(site, route(), w.deps, { force: true })).kind).toBe("moved");
  });

  it("says what's missing when Caddy has no network of its own", async () => {
    const w = world({ caddy: null });
    expect(await moveChatToProxy(site, route(), w.deps)).toEqual({ kind: "no-network" });
    expect(w.log).toEqual([]);
    expect(w.findings.get(proxyFindingId("quark"))?.cause).toMatch(/Put Caddy on a Docker network of its own/);
  });

  it("once moved, only keeps Quark trusting Caddy's current address", async () => {
    const w = world({ networks: ["quark_default", "proxy"] });
    expect(await moveChatToProxy(site, route({ http_host: "quark-quark-1", http_port: 5280 }), w.deps)).toEqual({ kind: "already" });
    expect(w.log).toEqual(["trust 172.30.0.2"]);
    const theirs = world({ own: false, networks: ["quark_default", "proxy"] });
    await moveChatToProxy(site, route({ http_host: "quark-quark-1", http_port: 5280 }), theirs.deps);
    expect(theirs.log).toEqual([]);
  });
});

describe("a chat server already on Caddy's network", () => {
  it("points the address at it and trusts Caddy, without touching a compose file that isn't Gluon's", async () => {
    const w = world({ own: false, networks: ["quark_default", "proxy"] });
    expect(await moveChatToProxy(site, route(), w.deps)).toEqual({ kind: "joined" });
    expect(w.log).toEqual(["trust 172.30.0.2", "route quark-quark-1:5280", "verify"]);
    expect(w.findings.size).toBe(0);
  });

  it("puts the address and the trust setting back when web chat doesn't answer", async () => {
    const w = world({ own: false, networks: ["quark_default", "proxy"], verify: [refused] });
    expect((await moveChatToProxy(site, route(), w.deps, { tries: 1 })).kind).toBe("rolled-back");
    expect(w.log).toEqual(["trust 172.30.0.2", "route quark-quark-1:5280", "verify", "route :5380", "config back"]);
    expect(w.state.xmpp).toEqual(route().xmpp);
    expect(w.findings.get(proxyFindingId("quark"))?.title).toBe("Couldn't send web chat to Quark on Caddy's network");
  });
});

describe("Prosody", () => {
  const prosody: ChatSite = { appId: "prosody", appName: "Prosody", kind: "prosody", container: { id: "p1", name: "prosody-prosody-1" } };

  it("moves the same way, and the trust setting is handed the server it's for", async () => {
    const w = world();
    const kinds: string[] = [];
    const trust = w.deps.trust;
    w.deps.trust = (s, t, list) => (kinds.push(s.kind), trust(s, t, list));
    expect(await moveChatToProxy(prosody, route(), w.deps)).toEqual({ kind: "moved" });
    expect(kinds).toEqual(["prosody"]);
  });

  it("explains the fix in Prosody's terms for a compose file Gluon didn't write", async () => {
    const w = world({ own: false });
    await moveChatToProxy(prosody, route(), w.deps);
    expect(w.findings.get(proxyFindingId("prosody"))?.cause).toBe(
      'Caddy reaches Prosody through port 5380 on the host, so it sees Docker\'s gateway instead of Caddy and can turn web chat down. In Prosody\'s compose file, add the service to the proxy network and remove the 5380:5280 port. Gluon then points the address at the container and has Prosody trust only Caddy ("172.30.0.2").',
    );
  });

  it("keeps following Caddy for Prosody even when the compose file isn't Gluon's, since gluon.cfg.lua is", async () => {
    const w = world({ own: false, networks: ["prosody_default", "proxy"] });
    expect(await followCaddy(prosody, route({ http_host: "prosody-prosody-1", http_port: 5280 }), w.deps)).toBe(true);
    const off = world({ networks: ["prosody_default"] });
    expect(await followCaddy(prosody, route({ http_host: "prosody-prosody-1", http_port: 5280 }), off.deps)).toBe(false);
    expect(off.log).toEqual([]);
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
    const f = webFinding(route({ http_host: "quark-quark-1", http_port: 5280 }), site, refused, ["172.30.0.2"]);
    expect(f).toMatchObject({ id: "chat.web:chat-1", title: "Web chat doesn't work on chat.example.com", remedy: { href: "/apps/quark?tab=chat" } });
    expect(f.cause).toBe("BOSH: The chat server ended the BOSH session straight away (policy-violation). Quark should trust Caddy (172.30.0.2) as its proxy; check [http] trusted_proxies in quark.toml.");
    const down = webFinding(route(), null, { ok: false, bosh: { ok: false, problem: "Caddy couldn't reach the chat server's web side (HTTP 502)." }, websocket: { ok: true, problem: null } }, ["172.30.0.2"]);
    expect(down.cause).toBe("BOSH: Caddy couldn't reach the chat server's web side (HTTP 502).");
  });
});

describe("following Caddy when it's recreated", () => {
  const caddy = { name: "caddy", id: "old-id" };
  const ev = (type: string, action: string, id: string, attrs: Record<string, string>) => ({ type, action, id, attrs });

  it("knows which Docker events can change Caddy's address", () => {
    expect(isCaddyEvent(ev("container", "start", "new-id", { name: "caddy" }), caddy)).toBe(true);
    expect(isCaddyEvent(ev("container", "restart", "old-id", { name: "caddy" }), caddy)).toBe(true);
    expect(isCaddyEvent(ev("container", "rename", "x", { name: "caddy", oldName: "/caddy-new" }), caddy)).toBe(true);
    expect(isCaddyEvent(ev("container", "rename", "x", { name: "proxy-caddy", oldName: "/caddy" }), caddy)).toBe(true);
    expect(isCaddyEvent(ev("network", "connect", "net", { container: "old-id", name: "proxy" }), caddy)).toBe(true);
    expect(isCaddyEvent(ev("network", "disconnect", "net", { container: "old-id", name: "proxy" }), caddy)).toBe(true);
    // Everyone else's comings and goings, and Caddy's own that don't move it, are left alone.
    expect(isCaddyEvent(ev("container", "start", "q", { name: "quark-quark-1" }), caddy)).toBe(false);
    expect(isCaddyEvent(ev("network", "connect", "net", { container: "q", name: "proxy" }), caddy)).toBe(false);
    expect(isCaddyEvent(ev("network", "connect", "net", { container: "old-id" }), { name: "caddy", id: null })).toBe(false);
    expect(isCaddyEvent(ev("container", "die", "old-id", { name: "caddy" }), caddy)).toBe(false);
  });

  it("acts once, a few seconds after a burst of events, not once per event", () => {
    vi.useFakeTimers();
    try {
      let runs = 0;
      const soon = debounce(() => runs++, 3000);
      const burst = [ev("container", "create", "new-id", { name: "caddy" }), ev("network", "connect", "net", { container: "new-id" }), ev("container", "start", "new-id", { name: "caddy" }), ev("container", "start", "q", { name: "quark-quark-1" })];
      for (const e of burst) {
        if (isCaddyEvent(e, caddy)) soon();
        vi.advanceTimersByTime(500);
      }
      expect(runs).toBe(0);
      vi.advanceTimersByTime(3000);
      expect(runs).toBe(1);
      vi.advanceTimersByTime(60_000);
      expect(runs).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rewrites the trust setting when Caddy came back on a new address, and leaves it when it didn't move", async () => {
    let address = "172.30.0.2";
    const w = world({ networks: ["quark_default", "proxy"] });
    w.deps.caddy = async () => ({ network: "proxy", addresses: [address] });
    const moved = route({ http_host: "quark-quark-1", http_port: 5280 });
    expect(await followCaddy(site, moved, w.deps)).toBe(true);
    expect(await followCaddy(site, moved, w.deps)).toBe(false);
    address = "172.30.0.7";
    expect(await followCaddy(site, moved, w.deps)).toBe(true);
    expect(w.log).toEqual(["trust 172.30.0.2", "trust 172.30.0.2", "trust 172.30.0.7"]);
  });
});

describe("turning web chat on for a chat server already on Caddy's network", () => {
  it("points the address at the container and trusts Caddy straight away, not at the next pass", async () => {
    const w = world({ networks: ["quark_default", "proxy"] });
    const saved: XmppSettings[] = [];
    const ok = await webSideOnCaddy(site, route({ http_port: null }), { ...w.deps, save: async (x) => void saved.push(x) });
    expect(ok).toBe(true);
    expect(saved).toEqual([{ ...route().xmpp, http_port: 5280, http_host: "quark-quark-1" }]);
    expect(w.log).toEqual(["trust 172.30.0.2"]);
    expect(w.state.toml).toContain('trusted_proxies = ["172.30.0.2"]');
  });

  it("does the same for Prosody, whose trust lives in Gluon's own file", async () => {
    const w = world({ own: false, networks: ["prosody_default", "proxy"] });
    const prosody: ChatSite = { appId: "prosody", appName: "Prosody", kind: "prosody", container: { id: "p1", name: "prosody-prosody-1" } };
    const order: string[] = [];
    const trust = w.deps.trust;
    w.deps.trust = (s, t, list) => (order.push("trust"), trust(s, t, list));
    expect(await webSideOnCaddy(prosody, route({ http_port: null }), { ...w.deps, save: async () => void order.push("save") })).toBe(true);
    expect(order).toEqual(["save", "trust"]);
  });

  it("still saves the address when Quark's compose isn't Gluon's, leaving its quark.toml alone", async () => {
    const w = world({ own: false, networks: ["quark_default", "proxy"] });
    let saves = 0;
    expect(await webSideOnCaddy(site, route({ http_port: null }), { ...w.deps, save: async () => void saves++ })).toBe(false);
    expect(saves).toBe(1);
    expect(w.log).toEqual([]);
  });
});
