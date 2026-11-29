import { describe, expect, test } from "vitest";
import { appLinks, cleanConfig, publicPorts, renderCaddyfile, routeUrl, type RoutesConfig } from "./routes";

const base: RoutesConfig = {
  base_domain: "example.test",
  fallback: { name: "Home", backend: { host: "host.docker.internal", port: 80, tls: false } },
  routes: [],
};

function chat(xmpp: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { id: "chat", type: "subdomain", name: "Chat", enabled: true, host: "chat.example.test", backend: { host: "host.docker.internal", port: 5222, tls: false }, xmpp, ...extra };
}

/** The site block Caddy gets for one host. */
function block(caddyfile: string, host: string): string {
  const start = caddyfile.indexOf(`\n${host} {\n`);
  expect(start).toBeGreaterThan(-1);
  return caddyfile.slice(start, caddyfile.indexOf("\n}\n", start) + 2);
}

describe("chat server addresses", () => {
  test("never proxy web visitors to the client port, which doesn't speak HTTP", () => {
    const cfg = cleanConfig({ routes: [chat({ s2s_port: 5269, http_port: null, cert_sync: null })] }, base);
    const site = block(renderCaddyfile(cfg), "chat.example.test");
    expect(site).not.toMatch(/reverse_proxy[^\n]*:5222/);
    expect(site).toContain('respond "chat.example.test is a chat server. Sign in with any XMPP app as you@chat.example.test." 200');
    expect(site).not.toContain("host-meta");
  });

  test("with a web port, advertise BOSH and WebSocket and proxy the rest there", () => {
    const cfg = cleanConfig({ routes: [chat({ s2s_port: 5269, http_port: 5280, cert_sync: null })] }, base);
    const site = block(renderCaddyfile(cfg), "chat.example.test");
    expect(site).toContain("handle /.well-known/host-meta {");
    expect(site).toContain("href='https://chat.example.test/http-bind'");
    expect(site).toContain('"href":"wss://chat.example.test/xmpp-websocket"');
    expect(site).toContain("reverse_proxy host.docker.internal:5280");
    expect(site).not.toMatch(/reverse_proxy[^\n]*:5222/);
  });

  test("validation keeps what a chat server needs and drops path limits", () => {
    const cfg = cleanConfig({ routes: [chat({ s2s_port: "", http_port: "5280", cert_sync: { container: "prosody_1" } }, { only_paths: ["/x/*"], extra_paths: [{ paths: ["/a"], backend: { port: 1 } }] })] }, base);
    const r = cfg.routes[0]!;
    expect(r.type === "subdomain" && r).toMatchObject({ xmpp: { s2s_port: null, http_port: 5280, cert_sync: { container: "prosody_1", dir: "/etc/prosody/certs" } } });
    expect(r).not.toHaveProperty("only_paths");
    expect(r).not.toHaveProperty("extra_paths");
  });

  test.each([
    ["the web port is the client port", { s2s_port: 5269, http_port: 5222, cert_sync: null }, "http_port"],
    ["the federation port is the client port", { s2s_port: 5222, http_port: null, cert_sync: null }, "s2s_port"],
    ["a port is out of range", { s2s_port: 70000, http_port: null, cert_sync: null }, "s2s_port"],
    ["the container name could escape the argument", { s2s_port: null, http_port: null, cert_sync: { container: "-rf /" } }, "cert_container"],
    ["the certificate folder walks out of its tree", { s2s_port: null, http_port: null, cert_sync: { container: "prosody", dir: "/etc/prosody/../../root" } }, "cert_dir"],
  ])("rejects a chat address when %s", (_, xmpp, field) => {
    expect(() => cleanConfig({ routes: [chat(xmpp)] }, base)).toThrow(expect.objectContaining({ details: expect.objectContaining({ field }) }));
  });
});

describe("a domain that redirects", () => {
  const route = (extra: Record<string, unknown> = {}) => ({ id: "old", type: "subdomain", name: "Old Gluon", enabled: true, host: "gluon.example.test", backend: { host: "host.docker.internal", port: 8130, tls: false }, redirect_to: "https://example.test/", ...extra });

  test("sends every path to the new address and never proxies to its old app", () => {
    const cfg = cleanConfig({ routes: [route()] }, base);
    expect(cfg.routes[0]).toMatchObject({ redirect_to: "https://example.test" });
    const site = block(renderCaddyfile(cfg), "gluon.example.test");
    expect(site).toContain("redir https://example.test{uri} 302");
    expect(site).not.toContain("reverse_proxy");
    // Its old port isn't offered as an app tile link any more.
    expect(renderCaddyfile(cfg)).not.toContain('[8130, "https://gluon.example.test"]');
  });

  test.each([
    ["the target isn't an address", { redirect_to: "example.test" }],
    ["it points at itself", { redirect_to: "https://gluon.example.test/x" }],
  ])("is refused when %s", (_, extra) => {
    expect(() => cleanConfig({ routes: [route(extra)] }, base)).toThrow(expect.objectContaining({ details: expect.objectContaining({ field: "redirect_to" }) }));
  });
});


const local = (port: number) => ({ host: "host.docker.internal", port, tls: false });
const web = (extra: Record<string, unknown> = {}) => ({ id: "photos", type: "subdomain", name: "Photos", enabled: true, host: "photos.other.test", backend: local(2283), ...extra });

describe("who handles HTTPS for an address", () => {
  test("an address without a setting gets Caddy's own certificate, as before", () => {
    const site = block(renderCaddyfile(cleanConfig({ routes: [web()] }, base)), "photos.other.test");
    expect(site).not.toMatch(/\btls\b/);
    expect(cleanConfig({ routes: [web({ https: { mode: "auto" } })] }, base).routes[0]).not.toHaveProperty("https");
  });

  test("its own certificate is served from the folder Caddy sees, wherever that's mounted", () => {
    const cfg = cleanConfig({ routes: [web({ https: { mode: "own" } })] }, base);
    expect(block(renderCaddyfile(cfg), "photos.other.test")).toContain("\ttls /etc/caddy/certs/photos.other.test.crt /etc/caddy/certs/photos.other.test.key\n");
    expect(block(renderCaddyfile(cfg, "/config/caddy"), "photos.other.test")).toContain("\ttls /config/caddy/certs/photos.other.test.crt /config/caddy/certs/photos.other.test.key\n");
  });

  test("plain HTTP is an http:// site with no certificate, and its address says http://", () => {
    const cfg = cleanConfig({ routes: [web({ https: { mode: "http" } })] }, base);
    const text = renderCaddyfile(cfg);
    expect(text).toContain("\nhttp://photos.other.test {\n");
    expect(text).not.toContain("\nphotos.other.test {\n");
    expect(routeUrl(cfg, cfg.routes[0]!)).toBe("http://photos.other.test");
  });

  test("a chat server that handles its own certificate gets no site at all, so Caddy never asks for one", () => {
    const cfg = cleanConfig({ routes: [chat({ s2s_port: 5269, http_port: null, cert_sync: { container: "prosody" } }, { https: { mode: "none" } })] }, base);
    const text = renderCaddyfile(cfg);
    expect(text).not.toMatch(/^(http:\/\/)?chat\.example\.test\b.*\{$/m);
    expect(cfg.routes[0]).toMatchObject({ https: { mode: "none" }, xmpp: { cert_sync: null } });
  });

  test("a plain-HTTP chat server has nothing to copy, and tells web chat apps to use http and ws", () => {
    const cfg = cleanConfig({ routes: [chat({ s2s_port: null, http_port: 5280, cert_sync: { container: "prosody" } }, { https: { mode: "http" } })] }, base);
    const site = block(renderCaddyfile(cfg), "http://chat.example.test");
    expect(site).toContain("href='http://chat.example.test/http-bind'");
    expect(site).toContain('"href":"ws://chat.example.test/xmpp-websocket"');
    expect(cfg.routes[0]).toMatchObject({ xmpp: { cert_sync: null } });
  });

  test("certificate files are remembered as given", () => {
    const files = { cert: "/etc/letsencrypt/live/photos.other.test/fullchain.pem", key: "/etc/letsencrypt/live/photos.other.test/privkey.pem" };
    expect(cleanConfig({ routes: [web({ https: { mode: "own", files } })] }, base).routes[0]).toMatchObject({ https: { mode: "own", files } });
  });

  test.each([
    ["a web app has no web side", web({ https: { mode: "none" } }), "https"],
    ["a chat server with no web side keeps a web port", chat({ s2s_port: null, http_port: 5280, cert_sync: null }, { https: { mode: "none" } }), "http_port"],
    ["the mode is made up", web({ https: { mode: "cloudflare" } }), "https"],
    ["the certificate file isn't a full path", web({ https: { mode: "own", files: { cert: "fullchain.pem", key: "/k.pem" } } }), "cert_file"],
    ["the key file walks up the tree", web({ https: { mode: "own", files: { cert: "/c.pem", key: "/etc/../root/k.pem" } } }), "key_file"],
  ])("is refused when %s", (_, route, field) => {
    expect(() => cleanConfig({ routes: [route] }, base)).toThrow(expect.objectContaining({ details: expect.objectContaining({ field }) }));
  });
});

describe("a voice server address", () => {
  const voice = (extra: Record<string, unknown> = {}) => ({ id: "voice", type: "subdomain", name: "Mumble", enabled: true, host: "voice.example.test", backend: local(64739), voice: { port: 64738 }, only_paths: ["/x"], ...extra });

  test("shows browsers a mumble:// link instead of proxying them to a port that only speaks Mumble", () => {
    const cfg = cleanConfig({ routes: [voice()] }, base);
    expect(cfg.routes[0]).toMatchObject({ voice: { port: 64738 }, backend: { port: 64738 } });
    expect(cfg.routes[0]).not.toHaveProperty("only_paths");
    const site = block(renderCaddyfile(cfg), "voice.example.test");
    expect(site).not.toContain("reverse_proxy");
    expect(site).toContain('href="mumble://voice.example.test/"');
    // Caddy would treat {braces} in a response body as placeholders.
    expect(site.match(/respond .*$/m)?.[0]).not.toMatch(/[{}]/);
  });

  test("names a port other than Mumble's usual one in the link", () => {
    const site = block(renderCaddyfile(cleanConfig({ routes: [voice({ voice: { port: 7000 } })] }, base)), "voice.example.test");
    expect(site).toContain('href="mumble://voice.example.test:7000/"');
  });
});

describe("path addresses on the base domain", () => {
  test("paths that would share a matcher name get one each, so Caddy accepts the file", () => {
    const p = (id: string, path: string, port: number) => ({ id, type: "path", name: id, enabled: true, path, backend: local(port), strip_prefix: false });
    const text = renderCaddyfile(cleanConfig({ routes: [p("a", "/a-b", 1001), p("b", "/a.b", 1002), p("c", "/a_b", 1003)] }, base));
    const defs = [...text.matchAll(/^\t(@route_\w+) path /gm)].map((m) => m[1]);
    expect(defs).toHaveLength(3);
    expect(new Set(defs).size).toBe(3);
    for (const d of defs) expect(text).toContain(`\thandle ${d} {`);
  });
});

describe("publicPorts", () => {
  test("names the address that reaches each port, through extra paths too, but not through redirects or routes that are off", () => {
    const cfg = cleanConfig(
      {
        routes: [
          { id: "umbrel", type: "subdomain", name: "Umbrel", enabled: true, host: "umbrel.example.test", backend: local(8300), extra_paths: [{ paths: ["/admin", "/admin/*"], backend: local(5275) }] },
          { id: "music", type: "subdomain", name: "Music", enabled: true, host: "music.example.test", backend: local(5274), only_paths: ["/rest/*"] },
          { id: "old", type: "subdomain", name: "Old", enabled: true, host: "old.example.test", backend: local(8130), redirect_to: "https://example.test" },
          { id: "off", type: "subdomain", name: "Off", enabled: false, host: "off.example.test", backend: local(9000) },
        ],
        fallback: { name: "Gluon", backend: local(8130) },
      },
      base,
    );
    expect(Object.fromEntries(publicPorts(cfg))).toEqual({ 8300: "umbrel.example.test", 5275: "umbrel.example.test/admin", 5274: "music.example.test/rest", 8130: "example.test" });
  });
});

describe("an address that publishes only some paths", () => {
  const music = (extra: Record<string, unknown> = {}) => ({ id: "music", type: "subdomain", name: "Navidrome", enabled: true, host: "music.example.test", backend: local(4533), only_paths: ["/rest/*", "/share/*"], ...extra });
  const text = renderCaddyfile(cleanConfig({ routes: [music()] }, base));
  const snippet = text.slice(text.indexOf("\n(not_published) {\n"), text.indexOf("\n}\n", text.indexOf("\n(not_published) {\n")) + 2);
  const page = snippet.slice(snippet.indexOf("respond <<HTML\n") + 15, snippet.indexOf("\t\tHTML 404\n"));

  test("sends the published paths to the app and everything else to the shared not-found answer", () => {
    const site = block(text, "music.example.test");
    expect(site).toContain("\t@published path /rest/* /share/*\n\thandle @published {\n\t\treverse_proxy host.docker.internal:4533\n\t}\n");
    expect(site).toContain("\thandle {\n\t\timport not_published music.example.test\n\t}\n");
    expect(site.match(/reverse_proxy/g)).toHaveLength(1);
    // Defined once, before the first site that imports it.
    expect(text.match(/^\(not_published\) \{$/gm)).toHaveLength(1);
    expect(text.indexOf("(not_published) {")).toBeLessThan(text.indexOf("import not_published"));
  });

  test("browsers get an HTML page with a 404 that is never cached or indexed", () => {
    expect(snippet).toContain("\theader Cache-Control no-store\n\theader X-Robots-Tag noindex\n");
    expect(snippet).toContain("\t@browser {\n\t\tmethod GET HEAD\n\t\theader Accept *text/html*\n\t}\n");
    expect(snippet).toContain('\thandle @browser {\n\t\theader Content-Type "text/html; charset=utf-8"\n');
    expect(snippet).toMatch(/\n\t\tHTML 404\n/);
    expect(page).toMatch(/^\t\t<!doctype html><html lang="en">/);
    expect(page.match(/<h1>/g)).toHaveLength(1);
    expect(page).toContain('<meta name="viewport"');
    expect(page).toContain("<title>");
  });

  test("API clients and other methods keep an empty 404", () => {
    expect(snippet).toMatch(/\n\thandle \{\n\t\trespond 404\n\t\}\n\}$/);
  });

  test("the page names nothing behind the address, and the host comes from Gluon, not the request", () => {
    for (const secret of ["Navidrome", "4533", "/rest", "/share", "host.docker.internal", "Gluon", "music.example.test"]) expect(snippet).not.toContain(secret);
    expect(page).toContain("{args[0]}");
    expect(page).not.toMatch(/\{(host|http\.|path|uri|query|header)/);
    // Self-contained: nothing loaded from anywhere, and every line lives inside the heredoc's indent.
    expect(page).not.toMatch(/\b(src|href)=|@import|url\(|<script/);
    for (const line of page.trimEnd().split("\n")) expect(line.startsWith("\t\t")).toBe(true);
    expect(page.replace("<!doctype", "")).not.toMatch(/—|!/);
    expect(page.length).toBeLessThan(2500);
  });

  test("isn't written into Caddyfiles that don't need it", () => {
    const plain = renderCaddyfile(cleanConfig({ routes: [web()] }, base));
    expect(plain).not.toContain("not_published");
    expect(block(plain, "photos.other.test")).toContain("\thandle {\n\t\treverse_proxy host.docker.internal:2283\n\t}\n");
  });
});

describe("ports that chat and voice apps reach directly", () => {
  const cfg = cleanConfig(
    {
      routes: [
        chat({ s2s_port: 5269, http_port: 5280, cert_sync: null }),
        { id: "voice", type: "subdomain", name: "Mumble", enabled: true, host: "voice.example.test", backend: local(64738), voice: { port: 64738 } },
      ],
      fallback: { name: "Gluon", backend: local(8130) },
    },
    base,
  );

  test("aren't counted as reached through Caddy; only a chat server's web side is", () => {
    expect(Object.fromEntries(publicPorts(cfg))).toEqual({ 5280: "chat.example.test", 8130: "example.test" });
  });

  test("don't send dashboard tiles for the chat client port to the chat domain's web page", () => {
    const text = renderCaddyfile(cfg);
    expect(text).toContain('[5280, "https://chat.example.test"]');
    expect(text).not.toContain("[5222,");
    expect(text).not.toContain("[64738,");
  });
});

describe("a site from Sites", () => {
  const site = (extra: Record<string, unknown> = {}) => ({ id: "site-ab12cd34", type: "subdomain", name: "Blog", enabled: true, host: "blog.example.test", backend: local(1), site: { id: "ab12cd34", version: "20261025T120000Z" }, ...extra });

  test("serves the published version's files from the folder Caddy mounts, wherever that is, and proxies nothing", () => {
    const cfg = cleanConfig({ routes: [site()] }, base);
    const text = block(renderCaddyfile(cfg), "blog.example.test");
    expect(text).toContain("\troot * /etc/caddy/sites/ab12cd34/20261025T120000Z\n");
    expect(text).toContain("\ttry_files {path} {path}.html\n\tfile_server\n");
    expect(text).not.toContain("reverse_proxy");
    expect(block(renderCaddyfile(cfg, "/config/caddy"), "blog.example.test")).toContain("\troot * /config/caddy/sites/ab12cd34/20261025T120000Z\n");
  });

  test("pages are revalidated on every visit and other files are cached for a few minutes", () => {
    const text = block(renderCaddyfile(cleanConfig({ routes: [site()] }, base)), "blog.example.test");
    expect(text).toContain('\t@pages path_regexp \\.html?$|/[^/.]*$\n\theader @pages Cache-Control "no-cache"\n');
    expect(text).toContain('\t@assets not path_regexp \\.html?$|/[^/.]*$\n\theader @assets Cache-Control "public, max-age=300"\n');
  });

  test("shows the site's own 404 page only when the version has one", () => {
    const own = block(renderCaddyfile(cleanConfig({ routes: [site({ site: { id: "ab12cd34", version: "20261025T120000Z", own_404: true } })] }, base)), "blog.example.test");
    expect(own).toContain("\t\t\trewrite * /404.html\n\t\t\tfile_server {\n\t\t\t\tstatus 404\n");
    const plain = block(renderCaddyfile(cleanConfig({ routes: [site()] }, base)), "blog.example.test");
    expect(plain).not.toContain("404.html");
    expect(plain).toContain('respond "{err.status_code} {err.status_text}"');
    // A 404 for an image that's published later mustn't stay in browsers' caches.
    expect(plain).toContain('\thandle_errors {\n\t\theader {\n\t\t\tCache-Control "no-cache"\n');
  });

  test("validation keeps the version, points the backend at Caddy itself and drops what only apps use", () => {
    const r = cleanConfig({ routes: [site({ only_paths: ["/x/*"], extra_paths: [{ paths: ["/a"], backend: local(2) }], site: { id: "ab12cd34", version: "20261025T120000Z-2", own_404: "yes" } })] }, base).routes[0]!;
    expect(r).toMatchObject({ site: { id: "ab12cd34", version: "20261025T120000Z-2" }, backend: { host: "host.docker.internal", port: 443, tls: false } });
    expect(r).not.toHaveProperty("only_paths");
    expect(r).not.toHaveProperty("extra_paths");
    expect(r.type === "subdomain" && r.site).not.toHaveProperty("own_404");
  });

  test.each([
    ["the version walks out of the sites folder", { id: "ab12cd34", version: "../../etc" }],
    ["the site id isn't one Gluon made", { id: "AB/12", version: "20261025T120000Z" }],
  ])("is refused when %s", (_, s) => {
    expect(() => cleanConfig({ routes: [site({ site: s })] }, base)).toThrow(expect.objectContaining({ details: expect.objectContaining({ field: "site" }) }));
  });

  test("a site changes no other address's block, and isn't offered as an app tile or a port reached from outside", () => {
    const others = [
      web({ https: { mode: "own" } }),
      chat({ s2s_port: 5269, http_port: 5280, cert_sync: null }),
      { id: "umbrel", type: "subdomain", name: "Umbrel", enabled: true, host: "umbrel.example.test", backend: local(8300), extra_paths: [{ paths: ["/admin"], backend: local(5275) }] },
      { id: "music", type: "subdomain", name: "Music", enabled: true, host: "music.example.test", backend: local(5274), only_paths: ["/rest/*"] },
      { id: "old", type: "subdomain", name: "Old", enabled: true, host: "old.example.test", backend: local(8130), redirect_to: "https://example.test" },
      { id: "voice", type: "subdomain", name: "Mumble", enabled: true, host: "voice.example.test", backend: local(64738), voice: { port: 64738 } },
      { id: "photos-path", type: "path", name: "Photos", enabled: true, path: "/photos", backend: local(2342), strip_prefix: true },
      { id: "go", type: "redirect", name: "Go", enabled: true, path: "/go", target: "https://photos.other.test" },
    ];
    const without = renderCaddyfile(cleanConfig({ routes: others }, base));
    const withSite = renderCaddyfile(cleanConfig({ routes: [...others, site()] }, base));
    const start = withSite.indexOf("\n\n# Blog.");
    const siteBlock = withSite.slice(start, withSite.indexOf("\n}\n", start) + 2);
    expect(siteBlock).toContain("\nblog.example.test {\n");
    expect(withSite.replace(siteBlock, "")).toBe(without);
    expect(Object.fromEntries(publicPorts(cleanConfig({ routes: [site()] }, base)))).toEqual({ 80: "example.test" });
  });
});

describe("addresses marked direct (skipping Cloudflare's proxy)", () => {
  const web = (id: string, host: string, extra: Record<string, unknown> = {}) => ({ id, type: "subdomain", name: id, enabled: true, host, backend: { host: "host.docker.internal", port: 8096, tls: false }, ...extra });

  test("keep the flag on web names and serve them as before", () => {
    const cfg = cleanConfig({ routes: [web("tv", "tv.example.test", { direct: true })] }, base);
    expect((cfg.routes[0] as { direct?: boolean }).direct).toBe(true);
    expect(block(renderCaddyfile(cfg), "tv.example.test")).toContain("reverse_proxy host.docker.internal:8096");
  });

  test("chat and voice can't be marked direct, since they're never proxied anyway", () => {
    const cfg = cleanConfig({ routes: [chat({ s2s_port: null, http_port: null, cert_sync: null }, { direct: true })] }, base);
    expect((cfg.routes[0] as { direct?: boolean }).direct).toBeUndefined();
  });

  test("a stray tunnel setting from a client is dropped, and the Caddyfile is the one Gluon always wrote", () => {
    const cfg = cleanConfig({ routes: [], tunnel: { zone: "example.test" } } as never, base);
    expect((cfg as { tunnel?: unknown }).tunnel).toBeUndefined();
    expect(renderCaddyfile(cfg)).toContain("trusted_proxies static 173.245.48.0/20");
  });
});

describe("Gluon on the main address", () => {
  const gluon = { host: "host.docker.internal", port: 8130, tls: false };
  const photos = { id: "photos", type: "path", name: "Photos", enabled: true, path: "/photos", backend: { host: "host.docker.internal", port: 2283, tls: false } };
  const onBase: RoutesConfig = { ...base, fallback: { name: "Gluon", backend: gluon } };

  test("refuses apps on its paths, which would share Gluon's sign-in", () => {
    expect(() => cleanConfig({ routes: [photos] }, onBase)).toThrow(expect.objectContaining({ details: expect.objectContaining({ route: "photos", field: "path" }) }));
    const gluonPath = { id: "g", type: "path", name: "Gluon", enabled: true, path: "/gluon", backend: gluon };
    expect(() => cleanConfig({ routes: [gluonPath, photos] }, base)).toThrow(/share Gluon's sign-in/);
  });

  test("still allows redirects, disabled paths, subdomains, and paths when Gluon lives elsewhere", () => {
    const redirect = { id: "r", type: "redirect", name: "Old", enabled: true, path: "/old", target: "https://photos.example.test" };
    const sub = { id: "s", type: "subdomain", name: "Photos", enabled: true, host: "photos.example.test", backend: photos.backend };
    expect(cleanConfig({ routes: [redirect, sub, { ...photos, enabled: false }] }, onBase).routes).toHaveLength(3);
    expect(cleanConfig({ routes: [photos] }, base).routes).toHaveLength(1);
  });
});

describe("a chat server on Caddy's network", () => {
  const onNet = { s2s_port: 5369, http_port: 5280, http_host: "quark-quark-1", tls_port: 5323, cert_sync: { container: "quark-quark-1", dir: "/etc/quark/certs" } };

  test("proxies the web side to the container by name, not a host port", () => {
    const cfg = cleanConfig({ routes: [chat(onNet, { backend: { host: "host.docker.internal", port: 5322, tls: false } })] }, base);
    const site = block(renderCaddyfile(cfg), "chat.example.test");
    expect(site).toContain("reverse_proxy quark-quark-1:5280");
    expect(site).not.toContain("host.docker.internal:5280");
    expect(renderCaddyfile(cfg)).toContain("# Chat apps connect straight to port 5322 and other servers to 5369, not through Caddy.");
  });

  test("keeps the container and TLS port through a save, and publishes no host port for the web side", () => {
    const cfg = cleanConfig({ routes: [chat(onNet, { backend: { host: "host.docker.internal", port: 5322, tls: false } })] }, base);
    const r = cfg.routes[0]!;
    expect(r.type === "subdomain" && r.xmpp).toMatchObject({ http_host: "quark-quark-1", http_port: 5280, tls_port: 5323 });
    expect([...publicPorts(cfg).keys()]).not.toContain(5280);
    expect(appLinks(cfg.routes)).toEqual([]);
  });

  test("the container's own 5280 can match a port the host uses for something else", () => {
    const cfg = cleanConfig({ routes: [chat(onNet, { backend: { host: "host.docker.internal", port: 5280, tls: false } })] }, base);
    expect(cfg.routes[0]!.type === "subdomain" && cfg.routes[0]!.xmpp?.http_host).toBe("quark-quark-1");
  });

  test("refuses names that would break out of the Caddyfile, and a container with no port", () => {
    for (const bad of ["quark 1", "quark\n}", "{env.X}", "-quark", "a".repeat(64)]) {
      expect(() => cleanConfig({ routes: [chat({ ...onNet, http_host: bad })] }, base)).toThrow("That isn't a container name Caddy can reach.");
    }
    expect(() => cleanConfig({ routes: [chat({ ...onNet, http_port: null })] }, base)).toThrow(/web side listens/);
    expect(() => cleanConfig({ routes: [chat({ ...onNet, tls_port: 5222 })] }, base)).toThrow(/TLS port/);
  });

  test("an address without http_host still goes to the published port", () => {
    const cfg = cleanConfig({ routes: [chat({ s2s_port: 5269, http_port: 5380, cert_sync: null })] }, base);
    expect(block(renderCaddyfile(cfg), "chat.example.test")).toContain("reverse_proxy host.docker.internal:5380");
    expect([...publicPorts(cfg).keys()]).toContain(5380);
  });
});
