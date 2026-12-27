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
//   - Open streams are the ones THIS gateway process holds (design note §19): a stream lives in the memory of
//     the one process that serves it. The whole gate's list says so under it (`STREAMS_SCOPE`), and the empty
//     line is scoped the same way, so that the list never reads as every stream there is.
//   - A healthy request shows its last delivery time and no word; only Failing, Not allowed, Suspended and
//     Paused are said. Not allowed is the gate's own address rules, which the agent is never told.
//
// The list comes first (a-console-that-says-less, Acceptance 8). The mechanism is ONE fold, "How wake-ups
// work", the same on both views; one agent's page draws its list and that fold, not the help again. What Remove
// and End end, and that an agent can ask again, is said in their confirms.

import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation } from "@tanstack/react-query";
import { api } from "../../api/client";
import { useInvalidateWakeUps, useWakeUps } from "../../api/hooks";
import { useTick } from "../../api/format";
import type { WakeUpRequest, WakeUpStream } from "../../api/types";
import { SectionRule } from "../../shell";
import { ConfirmBar, FoldedNote, LedgerTable, useToast, type LedgerColumn } from "../../kit";
import { GrantChip } from "./SectorToggle";
import { ConfirmOverlay } from "./ConfirmOverlay";
import { errMsg } from "./helpers";
import {
  HEALTH_ASKS,
  HEALTH_EVENT,
  HOW_WAKE_UPS_WORK,
  PAUSE_RESUME,
  NO_WAKE_UPS,
  REMOVE_BLAST,
  STATE_WORD,
  STREAMS_SCOPE,
  STREAMS_WHY,
  deliveryWords,
  detailLines,
  endStreamBlast,
  endedToast,
  endsWords,
  lastDeliveryWords,
  lastMatchWords,
  noWakeUpsFor,
  removedToast,
  resumedToast,
  sectorsOf,
  refusedAttemptWords,
  stateDetail,
  stateOf,
  streamDeliveryWords,
  streamMatchWords,
  streamTimesWords,
  streamWakeWords,
} from "./wakeUpModel";
import styles from "./WakeUps.module.css";

/** One row of the list: a saved request, or an open stream this process holds. */
type Row = { kind: "request"; r: WakeUpRequest } | { kind: "stream"; s: WakeUpStream };

/**
 * What it asks for: the sectors (the register's chips), then the kinds, the interval, a condition and the rest. A
 * request or stream about the health of its connections says so first, then its sectors and its interval.
 */
function AsksFor({ args, name }: { args: Record<string, unknown>; name?: string }): JSX.Element {
  const s = sectorsOf(args);
  return (
    <span className={styles.stack}>
      {name === HEALTH_EVENT ? <span className={styles.sub}>{HEALTH_ASKS}</span> : null}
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
      {detailLines(args, name).map((line, i) => (
        <span key={i} className={styles.sub}>
          {line}
        </span>
      ))}
    </span>
  );
}

function Delivery({ r }: { r: WakeUpRequest }): JSX.Element {
  const how = deliveryWords(r);
  return (
    <span className={styles.stack}>
      <span className={styles.origin}>{r.delivery.origin}</span>
      {how !== null ? <span className={styles.sub}>{how}</span> : null}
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

/** The state: a dot and a word only for what needs the person's eye; a healthy request shows only its end. */
function State({ r }: { r: WakeUpRequest }): JSX.Element {
  const state = stateOf(r);
  const detail = stateDetail(r);
  const ends = endsWords(r);
  return (
    <span className={styles.stack}>
      {state !== "delivering" ? (
        <span className={styles.state}>
          <span className={styles.dot} data-state={state} aria-hidden="true" />
          <span className={styles.stateWord}>{STATE_WORD[state]}</span>
        </span>
      ) : null}
      {detail !== null ? <span className={styles.sub}>{detail}</span> : null}
      <span className={styles.sub} data-soon={ends.soon || undefined}>
        {ends.text}
      </span>
    </span>
  );
}

/** A stream's own cells: it is held open by the agent, so it has no origin, no failure and no pause. */
function StreamDelivery({ s }: { s: WakeUpStream }): JSX.Element {
  return (
    <span className={styles.stack}>
      <span className={styles.lead}>a stream it holds open</span>
      <span className={styles.sub}>{streamDeliveryWords(s)}</span>
    </span>
  );
}

function StreamActivity({ s }: { s: WakeUpStream }): JSX.Element {
  return (
    <span className={styles.stack}>
      <span className={styles.sub}>{streamMatchWords(s)}</span>
      <span className={styles.sub}>{streamWakeWords(s)}</span>
    </span>
  );
}

/** A stream's state is its two times. It is listed only while this process holds it, so "Open" said nothing more. */
function StreamState({ s }: { s: WakeUpStream }): JSX.Element {
  const [opened, ends] = streamTimesWords(s);
  return (
    <span className={styles.stack}>
      <span className={styles.sub}>{opened}</span>
      <span className={styles.sub}>{ends}</span>
    </span>
  );
}

/** The agent of a row: a link to its page; the operator over stdio has no page, so its name is text. */
function Agent({ id, local }: { id: string; local: boolean }): JSX.Element {
  if (local) {
    return (
      <span className={styles.stack}>
        <span className={styles.agentName}>{id}</span>
        <span className={styles.sub}>over stdio</span>
      </span>
    );
  }
  return (
    <Link className={styles.agentName} to={`/agents/${encodeURIComponent(id)}`}>
      {id}
    </Link>
  );
}

export function WakeUpsSection({ agentId }: { agentId?: string }): JSX.Element {
  useTick(30); // the relative labels advance without a refetch (#62)
  const q = useWakeUps(agentId);
  const invalidate = useInvalidateWakeUps();
  const toast = useToast();
  const [removing, setRemoving] = useState<WakeUpRequest | null>(null);
  const [ending, setEnding] = useState<WakeUpStream | null>(null);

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
    onSuccess: (res) => {
      invalidate();
      toast.show({ message: resumedToast(res) });
    },
    onError: (e) => toast.show({ message: `Not resumed — ${errMsg(e)}`, tone: "error" }),
  });
  const removeMut = useMutation({
    mutationFn: (r: WakeUpRequest) => api.removeWakeUp(r.id),
    onSuccess: (_res, r) => {
      invalidate();
      setRemoving(null);
      toast.show({ message: removedToast(r.agentId) });
    },
    onError: (e) => toast.show({ message: `Not removed — ${errMsg(e)}`, tone: "error" }),
  });
  const endMut = useMutation({
    mutationFn: (s: WakeUpStream) => api.endWakeUpStream(s.id),
    onSuccess: (_res, s) => {
      invalidate();
      setEnding(null);
      toast.show({ message: endedToast(s.agentId) });
    },
    onError: (e) => {
      invalidate();
      toast.show({ message: `Not ended — ${errMsg(e)}`, tone: "error" });
    },
  });
  const busy = pauseMut.isPending || resumeMut.isPending || removeMut.isPending || endMut.isPending;

  const columns: LedgerColumn<Row>[] = [
    ...(agentId === undefined
      ? [
          {
            field: "agent",
            header: "Agent",
            width: "180px",
            render: (x: Row) => (x.kind === "request" ? <Agent id={x.r.agentId} local={false} /> : <Agent id={x.s.agentId} local={x.s.via === "local"} />),
          },
        ]
      : []),
    { field: "asks", header: "Asks to be told about", render: (x) => <AsksFor args={x.kind === "request" ? x.r.arguments : x.s.arguments} name={x.kind === "request" ? x.r.name : x.s.name} /> },
    { field: "delivery", header: "Delivered by", width: "220px", render: (x) => (x.kind === "request" ? <Delivery r={x.r} /> : <StreamDelivery s={x.s} />) },
    { field: "activity", header: "Last", width: "160px", render: (x) => (x.kind === "request" ? <Activity r={x.r} /> : <StreamActivity s={x.s} />) },
    { field: "state", header: "State", width: "220px", render: (x) => (x.kind === "request" ? <State r={x.r} /> : <StreamState s={x.s} />) },
    {
      field: "actions",
      header: "",
      width: "120px",
      align: "right",
      render: (x) =>
        x.kind === "stream" ? (
          <span className={styles.actions}>
            <button type="button" className={styles.actionBtn} disabled={busy} onClick={() => setEnding(x.s)}>
              End
            </button>
          </span>
        ) : (
          requestActions(x.r)
        ),
    },
  ];

  function requestActions(r: WakeUpRequest): JSX.Element {
    return (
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
    );
  }

  const rows: Row[] = [
    ...(q.data?.requests ?? []).map((r): Row => ({ kind: "request", r })),
    ...(q.data?.streams ?? []).map((s): Row => ({ kind: "stream", s })),
  ];

  // The fold that says which streams the list cannot show. On the empty line it is the proof of that line's
  // scope ("in this gateway process"); under a list it sits on the scope line itself.
  const streamsWhy = <FoldedNote about="which streams are listed">{STREAMS_WHY}</FoldedNote>;
  const loaded = q.data !== undefined;

  return (
    <section className={styles.section} aria-label="Wake-ups" id={agentId === undefined ? "wake-ups" : undefined} tabIndex={-1}>
      <SectionRule label="Wake-ups" gloss="never the content" />

      {q.isError && !loaded ? (
        <div className={styles.loadError}>
          <p>Couldn't load the wake-ups — {errMsg(q.error)}</p>
          <button type="button" className={styles.retryBtn} onClick={() => void q.refetch()}>
            Retry
          </button>
        </div>
      ) : loaded && rows.length === 0 ? (
        // Nothing asked: one line, not a table of column heads over nothing.
        <p className={styles.hint}>
          {agentId === undefined ? NO_WAKE_UPS : noWakeUpsFor(agentId)}
          {streamsWhy}
        </p>
      ) : (
        <LedgerTable<Row>
          columns={columns}
          rows={rows}
          rowKey={(x) => (x.kind === "request" ? `request:${x.r.id}` : `stream:${x.s.id}`)}
          loading={!loaded}
        />
      )}

      {(q.data?.refusedAttempts ?? []).length > 0 ? (
        // Asked, refused by the gate's own rules, nothing saved: said here, where the person looks for it.
        <div className={styles.state} role="status">
          <span className={styles.dot} data-state="not_allowed" aria-hidden="true" />
          <span className={styles.stack}>
            <span className={styles.stateWord}>Not allowed</span>
            {(q.data?.refusedAttempts ?? []).map((a) => (
              <span key={`${a.agentId} ${a.origin}`} className={styles.sub}>
                {refusedAttemptWords(a)}
              </span>
            ))}
          </span>
        </div>
      ) : null}

      {rows.some((x) => x.kind === "request") ? <p className={styles.hint}>{PAUSE_RESUME}</p> : null}
      {agentId === undefined && rows.length > 0 ? (
        <p className={styles.hint}>
          {STREAMS_SCOPE}
          {streamsWhy}
        </p>
      ) : null}
      <p className={styles.hint}>
        <FoldedNote label="How wake-ups work">{HOW_WAKE_UPS_WORK}</FoldedNote>
      </p>
      {agentId !== undefined ? (
        <Link className={styles.allLink} to="/agents#wake-ups">
          All wake-ups →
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

      {ending ? (
        <ConfirmOverlay title={`End an open stream of ${ending.agentId}`} onCancel={() => setEnding(null)}>
          <ConfirmBar
            verb="End the stream"
            consequence={<>End {ending.agentId}'s open stream?</>}
            blastRadius={endStreamBlast(ending)}
            busy={endMut.isPending}
            onConfirm={() => endMut.mutate(ending)}
            onCancel={() => setEnding(null)}
          />
        </ConfirmOverlay>
      ) : null}
    </section>
  );
}
