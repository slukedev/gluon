import { describe, expect, it } from "vitest";
import { Cloudflare, CloudflareError, srvDataOf } from "./api";

type Call = { url: string; init: RequestInit };

function fake(answers: ((c: Call) => { status?: number; body: unknown })[]) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const c = { url, init };
    calls.push(c);
    const a = answers[Math.min(calls.length - 1, answers.length - 1)]!(c);
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const ok = (result: unknown, info?: { page: number; total_pages: number }) => ({ body: { success: true, result, result_info: info } });

describe("Cloudflare client", () => {
  it("follows every page of a zone's records and sends the token as a bearer", async () => {
    const { f, calls } = fake([
      () => ok([{ id: "1", name: "a.example.com", type: "A", content: "203.0.113.7", proxied: false, comment: null }], { page: 1, total_pages: 2 }),
      () => ok([{ id: "2", name: "example.com", type: "CNAME", content: "t.cfargotunnel.com", proxied: true, comment: "Managed by Gluon" }], { page: 2, total_pages: 2 }),
    ]);
    const recs = await new Cloudflare("tok", f).records("z1");
    expect(recs.map((r) => r.id)).toEqual(["1", "2"]);
    expect(calls[1]!.url).toContain("/zones/z1/dns_records?per_page=500&page=2");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });

  it("refuses to plan from part of a zone when Cloudflare keeps saying there are more pages", async () => {
    const { f, calls } = fake([(c) => ok([{ id: c.url.replace(/^.*page=/, ""), name: "a.example.com", type: "A", content: "203.0.113.7" }], { page: 1, total_pages: 999 })]);
    await expect(new Cloudflare("tok", f).records("z1")).rejects.toThrow(/more than Gluon reads at once/);
    expect(calls).toHaveLength(50);
  });

  it("turns Cloudflare's error codes into something a person can act on", async () => {
    const { f } = fake([
      () => ({ status: 401, body: { success: false, errors: [{ code: 1000, message: "Invalid API Token" }], result: null } }),
      () => ({ status: 403, body: { success: false, errors: [{ code: 9109, message: "Unauthorized to access requested resource" }], result: null } }),
    ]);
    const cf = new Cloudflare("tok", f);
    const bad = await cf.zones().catch((e) => e);
    expect(bad).toBeInstanceOf(CloudflareError);
    expect(bad.message).toMatch(/didn't accept the token/);
    // A bad token is the person's to fix, not a server fault.
    expect(bad.status).toBe(400);
    expect((await cf.zones().catch((e) => e)).message).toMatch(/missing a permission/);
  });

  it("reports missing DNS edit rights as false rather than failing the whole check", async () => {
    const { f } = fake([() => ok([]), () => ({ status: 403, body: { success: false, errors: [{ code: 10000, message: "Authentication error" }], result: null } })]);
    await expect(new Cloudflare("tok", f).canEditDns("z1", "example.com")).resolves.toBe(false);
  });

  it("clears a check record an interrupted check left behind before trying again", async () => {
    const { f, calls } = fake([() => ok([{ id: "old" }]), () => ok(null), () => ok({ id: "new" }), () => ok(null)]);
    await expect(new Cloudflare("tok", f).canEditDns("z1", "example.com")).resolves.toBe(true);
    expect(calls.map((c) => `${c.init.method} ${c.url.replace(/^.*\/zones\/z1/, "")}`)).toEqual([
      "GET /dns_records?type=TXT&name=_gluon-check.example.com",
      "DELETE /dns_records/old",
      "POST /dns_records",
      "DELETE /dns_records/new",
    ]);
  });
});

describe("SRV records in Cloudflare", () => {
  it("reads an SRV record's parts from data, or from content when data is missing", async () => {
    const { f } = fake([
      () =>
        ok([
          { id: "1", name: "_xmpp-client._tcp.chat.example.com", type: "SRV", content: "5 5322 chat.example.com", priority: 0, data: { priority: 0, weight: 5, port: 5322, target: "Chat.Example.com." } },
          { id: "2", name: "_xmpp-server._tcp.chat.example.com", type: "SRV", content: "10 5369 chat.example.com.", priority: 20 },
          { id: "3", name: "_xmpps-client._tcp.chat.example.com", type: "SRV", content: "1 10 5323 chat.example.com" },
          { id: "4", name: "chat.example.com", type: "A", content: "203.0.113.7" },
        ]),
    ]);
    const recs = await new Cloudflare("tok", f).allRecords("z1");
    expect(recs.map((r) => r.srv)).toEqual([
      { priority: 0, weight: 5, port: 5322, target: "chat.example.com" },
      { priority: 20, weight: 10, port: 5369, target: "chat.example.com" },
      { priority: 1, weight: 10, port: 5323, target: "chat.example.com" },
      null,
    ]);
    expect(srvDataOf({ type: "SRV", content: "garbage" })).toBeNull();
  });

  it("creates with POST and rewrites with PUT, sending the parts as data with Gluon's note", async () => {
    const { f, calls } = fake([() => ok({ id: "new" })]);
    const cf = new Cloudflare("tok", f);
    const d = { priority: 0, weight: 5, port: 5322, target: "chat.example.com" };
    await cf.putSrv("z1", null, "_xmpp-client._tcp.chat.example.com", d, "Managed by Gluon");
    await cf.putSrv("z1", "rec9", "_xmpp-client._tcp.chat.example.com", { ...d, port: 5422 }, "Managed by Gluon");
    expect(calls.map((c) => `${c.init.method} ${c.url.replace(/^.*\/client\/v4/, "")}`)).toEqual(["POST /zones/z1/dns_records", "PUT /zones/z1/dns_records/rec9"]);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ type: "SRV", name: "_xmpp-client._tcp.chat.example.com", ttl: 1, comment: "Managed by Gluon", data: d });
    expect(JSON.parse(String(calls[1]!.init.body)).data.port).toBe(5422);
  });

  it("says plainly when the token can't write the record", async () => {
    const { f } = fake([() => ({ status: 403, body: { success: false, errors: [{ code: 10000, message: "Authentication error" }], result: null } })]);
    await expect(new Cloudflare("tok", f).putSrv("z1", null, "_xmpp-client._tcp.chat.example.com", { priority: 0, weight: 5, port: 5322, target: "chat.example.com" }, "x")).rejects.toThrow("The token is missing a permission this needs.");
  });
});
