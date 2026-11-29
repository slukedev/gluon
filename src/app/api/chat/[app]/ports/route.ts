import { route } from "@/server/api";
import { param } from "@/app/api/docker/params";
import { chatForwarding, forwardChat } from "@/server/router/service";

/** The chat server's ports and what the router does with each, from Gluon's last read of it. */
export const GET = route({ auth: "admin" }, async ({ params }) => chatForwarding(param(params.app)));

/** Forward what's missing through the router, the same way Network's port forwarding does. */
export const POST = route({ auth: "admin", recent: true, burst: { limit: 6, windowMs: 60_000 } }, async ({ params, user, ip, zone }) => forwardChat(user, { ip, zone }, param(params.app)));
