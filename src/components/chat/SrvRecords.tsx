"use client";
import * as React from "react";
import { CopyButton } from "@/components/ui/CopyButton";
import { srvRecordsOf, srvZoneLine, type SrvWant } from "@/lib/chat-srv";
import s from "./srv.module.css";

/** The SRV records to add, one row each, as DNS providers ask for them; each row copies as a zone file line. */
export function SrvRecords({ records, label = "DNS records" }: { records: Pick<SrvWant, "name" | "priority" | "weight" | "port" | "target">[]; label?: string }) {
  if (!records.length) return null;
  return (
    <div className={s.wrap}>
      <div role="table" aria-label={label} className={s.table}>
        <div role="row" className={`${s.row} ${s.head}`}>
          <span role="columnheader">Name</span>
          <span role="columnheader">Type</span>
          <span role="columnheader">Priority</span>
          <span role="columnheader">Weight</span>
          <span role="columnheader">Port</span>
          <span role="columnheader">Target</span>
          <span role="columnheader" className="sr-only">
            Copy
          </span>
        </div>
        {records.map((r) => (
          <div role="row" key={r.name} className={s.row}>
            <span role="cell" className={`${s.name} mono`}>
              <DnsName name={r.name} />
            </span>
            <span role="cell" className={s.type} data-label="Type">
              SRV
            </span>
            <span role="cell" className="mono" data-label="Priority">
              {r.priority}
            </span>
            <span role="cell" className="mono" data-label="Weight">
              {r.weight}
            </span>
            <span role="cell" className={`${s.port} mono`} data-label="Port">
              {r.port}
            </span>
            <span role="cell" className={`${s.target} mono`} data-label="Target">
              {r.target}
            </span>
            <span role="cell" className={s.copy}>
              <CopyButton value={srvZoneLine(r)} label={`Copy the record for ${r.name}`} />
            </span>
          </div>
        ))}
      </div>
      {records.length > 1 && (
        <CopyButton value={records.map(srvZoneLine).join("\n")}>
          Copy all
        </CopyButton>
      )}
    </div>
  );
}

/** Long names wrap between labels, never inside "_xmpp-client". */
function DnsName({ name }: { name: string }) {
  const labels = name.split(".");
  return labels.map((l, i) => (
    <React.Fragment key={i}>
      <span className={s.label}>{i < labels.length - 1 ? `${l}.` : l}</span>
      {i < labels.length - 1 && <wbr />}
    </React.Fragment>
  ));
}

/** A chat DNS finding carries the records it asks for, so they can be copied straight from the list. */
export function FindingRecords({ finding }: { finding: { kind: string; detail: Record<string, unknown> | null } }) {
  if (finding.kind !== "chat.srv") return null;
  const records = srvRecordsOf(finding.detail);
  const domain = typeof finding.detail?.domain === "string" ? finding.detail.domain : null;
  return <SrvRecords records={records} label={domain ? `DNS records for ${domain}` : undefined} />;
}
