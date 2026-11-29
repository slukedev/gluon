import { isMap, isSeq, parseDocument, YAMLMap, YAMLSeq } from "yaml";
import { parsePortString, scalarText } from "@/lib/builder/compose";
import { chatServerOf } from "@/lib/service-kind";
import { QUARK_CONTAINER_PORTS } from "@/lib/chat-ports";

/**
 * Moves a chat server's compose file (Quark or Prosody) onto Caddy's network: the web port stops
 * being published on the host and the service joins `network`, declared as one that already
 * exists. Everything else, comments included, stays as it was. null when the file isn't shaped
 * the way Gluon writes it (no single chat server, host networking, the network declared as the
 * app's own), so it's left alone.
 */
export function attachToProxy(text: string, network: string): { text: string; service: string; changed: boolean } | null {
  const doc = parseDocument(text, { keepSourceTokens: false });
  if (doc.errors.length) return null;
  const services = doc.get("services", true);
  if (!isMap(services)) return null;
  const quark = services.items.filter((p) => isMap(p.value) && !!chatServerOf(scalarText((p.value as YAMLMap).get("image", true)) ?? ""));
  if (quark.length !== 1) return null;
  const service = scalarText(quark[0]!.key) ?? "";
  const node = quark[0]!.value as YAMLMap;
  if (node.has("network_mode")) return null;

  const top = doc.get("networks", true);
  if (top !== undefined && top !== null && !isMap(top)) return null;
  const declared = isMap(top) ? top.get(network, true) : undefined;
  const external = isMap(declared) && (declared.get("external") === true || isMap(declared.get("external", true)));
  // Declared without external, it would be a new network of the app's own, not Caddy's.
  if (declared !== undefined && !external) return null;

  let changed = false;
  const ports = node.get("ports", true);
  if (isSeq(ports)) {
    const keep = ports.items.filter((item) => {
      const s = scalarText(item);
      if (s !== null) {
        const p = parsePortString(s);
        return !(p.container === QUARK_CONTAINER_PORTS.http && p.proto === "tcp");
      }
      if (isMap(item)) return !(Number(scalarText(item.get("target", true))) === QUARK_CONTAINER_PORTS.http && (scalarText(item.get("protocol", true)) ?? "tcp") === "tcp");
      return true;
    });
    if (keep.length !== ports.items.length) {
      changed = true;
      if (keep.length) ports.items = keep;
      else node.delete("ports");
    }
  }

  const nets = node.get("networks", true);
  if (isSeq(nets)) {
    const names = nets.items.map((n) => scalarText(n));
    if (!names.includes(network)) {
      nets.items.push(doc.createNode(network));
      changed = true;
    }
  } else if (isMap(nets)) {
    if (!nets.has(network)) {
      nets.set(doc.createNode(network), null);
      changed = true;
    }
  } else {
    const seq = new YAMLSeq();
    seq.items.push(doc.createNode("default"), doc.createNode(network));
    node.set("networks", seq);
    changed = true;
  }

  if (declared === undefined) {
    if (!isMap(top)) doc.set("networks", doc.createNode({}));
    (doc.get("networks", true) as YAMLMap).set(doc.createNode(network), doc.createNode({ external: true }));
    changed = true;
  }
  return { text: changed ? doc.toString({ lineWidth: 0 }) : text, service, changed };
}

/** Whether the compose still publishes Quark's web port on the host. */
export function publishesWebPort(text: string): boolean {
  const doc = parseDocument(text);
  const services = doc.get("services", true);
  if (!isMap(services)) return false;
  return services.items.some((p) => {
    if (!isMap(p.value) || !chatServerOf(scalarText(p.value.get("image", true)) ?? "")) return false;
    const ports = p.value.get("ports", true);
    return isSeq(ports) && ports.items.some((i) => {
      const s = scalarText(i);
      return s !== null && parsePortString(s).container === QUARK_CONTAINER_PORTS.http;
    });
  });
}
