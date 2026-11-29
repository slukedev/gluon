import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";

/**
 * Web chat as a browser sees it: a BOSH session request and a WebSocket stream opened through Caddy
 * on the chat domain. This is what catches a chat server that turns down proxied requests as
 * unencrypted, which a port check can't see.
 */

export interface WebChatResult {
  ok: boolean;
  bosh: { ok: boolean; problem: string | null };
  websocket: { ok: boolean; problem: string | null };
}

export interface ProbeTarget {
  domain: string;
  /** Where Caddy listens, and whether it's plain HTTP (something in front handles HTTPS). */
  host: string;
  port: number;
  plain: boolean;
  timeoutMs?: number;
}

const snippet = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 160);
const CONDITION_RE = /\bcondition=['"]([a-z-]+)['"]/;

export function boshBody(domain: string, rid = crypto.randomInt(1_000_000, 2 ** 31)): string {
  return `<body content='text/xml; charset=utf-8' hold='1' rid='${rid}' to='${domain}' ver='1.6' wait='5' xml:lang='en' xmpp:version='1.0' xmlns='http://jabber.org/protocol/httpbind' xmlns:xmpp='urn:xmpp:xbosh'/>`;
}

export function judgeBosh(status: number | null, body: string, error: string | null): { ok: boolean; problem: string | null } {
  if (error) return { ok: false, problem: error };
  if (status === 502 || status === 503 || status === 504) return { ok: false, problem: `Caddy couldn't reach the chat server's web side (HTTP ${status}).` };
  if (status !== 200) return { ok: false, problem: `The chat server turned down BOSH (HTTP ${status}${body.trim() ? `: ${snippet(body)}` : ""}).` };
  if (!/<body\b/.test(body)) return { ok: false, problem: "The answer to a BOSH request wasn't BOSH." };
  if (/\btype=['"]terminate['"]/.test(body)) return { ok: false, problem: `The chat server ended the BOSH session straight away (${body.match(CONDITION_RE)?.[1] ?? "no reason given"}).` };
  return { ok: true, problem: null };
}

/** A text frame from a client, which RFC 6455 says must be masked. */
export function wsFrame(text: string, mask: Buffer = crypto.randomBytes(4)): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x81, 0x80 | len]) : len < 65536 ? Buffer.from([0x81, 0x80 | 126, len >> 8, len & 0xff]) : null;
  if (!head) throw new Error("frame too large");
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i]! ^ mask[i % 4]!;
  return Buffer.concat([head, mask, masked]);
}

/** Whole frames from a server (unmasked), and what's left over for the next chunk. */
export function readFrames(buf: Buffer): { frames: { op: number; text: string }[]; rest: Buffer } {
  const frames: { op: number; text: string }[] = [];
  let at = 0;
  while (buf.length - at >= 2) {
    const op = buf[at]! & 0x0f;
    const masked = (buf[at + 1]! & 0x80) !== 0;
    let len = buf[at + 1]! & 0x7f;
    let off = at + 2;
    if (len === 126) {
      if (buf.length < off + 2) break;
      len = buf.readUInt16BE(off);
      off += 2;
    } else if (len === 127) {
      if (buf.length < off + 8) break;
      len = Number(buf.readBigUInt64BE(off));
      off += 8;
    }
    const key = masked ? buf.subarray(off, off + 4) : null;
    if (masked) off += 4;
    if (buf.length < off + len) break;
    const data = Buffer.from(buf.subarray(off, off + len));
    if (key) for (let i = 0; i < data.length; i++) data[i] = data[i]! ^ key[i % 4]!;
    frames.push({ op, text: op === 8 ? (data.length > 2 ? data.subarray(2).toString("utf8") : "") : data.toString("utf8") });
    at = off + len;
  }
  return { frames, rest: buf.subarray(at) };
}

export function judgeWs(frames: { op: number; text: string }[]): { ok: boolean; problem: string | null } | null {
  for (const f of frames) {
    if (f.op === 8) return { ok: false, problem: `The chat server closed the WebSocket${f.text ? ` (${snippet(f.text)})` : ""}.` };
    if (f.op !== 1) continue;
    const err = f.text.match(/<stream:error\b[\s\S]*?<([a-z-]+)\s/)?.[1] ?? f.text.match(/<([a-z-]+)\s+xmlns=['"]urn:ietf:params:xml:ns:xmpp-streams['"]/)?.[1];
    if (err) return { ok: false, problem: `The chat server turned down the WebSocket stream (${err}).` };
    if (/<close\b/.test(f.text)) return { ok: false, problem: "The chat server closed the WebSocket stream straight away." };
    if (/<open\b/.test(f.text)) return { ok: true, problem: null };
  }
  return null;
}

function request(t: ProbeTarget, path: string, init: http.RequestOptions) {
  const opts = { host: t.host, port: t.port, path, agent: false, timeout: t.timeoutMs ?? 8000, ...init, headers: { Host: t.domain, "User-Agent": "Gluon-status/1", ...init.headers } };
  return t.plain ? http.request(opts) : https.request({ ...opts, servername: t.domain, rejectUnauthorized: false });
}

const connectError = (e: NodeJS.ErrnoException) => (e.code === "ETIMEDOUT" ? "Caddy didn't answer in time." : e.code === "ECONNREFUSED" ? "Nothing answers where Caddy should be." : `Couldn't reach Caddy (${e.code ?? e.message}).`);

export function probeBosh(t: ProbeTarget): Promise<{ ok: boolean; problem: string | null }> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: { ok: boolean; problem: string | null }) => {
      if (done) return;
      done = true;
      resolve(r);
    };
    const body = boshBody(t.domain);
    const req = request(t, "/http-bind", { method: "POST", headers: { "Content-Type": "text/xml; charset=utf-8", "Content-Length": Buffer.byteLength(body), Connection: "close" } });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size <= 16_384) chunks.push(c);
        else res.destroy();
      });
      res.on("end", () => finish(judgeBosh(res.statusCode ?? null, Buffer.concat(chunks).toString("utf8"), null)));
      res.on("close", () => finish(judgeBosh(res.statusCode ?? null, Buffer.concat(chunks).toString("utf8"), null)));
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.on("error", (e: NodeJS.ErrnoException) => finish(judgeBosh(null, "", connectError(e))));
    req.end(body);
  });
}

export function probeWebSocket(t: ProbeTarget): Promise<{ ok: boolean; problem: string | null }> {
  return new Promise((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (r: { ok: boolean; problem: string | null }, socket?: { destroy: () => void }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve(r);
    };
    const req = request(t, "/xmpp-websocket", {
      method: "GET",
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"), "Sec-WebSocket-Protocol": "xmpp" },
    });
    timer = setTimeout(() => {
      req.destroy();
      finish({ ok: false, problem: "The WebSocket didn't answer in time." });
    }, t.timeoutMs ?? 8000);
    req.on("upgrade", (_res, socket, head) => {
      let buf: Buffer = Buffer.from(head);
      const look = () => {
        const { frames, rest } = readFrames(buf);
        buf = Buffer.from(rest);
        const verdict = judgeWs(frames);
        if (verdict) finish(verdict, socket);
      };
      socket.on("data", (c: Buffer) => {
        buf = Buffer.concat([buf, c]);
        look();
      });
      socket.on("close", () => finish({ ok: false, problem: "The chat server closed the WebSocket without a word." }));
      socket.on("error", () => finish({ ok: false, problem: "The WebSocket connection failed." }, socket));
      socket.write(wsFrame(`<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" to="${t.domain}" version="1.0"/>`));
      look();
    });
    req.on("response", (res) => {
      res.resume();
      const s = res.statusCode ?? 0;
      finish({ ok: false, problem: s >= 502 && s <= 504 ? `Caddy couldn't reach the chat server's web side (HTTP ${s}).` : `The chat server turned down the WebSocket (HTTP ${s}).` });
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.on("error", (e: NodeJS.ErrnoException) => finish({ ok: false, problem: connectError(e) }));
    req.end();
  });
}

export async function probeWebChat(t: ProbeTarget): Promise<WebChatResult> {
  const [bosh, websocket] = await Promise.all([probeBosh(t), probeWebSocket(t)]);
  return { ok: bosh.ok && websocket.ok, bosh, websocket };
}
