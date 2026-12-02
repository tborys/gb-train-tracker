'use client';

import { useState } from 'react';
import { ATTRIBUTION } from '@gbtt/shared';
import { ANALYTICS_NOTICE } from '@/lib/analytics';

/** The about sheet: data licences, credits and what this app is not. */
export function AboutSheet({ demo }: { demo: boolean }) {
  return (
    <div className="about" id="about-data">
      <h2 className="about-title">About this map</h2>
      <p>
        <strong>{ATTRIBUTION.unofficial}</strong> {ATTRIBUTION.noLogos}
      </p>
      {demo ? <p><strong>{ATTRIBUTION.demo}</strong></p> : null}
      <p>{ATTRIBUTION.networkRail}</p>
      <p>{ATTRIBUTION.nationalRail}</p>
      <p>{ATTRIBUTION.naptan}</p>
      <p>{ATTRIBUTION.osm}. {ATTRIBUTION.basemap}.</p>
      <p>{ATTRIBUTION.timesNote}</p>
    </div>
  );
}

/** Footer on the map and the share page; "About data" opens the sheet. */
export default function Attribution({ demo, initialOpen = false }: { demo: boolean; initialOpen?: boolean }) {
  const [open, setOpen] = useState(initialOpen);
  return (
    <footer className={`attribution ${open ? 'open' : ''}`}>
      <button className="link-btn" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-controls="about-data">
        {open ? 'Close' : 'About data'}
      </button>
      <span className="unofficial">{ATTRIBUTION.unofficial}</span>
      <span className="credit credit-narrow muted">{ATTRIBUTION.osm} · OpenFreeMap · Network Rail open data · National Rail Enquiries</span>
      <span className="credit muted">{ANALYTICS_NOTICE}</span>
      {open ? <AboutSheet demo={demo} /> : null}
    </footer>
  );
}
