import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { TrainView } from '@gbtt/shared';
import { searchHitStatus, trainStatusText, trainsInView } from './train-list.ts';

const train = (headcode: string, lat: number, lon: number, x: Partial<TrainView> = {}): TrainView => ({
  serviceId: headcode,
  headcode,
  operator: 'SWR',
  origin: { tiploc: 'WATRLMN', name: 'London Waterloo' },
  destination: { tiploc: 'YORK', name: 'York' },
  lat,
  lon,
  bearing: 0,
  method: 'td_berth',
  label: 'live',
  observedAt: 0,
  positionText: '',
  delayMin: 0,
  status: 'running',
  state: 'normal',
  ...x,
});

describe('train list beside the map', () => {
  it('lists only trains inside the view, by headcode', () => {
    const view = { west: -1, south: 51, east: 0, north: 52 };
    const rows = trainsInView([train('2D22', 51.4, -0.3), train('1A01', 53.5, -2.2), train('1D10', 51.3, -0.5)], view);
    assert.deepEqual(rows.map((t) => t.headcode), ['1D10', '2D22']);
    assert.equal(trainsInView([train('1A01', 53.5, -2.2)], null).length, 1, 'before the map reports a view');
  });

  it('says live or estimated, delay and staleness in words', () => {
    assert.equal(trainStatusText(train('1A', 0, 0, { delayMin: 4 })), 'Live, 4 min late');
    assert.equal(trainStatusText(train('1A', 0, 0, { label: 'estimated', state: 'faded', delayMin: 0 })), 'Estimated, on time, no report for 10+ minutes');
    assert.equal(trainStatusText(train('1A', 0, 0, { delayMin: null })), 'Live');
    assert.equal(trainStatusText(train('1A', 0, 0, { status: 'cancelled' })), 'Cancelled');
  });
});

describe('search result status', () => {
  it('a part cancelled train that ended early is terminated at its stop, not arrived', () => {
    assert.equal(searchHitStatus({ status: 'terminated', cutShortAt: 'Surbiton' }), 'Terminated at Surbiton');
    assert.equal(searchHitStatus({ status: 'cancelled', cutShortAt: 'Wimbledon' }), 'Cancelled from Wimbledon');
    assert.equal(searchHitStatus({ status: 'running', cutShortAt: 'Wimbledon' }), 'Runs only as far as Wimbledon');
    assert.equal(searchHitStatus({ status: 'terminated' }), 'Arrived');
    assert.equal(searchHitStatus({ status: 'cancelled' }), 'Cancelled');
    assert.equal(searchHitStatus({ status: 'running' }), '');
  });
});
