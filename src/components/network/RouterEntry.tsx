"use client";
import Link from "next/link";
import { NavArrowRight } from "iconoir-react";
import type { RouterGlance } from "@/lib/router-types";
import type { LineState } from "@/lib/types";
import { useApi } from "@/lib/client/api";
import { Panel } from "@/components/ui/Surface";
import { StateLine } from "@/components/ui/StateLine";
import d from "./domains.module.css";

export const GLANCE_URL = "/api/network/router/glance";

/** The glance is null unless Gluon found a router it can read, so nothing about routers shows otherwise. */
export function useRouterGlance(initial: RouterGlance | null | undefined) {
  return useApi<RouterGlance | null>(GLANCE_URL, { refresh: 60_000, fallbackData: initial });
}

function line(g: RouterGlance): { state: LineState; text: string } {
  if (g.broadband === false) return { state: "unhealthy", text: "Your internet is down" };
  if (g.access?.codeRejected) return { state: "attention", text: "Stopped accepting the access code" };
  const online = g.online !== null ? `${g.online} ${g.online === 1 ? "device" : "devices"} online` : null;
  const up = g.broadband ? "Internet is up" : "Reading the router";
  if (!g.access?.connected) return { state: g.broadband ? "running" : "unknown", text: [up, "not connected to Gluon"].join(", ") };
  return { state: g.broadband ? "running" : "unknown", text: [up, online].filter(Boolean).join(", ") };
}

export function RouterEntry({ glance }: { glance: RouterGlance | null | undefined }) {
  if (!glance) return null;
  const l = line(glance);
  return (
    <Panel title="Router" flush>
      <Link className={d.row} href="/network/router">
        <span className={d.name}>{glance.model ?? "Your router"}</span>
        <span className={d.state}>
          <StateLine state={l.state} size={11} label={l.text} />
        </span>
        <span className={d.go}>
          Router page <NavArrowRight aria-hidden />
        </span>
      </Link>
    </Panel>
  );
}
