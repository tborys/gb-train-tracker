'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';

export type Snap = 'collapsed' | 'half' | 'full';

const BIGGER: Record<Snap, Snap> = { collapsed: 'half', half: 'full', full: 'full' };
const SMALLER: Record<Snap, Snap> = { collapsed: 'collapsed', half: 'collapsed', full: 'half' };
/** a tap on the handle steps through the sizes */
const NEXT: Record<Snap, Snap> = { half: 'full', full: 'collapsed', collapsed: 'half' };
const HANDLE_LABEL: Record<Snap, string> = { half: 'Expand details', full: 'Shrink details', collapsed: 'Show details' };
const DRAG_PX = 30;

/**
 * The details panel: a side panel on desktop, a bottom sheet on phones that
 * snaps to collapsed, half or full height (drag or tap the handle). It always
 * sits between the top bar and the bottom bar, so the paused banner and the
 * attribution stay visible.
 */
export default function BottomSheet({
  label,
  onClose,
  openKey,
  className = '',
  children,
}: {
  label: string;
  onClose?: () => void;
  /** a new value (another train, another panel) re-opens the sheet at half height, scrolled to the top */
  openKey: string;
  className?: string;
  children: ReactNode;
}) {
  const [snap, setSnap] = useState<{ key: string; snap: Snap }>({ key: openKey, snap: 'half' });
  const current = snap.key === openKey ? snap.snap : 'half';
  const set = (s: Snap) => setSnap({ key: openKey, snap: s });
  const body = useRef<HTMLDivElement>(null);
  const dragFrom = useRef<number | null>(null);

  useEffect(() => {
    body.current?.scrollTo({ top: 0 });
  }, [openKey]);

  return (
    <aside
      className={`sheet ${className}`}
      data-snap={current}
      aria-label={label}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && onClose) onClose();
      }}
    >
      <button
        type="button"
        className="sheet-handle"
        aria-label={HANDLE_LABEL[current]}
        aria-expanded={current !== 'collapsed'}
        onPointerDown={(e) => {
          dragFrom.current = e.clientY;
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerUp={(e) => {
          const from = dragFrom.current;
          dragFrom.current = null;
          if (from === null) return;
          const dy = e.clientY - from;
          // pointer taps and drags are both settled here, so no click has to be suppressed after a drag
          if (Math.abs(dy) < DRAG_PX) set(NEXT[current]);
          else set(dy < 0 ? BIGGER[current] : SMALLER[current]);
        }}
        onPointerCancel={() => (dragFrom.current = null)}
        onClick={(e) => {
          // detail 0: Enter or Space on the focused handle; pointer clicks were handled on pointerup
          if (e.detail === 0) set(NEXT[current]);
        }}
      >
        <span className="grip" aria-hidden />
      </button>
      {onClose ? (
        <button type="button" className="btn close" onClick={onClose} aria-label="Close details">
          ✕
        </button>
      ) : null}
      <div className="sheet-body" ref={body} tabIndex={0} id="sheet-body">
        {children}
      </div>
    </aside>
  );
}
