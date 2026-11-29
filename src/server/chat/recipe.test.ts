import { describe, expect, it } from "vitest";
import { chatServerOf, serviceKind } from "@/lib/service-kind";
import { installBody, toInstall } from "./install-schema";
import { chatRecipe, chatXmpp, installSettings, PROSODY_COMPOSE_HEADER, prosodyRecipe, QUARK_COMPOSE_HEADER, QUARK_IMAGE, quarkRecipe } from "./recipe";
import { attachToProxy, publishesWebPort } from "./quark-compose";
import { sameList, trustedProxiesIn, withTrustedProxies } from "./quark-toml";
import { onNetwork, pickCaddyNetwork } from "./proxy-net";
import { QUARK_ALT_PORTS, QUARK_PORTS } from "@/lib/chat-ports";
import { parseCompose, readServices } from "@/lib/builder/compose";

const install = { server: "quark" as const, domain: "chat.example.com", username: "sam", settings: installSettings("chat.example.com") };

describe("Quark's recipe", () => {
  const { compose, details } = quarkRecipe(install);

  it("runs the pinned image with the domain and the first admin from the environment", () => {
    expect(compose).toContain(`image: ${QUARK_IMAGE}`);
    expect(QUARK_IMAGE).toBe("ghcr.io/slukedev/quark:edge");
    expect(compose).toContain('QUARK_DOMAIN: "chat.example.com"');
    expect(compose).toContain('QUARK_ADMINS: "sam@chat.example.com"');
  });

  it("publishes sign-in, direct TLS, federation, the web side and the built-in call relay", () => {
    const ports = [...compose.matchAll(/^\s+- "(\d[^"]*)"$/gm)].map((m) => m[1]);
    expect(ports).toEqual(["5222:5222", "5223:5223", "5269:5269", "5280:5280", "3478:3478/udp", "3478:3478/tcp", "49160-49200:49160-49200/udp"]);
  });

  it("keeps the config and the data in the app's folder, left for Compose to fill in", () => {
    expect(compose).toContain("- ${APP_DATA_DIR}/data/config:/etc/quark\n");
    expect(compose).toContain("- ${APP_DATA_DIR}/data/lib:/var/lib/quark\n");
  });

  it("is named Quark and needs no second app for calls", () => {
    expect(details.name).toBe("Quark");
    expect(compose).not.toMatch(/coturn/);
  });

  it("is what the install picks unless the person asks for Prosody", () => {
    expect(chatRecipe(install).details.name).toBe("Quark");
    expect(chatRecipe({ ...install, server: "prosody" }).details.name).toBe("Prosody");
    const body = installBody.parse({ domain: "chat.example.com", username: "sam" });
    expect(toInstall(body).server).toBe("quark");
    expect(toInstall(installBody.parse({ domain: "chat.example.com", username: "sam", server: "prosody" })).server).toBe("prosody");
  });
});

describe("telling chat servers apart by image", () => {
  it("finds Quark from the published image or a local build", () => {
    for (const img of ["ghcr.io/slukedev/quark:edge", "quark", "quark:latest", "QUARK:dev"]) expect(chatServerOf(img)).toBe("quark");
    for (const img of ["quarkus/app:1", "ghcr.io/x/quarkly:1", "redis:7"]) expect(chatServerOf(img)).toBeNull();
    expect(chatServerOf("prosodyim/prosody:13.0")).toBe("prosody");
  });

  it("gives Quark and Prosody apps the Chat server tab", () => {
    expect(serviceKind(["ghcr.io/slukedev/quark:edge"])).toBe("quark");
    expect(serviceKind(["prosodyim/prosody:13.0"])).toBe("prosody");
    expect(serviceKind(["mumblevoip/mumble-server:latest"])).toBe("mumble");
  });
});

describe("Quark's recipe on the alternate ports", () => {
  const alt = QUARK_ALT_PORTS[0]!;
  const { compose } = quarkRecipe({ ...install, ports: alt });
  const ports = [...compose.matchAll(/^\s+- "(\d[^"]*)"$/gm)].map((m) => m[1]);

  it("moves sign-in, TLS, federation and the web side on the host only", () => {
    expect(ports.slice(0, 4)).toEqual(["5322:5222", "5323:5223", "5369:5269", "5380:5280"]);
  });

  it("keeps the relay on the same ports inside and out, and tells Quark which", () => {
    expect(ports.slice(4)).toEqual(["3479:3479/udp", "3479:3479/tcp", "49210-49250:49210-49250/udp"]);
    expect(compose).toContain('QUARK_TURN_PORT: "3479"');
    expect(compose).toContain('QUARK_TURN_RELAY_MIN: "49210"');
    expect(compose).toContain('QUARK_TURN_RELAY_MAX: "49250"');
  });

  it("is still valid compose", () => {
    const parsed = parseCompose(compose);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(readServices(parsed.doc)[0]!.ports.map((p) => p.raw ?? `${p.host}:${p.container}`)).toContain("5322:5222");
  });

  it("leaves the standard recipe without relay settings", () => {
    const std = quarkRecipe(install).compose;
    expect(std).not.toContain("QUARK_TURN_PORT");
    expect(quarkRecipe({ ...install, ports: QUARK_PORTS }).compose).toBe(std);
  });

  it("gives the relay the public address when Gluon knows it, and only a real IPv4", () => {
    expect(quarkRecipe({ ...install, externalIp: "203.0.113.7" }).compose).toContain('QUARK_TURN_EXTERNAL_IP: "203.0.113.7"');
    expect(quarkRecipe({ ...install, externalIp: null }).compose).not.toContain("QUARK_TURN_EXTERNAL_IP");
    expect(quarkRecipe({ ...install, externalIp: '1.2.3.4"\n  evil: x' }).compose).not.toContain("QUARK_TURN_EXTERNAL_IP");
  });

  it("leaves Prosody's recipe as it was", () => {
    const p = chatRecipe({ ...install, server: "prosody", ports: alt }).compose;
    expect([...p.matchAll(/^\s+- "(\d[^"]*)"$/gm)].map((m) => m[1])).toEqual(["5222:5222", "5269:5269", "5280:5280"]);
  });
});

describe("Quark on Caddy's network", () => {
  const service = (compose: string) => {
    const parsed = parseCompose(compose);
    if (!parsed.ok) throw new Error("bad compose");
    return { doc: parsed.doc, svc: readServices(parsed.doc)[0]! };
  };

  it("joins Caddy's network as an existing one and publishes no web port", () => {
    const { compose } = quarkRecipe({ ...install, proxyNetwork: "proxy" });
    const { doc, svc } = service(compose);
    expect(svc.ports.some((p) => p.container === 5280)).toBe(false);
    expect(svc.ports.map((p) => p.host)).toContain(5222);
    expect(svc.networks).toEqual(["default", "proxy"]);
    expect(doc.toJS().networks).toEqual({ proxy: { external: true } });
  });

  it("publishes the web port as before when Caddy isn't on a network Quark can join", () => {
    for (const proxyNetwork of [null, undefined, "bad name\n  evil: x"]) {
      const { svc, doc } = service(quarkRecipe({ ...install, proxyNetwork }).compose);
      expect(svc.ports.find((p) => p.container === 5280)?.host).toBe(5280);
      expect(doc.toJS().networks).toBeUndefined();
    }
  });

  it("tells Quark its public ports only when the host moved them", () => {
    const alt = quarkRecipe({ ...install, ports: QUARK_ALT_PORTS[0] }).compose;
    expect(alt).toContain('QUARK_PUBLIC_C2S_PORT: "5322"');
    expect(alt).toContain('QUARK_PUBLIC_C2S_TLS_PORT: "5323"');
    expect(alt).toContain('QUARK_PUBLIC_S2S_PORT: "5369"');
    expect(quarkRecipe(install).compose).not.toContain("QUARK_PUBLIC_");
    // Only real, moved ports: a 0 or a stray value would stop Quark starting.
    const odd = quarkRecipe({ ...install, ports: { ...QUARK_ALT_PORTS[0]!, c2s: 0, tls: 5223, s2s: Number.NaN } }).compose;
    expect(odd).not.toContain("QUARK_PUBLIC_");
    expect(alt).not.toContain("QUARK_PUBLIC_S2S_TLS_PORT");
    // Trust comes from quark.toml, never an environment variable that would later override it.
    expect(alt).not.toContain("TRUSTED_PROXIES");
  });

  it("starts with the header Gluon recognises its own file by", () => {
    expect(quarkRecipe(install).compose.split("\n")[0]).toBe(QUARK_COMPOSE_HEADER);
  });

  it("points the chat address's web side at the container on Caddy's network, or the published port", () => {
    const settings = installSettings("chat.example.com");
    expect(chatXmpp({ server: "quark" }, settings, "quark-quark-1", QUARK_ALT_PORTS[0]!, true)).toEqual({ s2s_port: 5369, http_port: 5280, cert_sync: { container: "quark-quark-1", dir: "/etc/quark/certs" }, http_host: "quark-quark-1", tls_port: 5323 });
    expect(chatXmpp({ server: "quark" }, settings, "quark-quark-1", QUARK_ALT_PORTS[0]!, false)).toMatchObject({ http_port: 5380, tls_port: 5323 });
    expect(chatXmpp({ server: "quark" }, settings, "quark-quark-1", QUARK_ALT_PORTS[0]!, false)).not.toHaveProperty("http_host");
    expect(chatXmpp({ server: "prosody" }, { ...settings, web: false, files: { ...settings.files, on: false }, federation: false }, "prosody-1", null, false)).toEqual({ s2s_port: null, http_port: null, cert_sync: { container: "prosody-1", dir: "/etc/prosody/certs" } });
  });
});

describe("moving an installed Quark onto Caddy's network", () => {
  const before = `# Quark, made with Gluon's app builder.
# Gluon rewrites this file whenever the app is published; edit the app in Gluon instead.

services:
  quark:
    image: ghcr.io/slukedev/quark:edge
    restart: unless-stopped
    ports:
      - "5322:5222"
      - "5323:5223"
      - "5369:5269"
      - "5380:5280"
      - "3479:3479/udp"
    volumes:
      - \${APP_DATA_DIR}/data/config:/etc/quark
name: quark
`;

  it("drops the web port, joins the network and keeps everything else as written", () => {
    const out = attachToProxy(before, "proxy")!;
    expect(out.changed).toBe(true);
    expect(out.service).toBe("quark");
    expect(out.text).toContain("# Gluon rewrites this file whenever the app is published");
    expect(out.text).not.toContain("5380:5280");
    expect(out.text).toContain('- "5322:5222"');
    expect(publishesWebPort(out.text)).toBe(false);
    expect(publishesWebPort(before)).toBe(true);
    const parsed = parseCompose(out.text);
    if (!parsed.ok) throw new Error("bad yaml");
    expect(readServices(parsed.doc)[0]!.networks).toEqual(["default", "proxy"]);
    expect(parsed.doc.toJS().networks).toEqual({ proxy: { external: true } });
    expect(parsed.doc.toJS().name).toBe("quark");
    // Doing it again changes nothing.
    expect(attachToProxy(out.text, "proxy")).toMatchObject({ changed: false, text: out.text });
  });

  it("adds to networks the service already joins, in either form", () => {
    const listed = attachToProxy(before.replace("    volumes:", "    networks:\n      - default\n      - other\n    volumes:"), "proxy")!;
    expect(listed.text).toMatch(/- other\n\s+- proxy/);
    const mapped = attachToProxy(before.replace("    volumes:", "    networks:\n      default:\n        aliases: [chat]\n    volumes:"), "proxy")!;
    const parsed = parseCompose(mapped.text);
    if (!parsed.ok) throw new Error("bad yaml");
    expect(parsed.doc.toJS().services.quark.networks).toEqual({ default: { aliases: ["chat"] }, proxy: null });
  });

  it("won't touch files it can't change safely", () => {
    expect(attachToProxy(before.replace("    restart:", "    network_mode: host\n    restart:"), "proxy")).toBeNull();
    // A network of the same name the app makes itself isn't Caddy's.
    expect(attachToProxy(`${before}networks:\n  proxy:\n    driver: bridge\n`, "proxy")).toBeNull();
    expect(attachToProxy(before.replace("image: ghcr.io/slukedev/quark:edge", "image: nginx"), "proxy")).toBeNull();
    expect(attachToProxy("services: [", "proxy")).toBeNull();
    expect(attachToProxy(`${before.replace("name: quark\n", "")}  quark2:\n    image: ghcr.io/slukedev/quark:edge\n`, "proxy")).toBeNull();
  });

  it("keeps a network already declared as external", () => {
    const out = attachToProxy(`${before}networks:\n  proxy:\n    external: true\n`, "proxy")!;
    expect(out.text.match(/proxy:/g)).toHaveLength(1);
  });
});

describe("quark.toml's trusted proxies", () => {
  it("adds an [http] section when there is none, leaving the rest alone", () => {
    const text = '# my server\n[server]\ndomain = "chat.example.com"\n';
    const out = withTrustedProxies(text, ["172.30.0.2"])!;
    expect(out).toBe('# my server\n[server]\ndomain = "chat.example.com"\n\n[http]\ntrusted_proxies = ["172.30.0.2"]\n');
    expect(trustedProxiesIn(out)).toEqual(["172.30.0.2"]);
    expect(trustedProxiesIn(text)).toBeNull();
  });

  it("adds the key under an existing [http], not under a table that only starts with http", () => {
    const text = '[http.tls]\ncert = "x"\n\n[http]\nport = 5280\n\n[muc]\non = true\n';
    const out = withTrustedProxies(text, ["172.30.0.2", "fd00::2"])!;
    expect(out).toBe('[http.tls]\ncert = "x"\n\n[http]\ntrusted_proxies = ["172.30.0.2", "fd00::2"]\nport = 5280\n\n[muc]\non = true\n');
  });

  it("replaces the value in place, over several lines and with a trailing comment", () => {
    const text = '[http]\ntrusted_proxies = [\n  "172.19.0.1", # the gateway\n  "10.0.0.0/8",\n] # set by hand\nport = 5280\n';
    expect(trustedProxiesIn(text)).toEqual(["172.19.0.1", "10.0.0.0/8"]);
    expect(withTrustedProxies(text, ["172.30.0.2"])).toBe('[http]\ntrusted_proxies = ["172.30.0.2"] # set by hand\nport = 5280\n');
  });

  it("follows dotted keys at the top, and gives up on an inline table", () => {
    expect(withTrustedProxies('http.port = 5280\n[server]\nx = 1\n', ["172.30.0.2"])).toBe('http.port = 5280\nhttp.trusted_proxies = ["172.30.0.2"]\n[server]\nx = 1\n');
    expect(withTrustedProxies('http.trusted_proxies = ["127.0.0.1"]\n', ["172.30.0.2"])).toBe('http.trusted_proxies = ["172.30.0.2"]\n');
    expect(withTrustedProxies("http = { port = 5280 }\n", ["172.30.0.2"])).toBeNull();
  });

  it("isn't fooled by brackets or the key name inside strings", () => {
    const text = '[server]\nmotd = "set trusted_proxies = [x] in [http]"\n[http]\ntrusted_proxies = ["a]b"]\n';
    expect(trustedProxiesIn(text)).toEqual(["a]b"]);
    expect(withTrustedProxies(text, ["172.30.0.2"])).toBe('[server]\nmotd = "set trusted_proxies = [x] in [http]"\n[http]\ntrusted_proxies = ["172.30.0.2"]\n');
  });

  it("compares lists without caring about order", () => {
    expect(sameList(["b", "a"], ["a", "b"])).toBe(true);
    expect(sameList(null, ["a"])).toBe(false);
    expect(sameList(["a"], ["a", "b"])).toBe(false);
  });
});

describe("Caddy's network", () => {
  it("prefers the network named proxy and never hands out the gateway", () => {
    expect(
      pickCaddyNetwork({
        bridge: { IPAddress: "172.17.0.5", Gateway: "172.17.0.1" },
        aaa: { IPAddress: "172.18.0.4", Gateway: "172.18.0.1" },
        proxy: { IPAddress: "172.30.0.2", GlobalIPv6Address: "fd00:30::2", Gateway: "172.30.0.1" },
      }),
    ).toEqual({ network: "proxy", addresses: ["172.30.0.2", "fd00:30::2"] });
  });

  it("falls back to another network of its own, and to none when Caddy only has Docker's", () => {
    expect(pickCaddyNetwork({ bridge: { IPAddress: "172.17.0.5" }, web: { IPAddress: "172.21.0.3" } })).toEqual({ network: "web", addresses: ["172.21.0.3"] });
    expect(pickCaddyNetwork({ bridge: { IPAddress: "172.17.0.5" }, host: {} })).toBeNull();
    expect(pickCaddyNetwork({ proxy: { IPAddress: "", Gateway: "172.30.0.1" } })).toBeNull();
    expect(pickCaddyNetwork({ proxy: { IPAddress: "172.30.0.1", Gateway: "172.30.0.1" } })).toBeNull();
    expect(pickCaddyNetwork(null)).toBeNull();
  });

  it("knows whether a container joined it", () => {
    expect(onNetwork({ quark_default: {}, proxy: {} }, "proxy")).toBe(true);
    expect(onNetwork({ quark_default: {} }, "proxy")).toBe(false);
    expect(onNetwork(null, "proxy")).toBe(false);
  });
});

describe("Prosody on Caddy's network", () => {
  const p = { ...install, server: "prosody" as const };
  const parsed = (compose: string) => {
    const doc = parseCompose(compose);
    if (!doc.ok) throw new Error("bad compose");
    return { svc: readServices(doc.doc)[0]!, js: doc.doc.toJS() };
  };

  it("joins Caddy's network and publishes no web port, under the header Gluon knows it by", () => {
    const { compose } = prosodyRecipe({ ...p, proxyNetwork: "proxy" });
    expect(compose.split("\n")[0]).toBe(PROSODY_COMPOSE_HEADER);
    const { svc, js } = parsed(compose);
    expect(svc.ports.map((x) => x.container)).toEqual([5222, 5269]);
    expect(svc.networks).toEqual(["default", "proxy"]);
    expect(js.networks).toEqual({ proxy: { external: true } });
  });

  it("publishes 5280 as before without one", () => {
    const { svc, js } = parsed(prosodyRecipe(p).compose);
    expect(svc.ports.map((x) => x.container)).toEqual([5222, 5269, 5280]);
    expect(js.networks).toBeUndefined();
  });

  it("can be moved later like Quark: the web port goes, the rest stays", () => {
    const out = attachToProxy(prosodyRecipe(p).compose, "proxy")!;
    expect(out.service).toBe("prosody");
    expect(publishesWebPort(out.text)).toBe(false);
    expect(out.text).toContain("PROSODY_S2S_SECURE_AUTH");
  });
});
