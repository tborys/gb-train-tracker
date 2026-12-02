/** Attribution texts shown in the app (keep in sync with /NOTICE). */
export const ATTRIBUTION = {
  networkRail:
    'Contains information of Network Rail Infrastructure Limited licensed under the Open Government Licence v3.0.',
  osm: '© OpenStreetMap contributors',
  basemap: 'Basemap: OpenFreeMap, OpenMapTiles',
  naptan: 'Contains public sector information licensed under the Open Government Licence v3.0 (NaPTAN).',
  unofficial: 'Unofficial personal project, not affiliated with Network Rail or National Rail.',
  noLogos: 'No Network Rail, National Rail or train operator logos are used.',
  demo: 'Demo data — not live. Trains, times and delays are simulated.',
  nationalRail: 'Expected times, platforms, cancellations and delay reasons from National Rail Enquiries.',
  /** before Darwin, or for a train Darwin does not know (design §4.4) */
  timesNote: 'Times from Network Rail train movements; expected times are estimates.',
  /** a train Darwin knows (design §4.4) */
  darwinTimesNote: 'Expected times and platforms from National Rail Enquiries.',
} as const;
