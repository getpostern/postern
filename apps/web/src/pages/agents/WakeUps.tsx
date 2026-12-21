// Wake-ups — what agents asked to be told, and the person's hand on it (design note §17; plan, "The person
// can see and stop it"). One section, drawn twice: on Agents & keys for the whole gate (`/agents#wake-ups`),
// and on an agent's page for that agent only.
//
// There is no Paper plate for this section. It is composed from what the Console already draws: the
// register's <LedgerTable>, its agent and grant cells and its key actions, Settings' status dot and word,
// the agent page's hint and link, and the one destructive confirm (<ConfirmBar> in <ConfirmOverlay>).
//
// What is honest here, and why:
//   - Every value comes from `GET /api/wake-ups`. A time the gateway did not send is "none yet"; an argument
//     this Console does not know is printed as it is stored, never dropped (`detailLines`).
//   - The delivery is an ORIGIN. The full callback address can carry the receiver's token, so the gateway
//     never sends it, and nothing here could show it.
//   - Open streams are not listed (design note §17): the section says so in the "not served" register
//     beside the list, so that an empty list never reads as "no agent holds a stream".

import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation } from "@tanstack/react-query";
import { api } from "../../api/client";
import { useInvalidateWakeUps, useWakeUps } from "../../api/hooks";
import { useTick } from "../../api/format";
import type { WakeUpRequest } from "../../api/types";
import { SectionRule } from "../../shell";
import { ConfirmBar, LedgerTable, useToast, type LedgerColumn } from "../../kit";
import { GrantChip } from "./SectorToggle";
import { ConfirmOverlay } from "./ConfirmOverlay";
import { errMsg } from "./helpers";
import {
  NO_WAKE_UPS,
  REMOVE_BLAST,
  STATE_WORD,
  STREAMS_NOT_SERVED,
  WAKE_UPS_ACTIONS_NOTE,
  WAKE_UPS_HELP,
  deliveryWords,
  detailLines,
  endsWords,
  lastDeliveryWords,
  lastMatchWords,
  noWakeUpsFor,
  removedToast,
  sectorsOf,
  stateDetail,
  stateOf,
} from "./wakeUpModel";
import styles from "./WakeUps.module.css";

/** What a request asks for: the sectors (the register's chips), then the kinds, the interval and the rest. */
function AsksFor({ r }: { r: WakeUpRequest }): JSX.Element {
  const s = sectorsOf(r.arguments);
  return (
    <span className={styles.stack}>
      {s.all ? (
        <span className={styles.every}>every sector it is granted</span>
      ) : (
        <span className={styles.chips}>
          {s.sectors.map((sec) => (
            <GrantChip key={sec} sector={sec} />
          ))}
          {s.other.map((o) => (
            <span key={o} className={styles.sub}>
              {o}
            </span>
          ))}
        </span>
      )}
      {detailLines(r.arguments).map((line, i) => (
        <span key={i} className={styles.sub}>
          {line}
        </span>
      ))}
    </span>
  );
}

function Delivery({ r }: { r: WakeUpRequest }): JSX.Element {
  return (
    <span className={styles.stack}>
      <span className={styles.origin}>{r.delivery.origin}</span>
      <span className={styles.sub}>{deliveryWords(r)}</span>
    </span>
  );
}

function Activity({ r }: { r: WakeUpRequest }): JSX.Element {
  return (
    <span className={styles.stack}>
      <span className={styles.sub}>{lastMatchWords(r)}</span>
      <span className={styles.sub}>{lastDeliveryWords(r)}</span>
    </span>
  );
}

function State({ r }: { r: WakeUpRequest }): JSX.Element {
  const state = stateOf(r);
  const ends = endsWords(r);
  return (
    <span className={styles.stack}>
      <span className={styles.state}>
        <span className={styles.dot} data-state={state} aria-hidden="true" />
        <span className={styles.stateWord}>{STATE_WORD[state]}</span>
      </span>
      <span className={styles.sub}>{stateDetail(r)}</span>
      <span className={styles.sub} data-soon={ends.soon || undefined}>
        {ends.text}
      </span>
    </span>
  );
}

export function WakeUpsSection({ agentId }: { agentId?: string }): JSX.Element {
  useTick(30); // the relative labels advance without a refetch (#62)
  const q = useWakeUps(agentId);
  const invalidate = useInvalidateWakeUps();
  const toast = useToast();
  const [removing, setRemoving] = useState<WakeUpRequest | null>(null);

  const pauseMut = useMutation({
    mutationFn: (r: WakeUpRequest) => api.pauseWakeUp(r.id),
    onSuccess: (_res, r) => {
      invalidate();
      toast.show({ message: `Paused. ${r.agentId} gets no wake-up from this request until you resume it.` });
    },
    onError: (e) => toast.show({ message: `Not paused — ${errMsg(e)}`, tone: "error" }),
  });
  const resumeMut = useMutation({
    mutationFn: (r: WakeUpRequest) => api.resumeWakeUp(r.id),
    onSuccess: (_res, r) => {
      invalidate();
      toast.show({ message: `Resumed. ${r.agentId} is told about what matched while it was paused.` });
    },
    onError: (e) => toast.show({ message: `Not resumed — ${errMsg(e)}`, tone: "error" }),
  });
  const removeMut = useMutation({
    mutationFn: (r: WakeUpRequest) => api.removeWakeUp(r.id),
    onSuccess: (res, r) => {
      invalidate();
      setRemoving(null);
      toast.show({ message: removedToast(r.agentId, res.told) });
    },
    onError: (e) => toast.show({ message: `Not removed — ${errMsg(e)}`, tone: "error" }),
  });
  const busy = pauseMut.isPending || resumeMut.isPending || removeMut.isPending;

  const columns: LedgerColumn<WakeUpRequest>[] = [
    ...(agentId === undefined
      ? [
          {
            field: "agent",
            header: "Agent",
            width: "180px",
            render: (r: WakeUpRequest) => (
              <Link className={styles.agentName} to={`/agents/${encodeURIComponent(r.agentId)}`}>
                {r.agentId}
              </Link>
            ),
          },
        ]
      : []),
    { field: "asks", header: "Asks to be told about", render: (r) => <AsksFor r={r} /> },
    { field: "delivery", header: "Delivered by", width: "220px", render: (r) => <Delivery r={r} /> },
    { field: "activity", header: "Last", width: "160px", render: (r) => <Activity r={r} /> },
    { field: "state", header: "State", width: "220px", render: (r) => <State r={r} /> },
    {
      field: "actions",
      header: "",
      width: "120px",
      align: "right",
      render: (r) => (
        <span className={styles.actions}>
          {r.pausedAt !== null ? (
            <button type="button" className={styles.actionBtn} disabled={busy} onClick={() => resumeMut.mutate(r)}>
              Resume
            </button>
          ) : (
            <button type="button" className={styles.actionBtn} disabled={busy} onClick={() => pauseMut.mutate(r)}>
              Pause
            </button>
          )}
          <span className={styles.actionSep} aria-hidden="true">
            ·
          </span>
          <button type="button" className={styles.actionBtn} disabled={busy} onClick={() => setRemoving(r)}>
            Remove
          </button>
        </span>
      ),
    },
  ];

  const rows = q.data?.requests ?? [];

  return (
    <section className={styles.section} aria-label="Wake-ups" id={agentId === undefined ? "wake-ups" : undefined} tabIndex={-1}>
      <SectionRule label="Wake-ups" gloss="only counts and a position · never your data" />
      <div className={styles.help}>
        {WAKE_UPS_HELP.map((line) => (
          <p key={line} className={styles.helpLine}>
            {line}
          </p>
        ))}
      </div>

      {q.isError && q.data === undefined ? (
        <div className={styles.loadError}>
          <p>Couldn't load the wake-ups — {errMsg(q.error)}</p>
          <button type="button" className={styles.retryBtn} onClick={() => void q.refetch()}>
            Retry
          </button>
        </div>
      ) : (
        <LedgerTable<WakeUpRequest>
          columns={columns}
          rows={rows}
          rowKey={(r) => r.id}
          loading={q.isLoading}
          empty={<p className={styles.hint}>{agentId === undefined ? NO_WAKE_UPS : noWakeUpsFor(agentId)}</p>}
        />
      )}

      {rows.length > 0 ? <p className={styles.hint}>{WAKE_UPS_ACTIONS_NOTE}</p> : null}
      {q.data !== undefined ? <p className={styles.hint}>{STREAMS_NOT_SERVED}</p> : null}
      {agentId !== undefined ? (
        <Link className={styles.allLink} to="/agents#wake-ups">
          See what every agent asked to be told →
        </Link>
      ) : null}

      {removing ? (
        <ConfirmOverlay title={`Remove a wake-up request of ${removing.agentId}`} onCancel={() => setRemoving(null)}>
          <ConfirmBar
            verb="Remove the request"
            consequence={
              <>
                Remove {removing.agentId}'s request to be called at {removing.delivery.origin}?
              </>
            }
            blastRadius={REMOVE_BLAST}
            busy={removeMut.isPending}
            onConfirm={() => removeMut.mutate(removing)}
            onCancel={() => setRemoving(null)}
          />
        </ConfirmOverlay>
      ) : null}
    </section>
  );
}
