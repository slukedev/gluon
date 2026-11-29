import { beforeEach, describe, expect, it, vi } from "vitest";

/** Quark's console, as far as config goes: one file it checks before it saves. */
const quark = vi.hoisted(() => ({ text: "", calls: [] as string[], reject: null as string | null }));
vi.mock("./quark", () => ({
  quarkCtl: async (_t: unknown, cmd: string, args: { text?: string } = {}) => {
    quark.calls.push(cmd);
    if (cmd === "config.get") return { file: "/etc/quark/quark.toml", text: quark.text };
    if (cmd === "config.check") return quark.reject ? { ok: false, line: 4, message: quark.reject } : { ok: true, line: null, message: "" };
    if (cmd === "config.set") {
      quark.text = args.text!;
      return { ok: true };
    }
    throw new Error(`unexpected ${cmd}`);
  },
}));
vi.mock("../docker/client", () => ({ docker: () => ({}) }));

const { applyTrustedProxies } = await import("./proxy");
const { trustedProxiesIn } = await import("./quark-toml");

beforeEach(() => {
  quark.text = '[server]\ndomain = "chat.example.com"\n\n[http]\nport = 5280\n';
  quark.calls = [];
  quark.reject = null;
});

describe("keeping Quark's trusted proxies on Caddy's address", () => {
  it("adds Caddy's own address, then follows it when Caddy is recreated with a new one", async () => {
    const t = { id: "c1" };
    expect(await applyTrustedProxies(t, ["172.30.0.2"])).not.toBeNull();
    expect(trustedProxiesIn(quark.text)).toEqual(["172.30.0.2"]);
    expect(quark.calls).toEqual(["config.get", "config.check", "config.set"]);

    quark.calls = [];
    expect(await applyTrustedProxies(t, ["172.30.0.2"])).toBeNull();
    expect(quark.calls).toEqual(["config.get"]);

    quark.calls = [];
    const before = quark.text;
    expect(await applyTrustedProxies(t, ["172.30.0.7"])).toBe(before);
    expect(trustedProxiesIn(quark.text)).toEqual(["172.30.0.7"]);
    // Only ever the one address: a range would trust the network's gateway too.
    expect(quark.text).not.toMatch(/\/\d+"/);
    expect(quark.text).toContain("port = 5280");
  });

  it("leaves the file alone when Quark doesn't accept the change", async () => {
    quark.reject = "invalid address";
    const before = quark.text;
    await expect(applyTrustedProxies({ id: "c1" }, ["172.30.0.2"])).rejects.toThrow("Quark didn't accept trusted_proxies on line 4: invalid address");
    expect(quark.text).toBe(before);
    expect(quark.calls).not.toContain("config.set");
  });

  it("won't rewrite an inline http table", async () => {
    quark.text = "http = { port = 5280 }\n";
    await expect(applyTrustedProxies({ id: "c1" }, ["172.30.0.2"])).rejects.toThrow(/inline table/);
  });
});
