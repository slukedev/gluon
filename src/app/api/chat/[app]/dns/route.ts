import { route } from "@/server/api";
import { param } from "@/app/api/docker/params";
import { chatDnsFor } from "@/server/chat/srv-check";

/** The chat domains' SRV records as last checked; asking never waits on DNS. */
export const GET = route({ auth: "admin" }, async ({ params }) => ({ domains: chatDnsFor(param(params.app)) }));
