'use client';

import { ATTRIBUTION, ageText, type CallView, type ServiceCard } from '@gbtt/shared';
import { fmtTime, labelText, methodText } from '@/lib/format';
import { alightView, cardState, delayBadge, journeyProgress, reasonText, serviceTypeText } from '@/lib/card-view';
import type { ShareConfig } from '@/lib/share-client';
import ShareButton from './ShareButton';
import TrainArt from './TrainArt';

export interface TrainCardProps {
  card: ServiceCard;
  now: number;
  /** show the share button and "Stop sharing" (main map only) */
  share?: ShareConfig;
  /** final-state line in a share view, e.g. "Arrived at York 17:42" */
  finalNote?: string;
  /** share view only: the stop the sender gets off at, which ends the journey for the viewer */
  alightTiploc?: string | null;
}

function TimeCell({ sched, exp, act, cancelled, delayed }: { sched?: number; exp?: number; act?: number; cancelled: boolean; delayed?: boolean }) {
  if (sched === undefined) return <span className="time" />;
  if (delayed && act === undefined && !cancelled) {
    // Darwin: late, with no estimate yet
    return (
      <span className="time">
        <s aria-label={`scheduled ${fmtTime(sched)}`}>{fmtTime(sched)}</s>
        <span className="expected"> Delayed</span>
      </span>
    );
  }
  const shown = act ?? exp;
  // compare what is displayed (HH:MM), so a 20-second difference is not shown as a change
  const changed = shown !== undefined && fmtTime(shown) !== fmtTime(sched);
  return (
    <span className="time">
      {changed || cancelled ? <s aria-label={`scheduled ${fmtTime(sched)}`}>{fmtTime(sched)}</s> : <span>{fmtTime(sched)}</span>}
      {cancelled ? (
        <span className="cancel-text"> Cancelled</span>
      ) : changed ? (
        <span className={act !== undefined ? 'actual' : 'expected'}>
          {' '}
          {fmtTime(shown)}
          {act !== undefined ? '' : ' exp'}
        </span>
      ) : act !== undefined ? (
        <span className="actual"> ✓</span>
      ) : null}
    </span>
  );
}

function CallRow({ c, first, next, alight, afterAlight }: { c: CallView; first: boolean; next: boolean; alight?: boolean; afterAlight?: boolean }) {
  const cls = ['call', c.passed && 'passed', c.cancelled && 'cancelled', next && 'next', alight && 'alight', afterAlight && 'after-alight'].filter(Boolean).join(' ');
  return (
    <li className={cls} aria-current={next ? 'step' : undefined}>
      <span className="dot" aria-hidden />
      <span className="call-name">
        {c.name}
        {next ? <span className="next-tag"> Next</span> : null}
        {alight ? <span className="alight-tag"> Getting off</span> : null}
        {afterAlight ? <span className="sr-only"> (after the stop they get off at)</span> : null}
        {c.passed ? <span className="sr-only"> (departed)</span> : null}
        {c.platform ? (
          <span className={`plat ${c.bookedPlatform ? 'plat-changed' : ''}`}>
            {' '}
            Plat {c.platform}
            {c.bookedPlatform ? <span className="small"> (changed from {c.bookedPlatform})</span> : null}
          </span>
        ) : null}
      </span>
      <TimeCell
        sched={first ? c.schedDep : (c.schedArr ?? c.schedDep)}
        exp={first ? c.expDep : (c.expArr ?? c.expDep)}
        act={first ? c.actDep : c.actArr}
        cancelled={c.cancelled}
        delayed={c.delayed}
      />
    </li>
  );
}

function Endpoint({ label, place, call, dep }: { label: string; place: string; call?: CallView; dep: boolean }) {
  return (
    <div className="endpoint">
      <span className="endpoint-label muted">{label}</span>
      <span className="endpoint-name">{place}</span>
      {call ? (
        <TimeCell
          sched={dep ? call.schedDep : (call.schedArr ?? call.schedDep)}
          exp={dep ? call.expDep : (call.expArr ?? call.expDep)}
          act={dep ? call.actDep : call.actArr}
          cancelled={call.cancelled}
          delayed={call.delayed}
        />
      ) : null}
    </div>
  );
}

export default function TrainCard({ card, now, share, finalNote, alightTiploc }: TrainCardProps) {
  const pos = card.position;
  const calls = card.calls;
  const state = cardState(card);
  const delay = delayBadge(card);
  const reason = reasonText(card, state);
  const progress = journeyProgress(card);
  const next = progress.nextIndex !== null ? calls[progress.nextIndex] : undefined;
  const alight = alightView(card, alightTiploc);
  return (
    <article className="card" aria-label={`Train ${card.headcode}`}>
      <header className="card-head">
        <div className="card-title">
          <span className="headcode">{card.headcode}</span>
          <span className="operator">{card.operator}</span>
        </div>
        <div className="service-type muted small">{serviceTypeText(card.category, card.headcode)}</div>
        <TrainArt plannedClass={card.plannedClass} powerType={card.powerType} operator={card.operator} />
        <div className="endpoints">
          <Endpoint label="From" place={card.origin.name} call={calls[0]} dep />
          {alight ? (
            <Endpoint label="To" place={alight.call.name} call={alight.call} dep={false} />
          ) : (
            <Endpoint label="To" place={card.destination.name} call={calls.at(-1)} dep={false} />
          )}
        </div>
        <div className="badges">
          <span className={`badge state-${state.kind}`}>
            <span aria-hidden>{state.icon} </span>
            {state.badge}
          </span>
          {delay ? (
            <span className={`badge ${delay.tone}`}>
              <span aria-hidden>{delay.icon} </span>
              {delay.text}
            </span>
          ) : null}
          {pos ? (
            <span className={`badge ${pos.label === 'live' ? 'live' : 'est'}`} title={methodText(pos.method)}>
              <span aria-hidden>{pos.label === 'live' ? '● ' : '◌ '}</span>
              {labelText(pos)}
            </span>
          ) : null}
          {card.demo ? <span className="badge demo">Demo</span> : null}
        </div>
      </header>
      {state.detail ? <p className={`state-detail state-${state.kind}`}>{state.detail}</p> : null}
      {reason ? <p className="reason small">{reason}</p> : null}
      {finalNote ? <p className="final-note">{finalNote}</p> : alight ? <p className="alight-note">{alight.note}</p> : null}
      {pos ? (
        <p className="where">
          <strong>{pos.positionText}</strong>
          <span className={`age ${pos.state === 'faded' ? 'stale' : ''}`}>{ageText(pos.observedAt, now)}</span>
        </p>
      ) : card.status === 'running' ? (
        <p className="where muted">No recent position reports.</p>
      ) : null}
      {share && share.mode !== 'off' ? <ShareButton card={card} config={share} now={now} /> : null}
      {next ? (
        <p className="progress small">
          Next stop <strong>{next.name}</strong> · {progress.done} of {progress.total} stops departed
        </p>
      ) : null}
      <ol className="calls" aria-label="Calling points">
        {calls.map((c, i) => (
          <CallRow
            key={`${c.tiploc}-${i}`}
            c={c}
            first={i === 0}
            next={i === progress.nextIndex}
            alight={alight !== null && i === alight.index}
            afterAlight={alight !== null && i > alight.index}
          />
        ))}
      </ol>
      <p className="muted small times-note">{card.darwin ? ATTRIBUTION.darwinTimesNote : ATTRIBUTION.timesNote}</p>
    </article>
  );
}
