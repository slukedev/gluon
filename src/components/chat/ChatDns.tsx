"use client";
import * as React from "react";
import { srvProblem, type ChatDnsView } from "@/lib/chat-srv";
import { api, ApiError, useApi } from "@/lib/client/api";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Surface";
import { toast } from "@/components/ui/Toast";
import { SrvRecords } from "./SrvRecords";

/** Shown only while chat apps can't find this domain: what's wrong, the records, and Cloudflare's fix when it has one. */
export function ChatDns({ appId, host }: { appId: string; host: string }) {
  const { data, mutate } = useApi<{ domains: ChatDnsView[] }>(`/api/chat/${encodeURIComponent(appId)}/dns`, { refresh: 60_000 });
  const [pending, start] = React.useTransition();
  const d = data?.domains.find((x) => x.domain === host.toLowerCase());
  if (!d || !d.fixes.length) return null;
  // Not looked up yet, but on ports apps can't guess: the records are needed either way.
  const checks = d.checks ?? d.wants.map((w) => ({ ...w, seen: [], state: w.required ? ("missing" as const) : ("ok" as const) }));
  const problem = srvProblem(checks, d.server);
  if (!problem) return null;
  const signIn = checks.some((c) => c.service === "xmpp-client" && c.state !== "ok");
  const canFix = d.managed && !d.conflict;

  const fix = () =>
    start(async () => {
      try {
        const r = await api.post<{ message: string }>("/api/remedies", { action: "chat.srv.fix", params: { domain: d.domain }, findingId: `chat.srv:${d.domain}` });
        toast.success(r.message);
        await mutate();
      } catch (e) {
        toast.error("Couldn't set the records", { description: e instanceof ApiError ? e.message : "Try again in a moment." });
      }
    });

  return (
    <Notice
      tone={d.checks ? (signIn ? "fault" : "attention") : "neutral"}
      title={signIn ? `Chat apps can't find ${d.domain}` : `Other chat servers can't find ${d.domain}`}
      action={
        canFix ? (
          <Button size="sm" variant="primary" onClick={fix} loading={pending}>
            {checks.some((c) => c.state === "wrong") ? "Fix the records" : "Add the records"}
          </Button>
        ) : undefined
      }
    >
      {problem} {d.conflict ?? (canFix ? "Gluon can set these in Cloudflare:" : "Add these at your DNS provider:")}
      <SrvRecords records={d.fixes} label={`DNS records for ${d.domain}`} />
    </Notice>
  );
}
