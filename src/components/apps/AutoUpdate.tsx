"use client";
import * as React from "react";
import { api, useApi, ApiError } from "@/lib/client/api";
import type { AppAutoMode, AppAutoStatus } from "@/lib/updates-types";
import { Panel, Skeleton } from "@/components/ui/Surface";
import { SettingRow, Segmented } from "@/components/ui/Field";
import { Time } from "@/components/ui/Time";
import { toast } from "@/components/ui/Toast";
import s from "./settings.module.css";

const OPTIONS: { value: AppAutoMode; label: string }[] = [
  { value: "follow", label: "Default" },
  { value: "always", label: "Always" },
  { value: "never", label: "Never" },
];

/** Saves on the click, apart from the form above, so it says so with its own toast. */
export function AutoUpdate({ appId, name }: { appId: string; name: string }) {
  const url = `/api/apps/${encodeURIComponent(appId)}/auto-update`;
  const { data, error, mutate } = useApi<AppAutoStatus>(url, { refresh: 60_000 });
  const [optimistic, setOptimistic] = React.useOptimistic<AppAutoMode | null, AppAutoMode>(null, (_, next) => next);
  const [, start] = React.useTransition();

  if (error && !data) return null;
  if (!data) return <Skeleton height={112} radius={12} />;

  const mode = optimistic ?? data.mode;
  const on = mode === "always" || (mode === "follow" && data.serverOn);

  function choose(next: AppAutoMode) {
    if (next === mode) return;
    start(async () => {
      setOptimistic(next);
      try {
        const fresh = await api.put<AppAutoStatus>(url, { mode: next });
        await mutate(fresh, { revalidate: false });
        const updates = next === "always" || (next === "follow" && fresh.serverOn);
        toast.success(updates ? `${name} updates automatically` : `${name} doesn't update automatically`, {
          description: next === "follow" ? `Following Settings → Updates.` : undefined,
        });
      } catch (e) {
        if (!(e instanceof ApiError && e.code.startsWith("reauth"))) toast.error("Couldn't save", { description: e instanceof Error ? e.message : undefined });
      }
    });
  }

  if (data.unavailable) {
    return (
      <Panel title="Updates">
        <p className={s.hint}>{data.unavailable}</p>
      </Panel>
    );
  }

  const last = data.last;
  return (
    <Panel title="Updates">
      <SettingRow
        label="Update automatically"
        description={mode === "follow" ? `Follows Settings → Updates, which is ${data.serverOn ? "on" : "off"}.` : on ? "In the update hour, when its image has a newer version." : undefined}
      >
        <Segmented value={mode} onChange={choose} options={OPTIONS} aria-label={`Update ${name} automatically`} />
      </SettingRow>
      {(last || data.waiting || on) && (
        <div className={s.auto}>
          {data.waiting ? (
            <p className={s.hint}>{data.waiting}</p>
          ) : last?.outcome === "ok" ? (
            <p className={s.hint}>
              Last updated on its own <Time ts={last.at} />.
            </p>
          ) : last && last.outcome !== "running" ? (
            <p className={s.hint}>
              Didn&apos;t update <Time ts={last.at} />: {last.message}
            </p>
          ) : null}
          {on && <p className={s.hint}>Going back restores its image, not data a newer version changed.</p>}
        </div>
      )}
    </Panel>
  );
}
