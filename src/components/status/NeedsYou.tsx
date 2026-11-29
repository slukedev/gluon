"use client";
import * as React from "react";
import { FindingRecords } from "@/components/chat/SrvRecords";
import Link from "next/link";
import { MoreHoriz } from "iconoir-react";
import type { Finding, Remedy } from "@/server/findings";
import { Button, IconButton, LinkButton } from "@/components/ui/Button";
import { Menu } from "@/components/ui/Menu";
import { useConfirm } from "@/components/ui/Dialog";
import { toast } from "@/components/ui/Toast";
import { api, ApiError } from "@/lib/client/api";
import { Empty } from "@/components/ui/Surface";
import { Time } from "@/components/ui/Time";
import s from "./needsYou.module.css";

export function RemedyButton({ remedy, findingId, variant = "secondary", onDone }: { remedy: Remedy; findingId: string | null; variant?: "secondary" | "attention" | "primary"; onDone?: () => void }) {
  const [busy, setBusy] = React.useState(false);
  const [confirm, confirmNode] = useConfirm();
  if (remedy.href) {
    return (
      <LinkButton href={remedy.href} variant={variant === "attention" ? "secondary" : variant} size="sm">
        {remedy.label}
      </LinkButton>
    );
  }
  const run = async () => {
    const r = await api.post<{ message: string }>("/api/remedies", { action: remedy.action, params: remedy.params ?? {}, findingId });
    toast.success(r.message);
    onDone?.();
  };
  const go = async () => {
    if (remedy.confirm) {
      confirm({
        title: remedy.confirm.title,
        consequences: remedy.confirm.consequences,
        typeToConfirm: remedy.confirm.typeToConfirm,
        confirmLabel: remedy.label,
        variant: "dangerSolid",
        onConfirm: run,
      });
      return;
    }
    setBusy(true);
    try {
      await run();
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "reauth_cancelled")) toast.error(e instanceof Error ? e.message : "That didn't work.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button variant={variant === "attention" ? "secondary" : variant} size="sm" loading={busy} onClick={() => void go()}>
        {remedy.label}
      </Button>
      {confirmNode}
    </>
  );
}

export function hoursUntilMorning(): number {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(8, 0, 0, 0);
  return Math.max(1, Math.round((d.getTime() - Date.now()) / 3_600_000));
}

/** How long a fixed item waits, settled, for the next check to confirm it before it asks again. */
const CONFIRM_MS = 60_000;

const SETTLE_MS = 250;
const LEAVE_MS = 220;

interface Leaving {
  f: Finding;
  index: number;
  resolved: boolean;
}

/** Items that disappear from `findings` stay on screen briefly so their exit can animate. */
function useLeaving(findings: Finding[], hiddenByMe: React.RefObject<Set<string>>) {
  const [leaving, setLeaving] = React.useState<Leaving[]>([]);
  // Worked out during render, not in an effect: the leaving row must stay in the DOM through the
  // commit that drops it from `findings`, or it remounts already faded and nothing animates.
  const [prev, setPrev] = React.useState(findings);
  if (prev !== findings) {
    setPrev(findings);
    const now = new Set(findings.map((f) => f.id));
    const gone = prev.map((f, index) => ({ f, index })).filter((x) => !now.has(x.f.id));
    if (gone.length) {
      const added = gone.map(({ f, index }) => ({ f, index, resolved: !hiddenByMe.current.has(f.id) }));
      setLeaving((l) => [...l.filter((x) => !now.has(x.f.id) && !added.some((y) => y.f.id === x.f.id)), ...added]);
    }
  }
  // Removal timers live outside the render: a re-render with a new (equal) list must not cancel
  // a pending removal, or the faded row stays in the list as a blank gap.
  const timers = React.useRef(new Map<Leaving, ReturnType<typeof setTimeout>>());
  React.useEffect(() => {
    const all = timers.current;
    return () => {
      for (const t of all.values()) clearTimeout(t);
      all.clear();
    };
  }, []);
  React.useEffect(() => {
    for (const l of leaving) {
      if (timers.current.has(l)) continue;
      hiddenByMe.current.delete(l.f.id);
      const t = setTimeout(
        () => {
          timers.current.delete(l);
          setLeaving((cur) => cur.filter((x) => x !== l));
        },
        l.resolved ? SETTLE_MS + LEAVE_MS + 40 : LEAVE_MS + 40,
      );
      timers.current.set(l, t);
    }
  }, [leaving, hiddenByMe]);
  // Leaving items keep their old place in the list.
  const rows: { f: Finding; leaving?: Leaving }[] = findings.map((f) => ({ f }));
  for (const l of [...leaving].sort((a, b) => a.index - b.index)) {
    if (findings.some((f) => f.id === l.f.id)) continue;
    rows.splice(Math.min(l.index, rows.length), 0, { f: l.f, leaving: l });
  }
  return rows;
}

function useFlip(list: React.RefObject<HTMLUListElement | null>, key: string) {
  const tops = React.useRef(new Map<string, number>());
  React.useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const items = [...el.querySelectorAll<HTMLElement>(":scope > li[data-id]")];
    const next = new Map<string, number>();
    // Read every position first, then write: one forced layout for the whole list, not one per row.
    const moved: [HTMLElement, number][] = [];
    for (const li of items) {
      const top = li.offsetTop;
      next.set(li.dataset.id!, top);
      const old = tops.current.get(li.dataset.id!);
      if (old === undefined || old === top || li.hasAttribute("data-leaving")) continue;
      moved.push([li, old - top]);
    }
    for (const [li, dy] of moved) {
      li.style.transition = "none";
      li.style.transform = `translateY(${dy}px)`;
    }
    if (moved.length) void el.offsetHeight;
    for (const [li] of moved) {
      li.style.transition = "";
      li.style.transform = "";
    }
    tops.current = next;
  }, [list, key]);
}

/** `foot` replaces the link under the list (Home's Needs you widget passes null). */
export function NeedsYou({
  findings,
  onChange,
  checkedAt,
  foot = <Link href="/">Everything that needs you, on Home</Link>,
  empty,
}: {
  findings: Finding[];
  onChange: () => void;
  checkedAt: number;
  foot?: React.ReactNode;
  empty?: React.ReactNode;
}) {
  const hiddenByMe = React.useRef(new Set<string>());
  // Items that turn up after the first render slide in; the ones already there on load don't.
  const [initial] = React.useState(() => new Set(findings.map((f) => f.id)));
  const listRef = React.useRef<HTMLUListElement>(null);
  const rows = useLeaving(findings, hiddenByMe);
  useFlip(listRef, rows.map((r) => r.f.id + (r.leaving ? "~" : "")).join(","));

  const [settled, setSettled] = React.useState<ReadonlySet<string>>(() => new Set());
  const timers = React.useRef(new Map<string, ReturnType<typeof setTimeout>>());
  React.useEffect(() => {
    const t = timers.current;
    return () => t.forEach(clearTimeout);
  }, []);
  const settle = (id: string) => {
    setSettled((cur) => new Set(cur).add(id));
    onChange();
    clearTimeout(timers.current.get(id));
    timers.current.set(
      id,
      setTimeout(() => {
        timers.current.delete(id);
        setSettled((cur) => {
          const n = new Set(cur);
          n.delete(id);
          return n;
        });
        onChange();
      }, CONFIRM_MS),
    );
  };

  async function op(f: Finding, body: Record<string, unknown>, message: string, description?: string) {
    hiddenByMe.current.add(f.id);
    try {
      await api.post(`/api/findings/${encodeURIComponent(f.id)}`, body);
      toast.info(message, {
        description,
        action:
          body.op !== "restore"
            ? {
                label: "Undo",
                onClick: () =>
                  void api
                    .post(`/api/findings/${encodeURIComponent(f.id)}`, { op: "restore" })
                    .then(onChange, (e: unknown) => toast.error(e instanceof Error ? `Couldn't undo. ${e.message}` : "Couldn't undo. Try again.")),
              }
            : undefined,
      });
      onChange();
    } catch (e) {
      hiddenByMe.current.delete(f.id);
      toast.error(e instanceof Error ? e.message : "That didn't work.");
    }
  }

  if (!rows.length) {
    if (empty !== undefined) return empty;
    return (
      <Empty title="Nothing needs you">
        Checked at <Time ts={checkedAt} kind="time" />
      </Empty>
    );
  }

  return (
    <ul className={s.needs} role="list" ref={listRef}>
      {rows.map(({ f, leaving }) => {
        const done = settled.has(f.id);
        const back = "It comes back then if it's still true.";
        return (
          <li
            key={f.id}
            className={s.need}
            id={f.id}
            data-id={f.id}
            data-severity={f.severity}
            data-settled={done && !leaving ? "" : undefined}
            data-resolved={leaving?.resolved ? "" : undefined}
            data-leaving={leaving ? "" : undefined}
            data-arrived={!initial.has(f.id) && !leaving ? "" : undefined}
            data-motion-gentle=""
            aria-hidden={leaving ? true : undefined}
          >
            <span
              className={s.needMark}
              role="img"
              aria-label={leaving?.resolved ? "Fixed" : done ? "Fixed, waiting to confirm" : f.severity === "fault" ? "Broken" : "Needs you"}
            />
            <div className={s.needText}>
              <p className={s.needTitle}>{f.title}</p>
              {f.cause && <p className={s.needCause}>{f.cause}</p>}
              <FindingRecords finding={f} />
              <p className={s.needMeta}>
                {done ? (
                  <span className={s.needSettled}>Done. Confirming on the next check.</span>
                ) : (
                  <>
                    {f.subject && !/^(?=.*[A-Z])[A-Za-z0-9_-]{12}$/.test(f.subject) && (
                      <span className="mono truncate" title={f.subject}>
                        {f.subject}
                      </span>
                    )}
                    <span>
                      First noticed <Time ts={f.firstSeen} />
                    </span>
                  </>
                )}
              </p>
            </div>
            {!done && (
              <div className={s.needActions}>
                {f.remedy && <RemedyButton remedy={f.remedy} findingId={f.id} onDone={() => settle(f.id)} />}
                <Menu
                  trigger={
                    <IconButton label={`Snooze or hide “${f.title}”`} size="sm">
                      <MoreHoriz />
                    </IconButton>
                  }
                  items={[
                    { kind: "label", label: "Snooze" },
                    { label: "For an hour", description: "Hidden, and its alerts held", onSelect: () => void op(f, { op: "snooze", hours: 1 }, "Snoozed for an hour", back) },
                    { label: "Until tomorrow morning", onSelect: () => void op(f, { op: "snooze", hours: hoursUntilMorning() }, "Snoozed until tomorrow morning", back) },
                    { label: "For a week", onSelect: () => void op(f, { op: "snooze", hours: 24 * 7 }, "Snoozed for a week", back) },
                    "separator",
                    {
                      label: "This isn't a problem",
                      description: "Hidden until it clears. If it happens again, it's back.",
                      onSelect: () => void op(f, { op: "dismiss" }, "Marked as not a problem", "If it clears and happens again, it's back on the list."),
                    },
                  ]}
                />
              </div>
            )}
          </li>
        );
      })}
      {foot && (
        <li className={s.needsFoot} data-id="__foot">
          {foot}
        </li>
      )}
    </ul>
  );
}
