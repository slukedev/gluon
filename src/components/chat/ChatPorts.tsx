"use client";
import * as React from "react";
import Link from "next/link";
import { portText, type ChatPortsView, type ChatPortT } from "@/lib/router-types";
import { api, ApiError, useApi } from "@/lib/client/api";
import { Button, LinkButton } from "@/components/ui/Button";
import { CopyButton } from "@/components/ui/CopyButton";
import { Notice, Panel } from "@/components/ui/Surface";
import { toast } from "@/components/ui/Toast";
import { NeedState } from "@/components/network/PortForwarding";
import f from "@/components/network/forwarding.module.css";
import s from "./chat.module.css";

const portsUrl = (appId: string) => `/api/chat/${encodeURIComponent(appId)}/ports`;

/** The chat server's ports for one of its domains, with the call relay's when calls are on. */
export function useChatPorts(appId: string, host: string, opts: { calls?: boolean } = {}) {
  const res = useApi<ChatPortsView>(portsUrl(appId), { refresh: 60_000 });
  const domain = host.toLowerCase();
  const needs = React.useMemo(() => (res.data?.needs ?? []).filter((n) => (opts.calls ? n.domain === null : n.domain === domain || n.domain === null)), [res.data, domain, opts.calls]);
  return { ...res, needs };
}

/**
 * With a router Gluon manages, each port with what the router does with it and one action for the
 * missing ones. Otherwise one line listing the ports to forward by hand.
 */
export function ChatPorts({ appId, host, calls }: { appId: string; host: string; calls?: boolean }) {
  const { data, mutate, needs } = useChatPorts(appId, host, { calls });
  const [pending, start] = React.useTransition();
  if (!data || !needs.length) return null;
  if (!data.router.managed) return <PortLine needs={needs} to={data.server.ip} />;

  const missing = needs.filter((n) => n.status === "missing");
  const model = data.router.model ?? "router";
  const forward = () =>
    start(async () => {
      try {
        const r = await api.post<{ done: string[]; ports: ChatPortsView }>(portsUrl(appId), {});
        await mutate(r.ports, { revalidate: false });
        toast.success(r.done.length ? `Your ${model} is updated` : "Everything was already forwarded", r.done.length ? { description: `${r.done.join(". ")}.` } : undefined);
      } catch (e) {
        if (e instanceof ApiError && e.code === "reauth_cancelled") return;
        toast.error("The router wasn't changed", { description: e instanceof Error ? e.message : undefined, timeout: 10_000 });
        void mutate();
      }
    });

  const body = (
    <>
      {data.router.codeRejected ? (
        <div className={f.pad}>
          <Notice tone="attention" title="The router no longer accepts the access code" action={<LinkButton size="sm" href="/network/router">Enter it again</LinkButton>}>
            Forwarding stays as it is until you do.
          </Notice>
        </div>
      ) : data.router.error ? (
        <div className={f.pad}>
          <Notice tone="attention" title="Couldn't read your router just now">
            {data.router.error}
          </Notice>
        </div>
      ) : null}
      <ul className={f.list}>
        {needs.map((n) => (
          <PortRow key={n.need.key} n={n} server={data.server.name} />
        ))}
      </ul>
    </>
  );

  const action =
    missing.length > 0 && !data.router.codeRejected ? (
      <Button size="sm" loading={pending} onClick={forward}>
        {missing.length === 1 ? "Forward the port" : `Forward ${missing.length} ports`}
      </Button>
    ) : null;
  if (calls)
    return (
      <div className={s.portsBox}>
        {body}
        {action && <div className={f.foot}>{action}</div>}
      </div>
    );
  return (
    <Panel
      title="Port forwarding"
      flush
      meta={
        action ?? (
          <Link href="/network/router" className={f.routerLink}>
            {model}
          </Link>
        )
      }
    >
      {body}
    </Panel>
  );
}

function PortRow({ n, server }: { n: ChatPortT; server: string }) {
  return (
    <li className={`${f.row} ${s.portRow}`}>
      <span className={f.what}>
        <span className={f.name}>{n.need.label}</span>
        <span className={f.why}>{n.need.why}</span>
      </span>
      <span className={`${f.ports} mono`}>{portText(n.need)}</span>
      <span className={f.state}>
        <NeedState st={n} server={server} unknown="Checking the router" />
      </span>
    </li>
  );
}

/** "Forward TCP 5222, TCP 5269 and UDP 49160-49200 to 192.168.1.20 on your router." */
export function PortLine({ needs, to }: { needs: Pick<ChatPortT, "need">[]; to: string | null }) {
  const list = needs.map((n) => portText(n.need));
  return (
    <p className={s.portLine}>
      <span>
        Forward{" "}
        {list.map((p, i) => (
          <React.Fragment key={p}>
            {i > 0 && (i === list.length - 1 ? " and " : ", ")}
            <span className="mono">{p}</span>
          </React.Fragment>
        ))}{" "}
        to {to ? <span className="mono">{to}</span> : "this server"} on your router.
      </span>
      <CopyButton value={list.join(", ")} label="Copy the ports" />
    </p>
  );
}
