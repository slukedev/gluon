"use client";
import * as React from "react";
import { useRouter } from "next/navigation";
import { Plus, MoreHoriz, ClockRotateRight, Code, Refresh, Link as LinkIcon, ChatBubble, Headset } from "iconoir-react";
import type { CertUploads, ExposureReport, NetworkStatus, RouteT, RoutesConfigT, RoutesResponse, RoutesSaveResponse } from "@/lib/network-types";
import { api, ApiError, useApi } from "@/lib/client/api";
import type { CloudflareStatus } from "@/lib/cloudflare-types";
import { usePrefs } from "@/components/PrefsProvider";
import { Page, PageHeader, Notice, Panel, Skeleton } from "@/components/ui/Surface";
import { Button, IconButton } from "@/components/ui/Button";
import { Menu } from "@/components/ui/Menu";
import { useConfirm } from "@/components/ui/Dialog";
import { toast } from "@/components/ui/Toast";
import { prefersReducedMotion } from "@/lib/client/motion";
import { useRoutes, useNetStatus, useExposure, useDdns, useAppList, saveRoutes, bare, voicePorts } from "./shared";
import { buildEntries, entryFor, dnsHop, routerHop, caddyHop, appsHop, type Address, type AppEntry, type HopId } from "./model";
import { NetworkMap, type MapModel } from "./NetworkMap";
import { DnsDetails, RouterDetails, CaddyDetails } from "./HopDetails";
import { AppList } from "./AppList";
import { AppDetails } from "./AppDetails";
import { HomeReach } from "./HomeReach";
import { PortForwarding } from "./PortForwarding";
import { GameServers } from "./GameServers";
import { Domains } from "./Domains";
import { RouterEntry, useRouterGlance } from "./RouterEntry";
import type { RouterGlance } from "@/lib/router-types";
import { PublishFlow, type FlowTarget } from "./PublishFlow";
import { ChatServerFlow, type ChatTarget } from "./ChatServerFlow";
import { HostRedirectFlow, type HostRedirectTarget } from "./HostRedirectFlow";
import { VoiceServerFlow, type VoiceTarget } from "./VoiceServerFlow";
import { HistoryDialog } from "./HistoryDialog";
import { CaddyfileDialog } from "./CaddyfileDialog";
import { driftSentence } from "./DriftNotice";
import s from "./network.module.css";

export type Landing = { kind: "publish"; appId: string } | { kind: "route"; id: string } | { kind: "hop"; hop: HopId } | { kind: "list" };

export interface Commit {
  (routes: RouteT[], opts?: { fallback?: RoutesConfigT["fallback"]; quiet?: boolean; success?: string; certs?: CertUploads }): Promise<RoutesSaveResponse>;
}

const HOP_TITLE: Record<Exclude<HopId, "apps">, string> = {
  dns: "DNS",
  router: "Your router and internet address",
  caddy: "Web server (Caddy) and certificates",
};

export function NetworkView({ initial, landing, router: routerInitial }: { initial: RoutesResponse | null; landing: Landing | null; router?: RouterGlance | null }) {
  const router = useRouter();
  const { serverName } = usePrefs();
  const routes = useRoutes(initial);
  const status = useNetStatus();
  const exposure = useExposure();
  const ddns = useDdns();
  const apps = useAppList();
  const cf = useApi<CloudflareStatus>("/api/cloudflare", { refresh: 60_000 });
  const glance = useRouterGlance(routerInitial);
  const [confirm, confirmNode] = useConfirm();

  const [hop, setHop] = React.useState<HopId | null>(landing?.kind === "hop" ? landing.hop : null);
  const [detailsKey, setDetailsKey] = React.useState<string | null>(null);
  const [detailsOpen, setDetailsOpen] = React.useState(false);
  const [flow, setFlow] = React.useState<FlowTarget | null>(landing?.kind === "publish" ? { mode: "new", appId: landing.appId } : null);
  const [chat, setChat] = React.useState<ChatTarget | null>(null);
  const [hostRedirect, setHostRedirect] = React.useState<HostRedirectTarget | null>(null);
  const [voice, setVoice] = React.useState<VoiceTarget | null>(null);
  const [history, setHistory] = React.useState(false);
  const [caddyfile, setCaddyfile] = React.useState(false);
  const [checking, setChecking] = React.useState(false);
  const [refreshingExposure, setRefreshingExposure] = React.useState(false);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [highlight, setHighlight] = React.useState<string | null>(null);
  const listRef = React.useRef<HTMLElement>(null);
  const mapRef = React.useRef<HTMLDivElement>(null);
  const detailsId = React.useId();

  const data = routes.data;
  const entries = React.useMemo(() => (data ? buildEntries(data, status.data, exposure.data, apps.data) : null), [data, status.data, exposure.data, apps.data]);
  const entry = detailsKey && entries ? entries.find((e) => e.key === detailsKey) : undefined;

  const landed = React.useRef(false);
  React.useEffect(() => {
    if (landed.current || !landing) return;
    if (landing.kind === "route" && !entries) return;
    landed.current = true;
    if (landing.kind === "route" && entries) {
      const e = entryFor(entries, landing.id);
      if (e) {
        setDetailsKey(e.key);
        setDetailsOpen(true);
        setHighlight(e.key);
      }
    } else if (landing.kind === "list") {
      requestAnimationFrame(() => listRef.current?.scrollIntoView({ block: "start" }));
    } else if (landing.kind === "hop") {
      requestAnimationFrame(() => mapRef.current?.scrollIntoView({ block: "start" }));
    }
    router.replace("/network", { scroll: false });
  }, [landing, entries, router]);

  const commit: Commit = React.useCallback(
    async (next, opts = {}) => {
      const cur = routes.data;
      if (!cur) throw new Error("The addresses haven't loaded yet.");
      try {
        const res = await saveRoutes(cur.rev, next, opts.fallback, opts.certs);
        // Cloudflare writes the new names' records a moment after the save.
        setTimeout(() => void cf.mutate(), 4_000);
        await routes.mutate({ ...cur, ...res, driftInfo: null, caddyRunning: true }, { revalidate: true });
        void status.mutate();
        void exposure.mutate();
        const fresh = res.warnings.filter((w) => w.isNew);
        if (!opts.quiet) toast.success(opts.success ?? "Saved. The new addresses are live.");
        for (const w of fresh) toast.attention("Reachable without a login", { description: w.message, timeout: 12_000 });
        return res;
      } catch (e) {
        if (e instanceof ApiError && e.code === "stale") {
          toast.error("The addresses changed somewhere else", {
            description: "Reload to see the latest, then make your change again.",
            action: { label: "Reload", onClick: () => void routes.mutate() },
          });
        }
        throw e;
      }
    },
    [routes, status, exposure, cf],
  );

  async function recheck() {
    setChecking(true);
    try {
      const [fresh] = await Promise.all([api.get<NetworkStatus>("/api/network/status?refresh=1"), ddns.mutate()]);
      await status.mutate(fresh, { revalidate: false });
      toast.success("Checked every address");
    } catch (e) {
      toast.error("Couldn't run the checks", { description: e instanceof Error ? e.message : undefined });
    } finally {
      setChecking(false);
    }
  }

  async function refreshExposure(quiet = false) {
    setRefreshingExposure(true);
    try {
      const fresh = await api.get<ExposureReport>("/api/network/exposure?refresh=1");
      await exposure.mutate(fresh, { revalidate: false });
      if (!quiet) toast.success("Checked again");
    } catch (e) {
      if (!quiet) toast.error("Couldn't check", { description: e instanceof Error ? e.message : undefined });
    } finally {
      setRefreshingExposure(false);
    }
  }

  const failed = (what: string) => (e: unknown) => {
    if (!(e instanceof ApiError && e.code === "stale")) toast.error(what, { description: e instanceof Error ? e.message : undefined });
  };

  async function setEnabled(key: string, ids: Set<string>, on: boolean, label: string) {
    if (!data) return;
    const before = data.config.routes;
    setBusy(key);
    try {
      await commit(
        before.map((r) => (ids.has(r.id) ? { ...r, enabled: on } : r)),
        { quiet: true },
      );
      toast.success(on ? `${label} is on the internet again` : `${label} is off the internet`, {
        description: on ? undefined : "It keeps working at home. Its settings are kept.",
        action: { label: "Undo", onClick: () => void commit(before, { success: "Undone." }).catch(failed("Couldn't undo")) },
      });
    } catch (e) {
      failed(`Couldn't turn ${on ? "on" : "off"} ${label}`)(e);
    } finally {
      setBusy(null);
    }
  }

  const idsOf = (e: AppEntry) => new Set([e.main, ...e.also].filter((a) => a.route).map((a) => a.id));
  const toggleEntry = (e: AppEntry, on: boolean) => void setEnabled(e.key, idsOf(e), on, e.name);
  const toggleAddress = (a: Address, on: boolean) => {
    const owner = entries ? entryFor(entries, a.id) : undefined;
    void setEnabled(owner?.key ?? a.id, new Set([a.id]), on, bare(a.url));
  };

  function homeOnly(e: AppEntry) {
    const addrs = [e.main, ...e.also].filter((a) => a.enabled && a.route);
    confirm({
      title: `Make ${e.name} home-only?`,
      consequences: [
        `${addrs.map((a) => bare(a.url)).join(", ")} ${addrs.length === 1 ? "stops" : "stop"} answering visitors from the internet.`,
        `At home, ${e.name} keeps working at its usual address.`,
        "Its settings are kept, so you can turn it back on here.",
      ],
      confirmLabel: "Make it home-only",
      variant: "primary",
      onConfirm: async () => {
        if (!data) return;
        const ids = idsOf(e);
        setBusy(e.key);
        try {
          await commit(
            data.config.routes.map((r) => (ids.has(r.id) ? { ...r, enabled: false } : r)),
            { success: `${e.name} is home-only now.` },
          );
        } finally {
          setBusy(null);
        }
      },
    });
  }

  function removeIds(title: string, ids: Set<string>, consequences: string[], success: string, after?: () => void) {
    confirm({
      title,
      consequences: [...consequences, "The app keeps running and stays reachable at home.", "You can bring it back from History."],
      confirmLabel: "Remove",
      onConfirm: async () => {
        if (!data) return;
        await commit(
          data.config.routes.filter((r) => !ids.has(r.id)),
          { success },
        );
        after?.();
      },
    });
  }

  function removeAddress(a: Address) {
    if (!data || !a.route) return;
    const ids = new Set([a.id]);
    const extra: string[] = [];
    // Removing a subdomain also removes the short links that lead to it.
    if (a.route.type === "subdomain") {
      const host = a.route.host;
      for (const r of data.config.routes) if (r.type === "redirect" && r.target.replace(/^https?:\/\//, "").split(/[/:]/)[0]?.toLowerCase() === host) ids.add(r.id);
      if (ids.size > 1) extra.push(`Its short link${ids.size > 2 ? "s" : ""} ${[...ids].filter((x) => x !== a.id).map((x) => bare(data.urls[x] ?? "")).join(", ")} ${ids.size > 2 ? "go" : "goes"} too.`);
    }
    const owner = entries ? entryFor(entries, a.id) : undefined;
    const closes = owner && owner.main.id === a.id && owner.also.every((x) => ids.has(x.id));
    removeIds(`Remove ${bare(a.url)}?`, ids, [`${bare(a.url)} stops working for everyone on the internet right away.`, ...extra], `Removed ${bare(a.url)}.`, closes ? () => setDetailsOpen(false) : undefined);
  }

  function removeApp(e: AppEntry) {
    const ids = idsOf(e);
    removeIds(
      `Take ${e.name} off the internet?`,
      ids,
      [`${[e.main, ...e.also].filter((a) => a.route).map((a) => bare(a.url)).join(", ")} ${ids.size === 1 ? "stops" : "stop"} working for everyone on the internet right away.`],
      `${e.name} is off the internet.`,
      () => setDetailsOpen(false),
    );
  }

  async function markLogin(e: AppEntry, v: "yes" | "no") {
    if (!e.appId) return;
    setBusy(e.key);
    try {
      await api.patch(`/api/apps/${encodeURIComponent(e.appId)}/prefs`, { hasLogin: v });
      toast.success(v === "yes" ? `Noted: ${e.name} has its own login` : `Noted: ${e.name} has no login`);
      void apps.mutate();
      void routes.mutate();
      await refreshExposure(true);
    } catch (err) {
      toast.error("Couldn't save that", { description: err instanceof Error ? err.message : undefined });
    } finally {
      setBusy(null);
    }
  }

  const openEntry = (e: AppEntry) => {
    setDetailsKey(e.key);
    setDetailsOpen(true);
  };
  const editRoute = (id: string) => {
    const r = data?.config.routes.find((x) => x.id === id);
    setDetailsOpen(false);
    if (r?.type === "subdomain" && r.redirect_to) setHostRedirect({ mode: "edit", id });
    else if (r?.type === "subdomain" && r.xmpp) setChat({ mode: "edit", id });
    else if (r?.type === "subdomain" && r.voice) setVoice({ mode: "edit", id });
    else setFlow(r?.type === "redirect" ? { mode: "redirect", id } : { mode: "edit", id });
  };

  let summary: React.ReactNode = "Checking your apps on the internet…";
  if (routes.error && !data) summary = "Can't read your public addresses.";
  else if (entries) {
    // Sites from Sites aren't apps and have no login to ask about; they only come up here when they're broken.
    const sites = entries.filter((e) => e.on && e.site);
    const live = entries.filter((e) => e.on && !e.isRedirect && !e.site);
    const n = live.length;
    const brokenApps = live.filter((e) => e.health.state === "unhealthy");
    const broken = [...brokenApps, ...sites.filter((e) => e.health.state === "unhealthy")];
    const what = broken.every((e) => e.site) ? "sites" : broken.some((e) => e.site) ? "apps and sites" : "apps";
    const open = live.filter((e) => e.needsLogin);
    const attn = live.filter((e) => e.health.state === "attention");
    const unsure = live.filter((e) => e.login.tone === "unknown");
    const count = (k: number) => `${k} app${k === 1 ? "" : "s"}`;
    // Only a passing check makes an app "working"; one not checked yet, or still getting its certificate, isn't.
    const working = live.filter((e) => e.health.state === "running").length;
    const certPending = live.filter((e) => e.health.state === "starting");
    const unchecked = live.filter((e) => !e.health.state || e.health.state === "unknown");
    const names = (list: typeof live) => (list.length <= 2 ? list.map((e) => e.name).join(" and ") : `${list.length} apps`);
    const at = (
      <>
        Your apps can be reached from the internet at <b className="mono">{data?.config.base_domain}</b>.
      </>
    );
    if (!n && !broken.length) summary = sites.length ? `No apps are public, only ${sites.length === 1 ? "one site" : `${sites.length} sites`} from Sites.` : "Nothing is public. Your apps work only at home.";
    else if (broken.length)
      summary = (
        <>
          <b>{broken.length === 1 ? `${broken[0]!.name} can't be reached from the internet.` : `${broken.length} ${what} can't be reached from the internet.`}</b> {working > 0 ? (working === n - brokenApps.length ? `The other ${count(working)} ${working === 1 ? "is" : "are"} working.` : `${count(working)} ${working === 1 ? "is" : "are"} working.`) : ""}
        </>
      );
    else if (open.length)
      summary = (
        <>
          <b>{open.length === 1 ? `${open[0]!.name} is on the internet without a login.` : `${open.length} apps are on the internet without a login.`}</b> {count(n)} in total.
        </>
      );
    else if (attn.length)
      summary = (
        <>
          <b>{attn.length === 1 ? `${attn[0]!.name} needs a look.` : `${attn.length} apps need a look.`}</b> The rest are working.
        </>
      );
    else if (!status.data) summary = status.error ? <>{at} Couldn&apos;t check whether they&apos;re reachable.</> : <>{at} Checking each one…</>;
    else if (certPending.length || unchecked.length)
      summary = (
        <>
          {at} {working ? `${working} of ${n} work. ` : ""}
          {certPending.length ? `${names(certPending)} ${certPending.length === 1 ? "is" : "are"} still getting a certificate. ` : ""}
          {unchecked.length ? `${names(unchecked)} ${unchecked.length === 1 ? "hasn't" : "haven't"} been checked yet.` : ""}
        </>
      );
    else if (unsure.length) summary = <>{at} {n === 1 ? "It works" : `All ${n} work`}; not sure whether {unsure.map((e) => e.name).join(" and ")} {unsure.length === 1 ? "has" : "have"} a login.</>;
    else {
      const partial = live.filter((e) => e.login.tone === "partial");
      summary = partial.length ? (
        <>
          {at} {n === 1 ? "It works" : `All ${n} work`} and ask for a login, except {partial.map((e) => e.name).join(" and ")}, which {partial.length === 1 ? "shows" : "show"} a few paths.
        </>
      ) : (
        <>
          {at} {n === 1 ? "It works and asks" : `All ${n} work and ask`} for a login.
        </>
      );
    }
  }

  const dns = dnsHop(status.data);
  const mapModel: MapModel | null = data
    ? {
        baseDomain: data.config.base_domain,
        serverName,
        direct: dns.direct,
        proxy: dns.proxy,
        router: routerHop(status.data, ddns.data, cf.data),
        caddy: caddyHop(status.data, data.caddyRunning && (status.data?.caddyRunning ?? true)),
        apps: appsHop(entries),
        directCount: entries?.filter((e) => e.on && e.main.lane === "direct").length ?? 0,
        proxyCount: entries?.reduce((n, e) => n + [e.main, ...e.also].filter((a) => a.enabled && a.lane === "cloudflare").length, 0) ?? 0,
      }
    : null;

  const showDrift = !!data?.drift && (data.driftInfo?.settingLines ?? 1) > 0;

  return (
    <Page>
      <PageHeader
        title="Network"
        summary={summary}
        actions={
          <>
            <Button variant="primary" icon={<Plus />} disabled={!data} onClick={() => setFlow({ mode: "new" })}>
              Put an app on the internet
            </Button>
            <Menu
              trigger={
                <IconButton label="More" variant="secondary">
                  <MoreHoriz />
                </IconButton>
              }
              items={[
                { label: "Check everything now", icon: <Refresh />, onSelect: () => void recheck(), disabled: checking },
                { label: "Add a short link", description: `A path on ${data?.config.base_domain ?? "the main domain"} that redirects`, icon: <LinkIcon />, onSelect: () => setFlow({ mode: "redirect" }), disabled: !data },
                { label: "Add a chat server", description: "An XMPP server people sign in to from chat apps", icon: <ChatBubble />, onSelect: () => setChat({ mode: "new" }), disabled: !data },
                { label: "Add a voice server", description: "A Mumble server people join from voice apps", icon: <Headset />, onSelect: () => setVoice({ mode: "new" }), disabled: !data },
                { label: "Redirect a domain", description: "Send a whole domain to another address", icon: <LinkIcon />, onSelect: () => setHostRedirect({ mode: "new" }), disabled: !data },
                "separator",
                { label: "History", description: "Earlier versions, restore one", icon: <ClockRotateRight />, onSelect: () => setHistory(true), disabled: !data },
                { label: "Caddyfile", description: "The web server's settings file", icon: <Code />, onSelect: () => setCaddyfile(true), disabled: !data },
              ]}
            />
          </>
        }
      />

      {routes.error && !data ? (
        <Notice tone="fault" action={<Button size="sm" onClick={() => void routes.mutate()}>Try again</Button>}>
          {routes.error.message}
        </Notice>
      ) : !data || !mapModel ? (
        <div className={s.stack}>
          <Skeleton height={240} radius={12} />
          <Skeleton height={320} radius={12} />
        </div>
      ) : (
        <div className={s.stack}>
          {!data.caddyRunning && (
            <Notice tone="fault" title="The web server isn't answering">
              Nothing can be published or changed until Caddy answers. Check that the proxy app is running in Apps.
            </Notice>
          )}
          {showDrift && (
            <Notice tone="attention" action={<Button size="sm" onClick={() => setCaddyfile(true)}>Review</Button>}>
              {driftSentence(data.driftInfo ?? null)}
            </Notice>
          )}

          <div ref={mapRef} className={s.mapAnchor}>
            <Panel title="How visitors reach your apps" flush>
              <NetworkMap
                model={mapModel}
                open={hop}
                onOpen={setHop}
                onApps={() => {
                  listRef.current?.scrollIntoView({ block: "start", behavior: prefersReducedMotion() ? "auto" : "smooth" });
                  listRef.current?.focus({ preventScroll: true });
                }}
                detailsId={detailsId}
                detailsTitle={hop && hop !== "apps" ? HOP_TITLE[hop] : undefined}
                checking={checking}
              >
                {hop === "dns" && <DnsDetails status={status.data} statusError={status.error?.message ?? null} onRecheck={() => void recheck()} checking={checking} />}
                {hop === "router" && <RouterDetails status={status.data} ddns={ddns.data} ddnsError={ddns.error?.message ?? null} cf={cf.data} routerPage={!!glance.data} />}
                {hop === "caddy" && <CaddyDetails data={data} status={status.data} onRecheck={() => void recheck()} checking={checking} onCaddyfile={() => setCaddyfile(true)} onHistory={() => setHistory(true)} />}
              </NetworkMap>
            </Panel>
          </div>

          <RouterEntry glance={glance.data} />

          <Domains cf={cf.data} config={data.config} />

          {status.error && (
            <Notice tone="fault" title="Couldn't check the addresses" action={<Button size="sm" loading={checking} onClick={() => void recheck()}>Try again</Button>}>
              {status.error.message} {status.data ? "The checks shown are from before it failed." : "The list is right; only the live checks are missing."}
            </Notice>
          )}

          <AppList
            ref={listRef}
            entries={entries}
            baseDomain={data.config.base_domain}
            busy={busy}
            highlight={highlight}
            onOpen={openEntry}
            onToggle={toggleEntry}
            onHomeOnly={homeOnly}
            onMarkLogin={(e) => void markLogin(e, "yes")}
            onPublish={() => setFlow({ mode: "new" })}
            statusLoading={!status.data && !status.error}
          />

          <PortForwarding />

          <GameServers />

          <HomeReach report={exposure.data} error={exposure.error?.message ?? null} refreshing={refreshingExposure} onRefresh={() => void refreshExposure()} />
        </div>
      )}

      {data && entry && (
        <AppDetails
          entry={entry}
          baseDomain={data.config.base_domain}
          open={detailsOpen}
          onOpenChange={(o) => {
            setDetailsOpen(o);
            if (!o) setHighlight(null);
          }}
          busy={busy === entry.key}
          statusLoading={!status.data && !status.error}
          checkedAt={status.data?.checkedAt ?? null}
          onEdit={editRoute}
          onEditFallback={() => {
            setDetailsOpen(false);
            setFlow({ mode: "fallback" });
          }}
          onRecheck={() => void recheck()}
          onSetUpChat={(id) => {
            setDetailsOpen(false);
            setChat({ mode: "convert", id });
          }}
          voicePorts={voicePorts(apps.data)}
          publicIp={status.data?.publicIp ?? null}
          onSetUpVoice={(id) => {
            setDetailsOpen(false);
            setVoice({ mode: "convert", id });
          }}
          onToggleAddress={toggleAddress}
          onRemoveAddress={removeAddress}
          onRemoveApp={removeApp}
          onMarkLogin={(e, v) => void markLogin(e, v)}
          onHomeOnly={homeOnly}
        />
      )}
      {data && flow && (
        <PublishFlow
          key={JSON.stringify(flow)}
          target={flow}
          data={data}
          apps={apps.data}
          exposure={exposure.data}
          publicIp={status.data?.publicIp.v4 ?? null}
          status={status.data}
          commit={commit}
          onClose={() => setFlow(null)}
          onReload={() => void routes.mutate()}
          onEditInstead={(id) => setFlow({ mode: "edit", id })}
          onLoginChanged={() => {
            void apps.mutate();
            void refreshExposure(true);
          }}
        />
      )}
      {data && hostRedirect && <HostRedirectFlow key={JSON.stringify(hostRedirect)} target={hostRedirect} data={data} status={status.data} commit={commit} onClose={() => setHostRedirect(null)} onReload={() => void routes.mutate()} />}
      {data && voice && <VoiceServerFlow key={JSON.stringify(voice)} target={voice} data={data} status={status.data} commit={commit} onClose={() => setVoice(null)} onReload={() => void routes.mutate()} />}
      {data && chat && <ChatServerFlow key={JSON.stringify(chat)} target={chat} data={data} status={status.data} commit={commit} onClose={() => setChat(null)} onReload={() => void routes.mutate()} />}
      {data && (
        <HistoryDialog
          open={history}
          onOpenChange={setHistory}
          data={data}
          onRestored={() => {
            void routes.mutate();
            void status.mutate();
          }}
        />
      )}
      {data && <CaddyfileDialog open={caddyfile} onOpenChange={setCaddyfile} onRewrite={() => commit(data.config.routes, { success: "The web server's settings file is Gluon's version again." })} />}
      {confirmNode}
    </Page>
  );
}

