/**
 * Demo reference data: real GB stations and a few junctions used as route
 * waypoints. Coordinates are approximate station locations (WGS84, to within a
 * few hundred metres), entered by hand for the mock timetable. The live build
 * takes coordinates from NaPTAN / BPLAN instead. TIPLOCs are the usual codes
 * where known; a few are illustrative.
 */
import type { StationInfo } from '../types.ts';

type Row = [tiploc: string, crs: string, name: string, lat: number, lon: number];

const ROWS: Row[] = [
  // South Western main line
  ['WATRLMN', 'WAT', 'London Waterloo', 51.5031, -0.1132],
  ['VAUXHLM', 'VXH', 'Vauxhall', 51.4861, -0.1227],
  ['CLPHMJM', 'CLJ', 'Clapham Junction', 51.4642, -0.1703],
  ['EARLFLD', 'EAD', 'Earlsfield', 51.4423, -0.1877],
  ['WDON', 'WIM', 'Wimbledon', 51.4214, -0.2064],
  ['RAYNSPK', 'RAY', 'Raynes Park', 51.4093, -0.2302],
  ['NEWMLDN', 'NEM', 'New Malden', 51.404, -0.2559],
  ['BRYLNDS', 'BRS', 'Berrylands', 51.399, -0.2806],
  ['SURBITN', 'SUR', 'Surbiton', 51.3924, -0.3039],
  ['ESHER', 'ESH', 'Esher', 51.3799, -0.3534],
  ['HERSHAM', 'HER', 'Hersham', 51.3768, -0.3898],
  ['WALTON', 'WAL', 'Walton-on-Thames', 51.3731, -0.4147],
  ['WEYBDGE', 'WYB', 'Weybridge', 51.3618, -0.4579],
  ['BYFLANH', 'BFN', 'Byfleet & New Haw', 51.3497, -0.4815],
  ['WBYFLET', 'WBY', 'West Byfleet', 51.3392, -0.5055],
  ['WOKING', 'WOK', 'Woking', 51.3185, -0.557],
  ['WORPLDJ', '', 'Worplesdon', 51.2889, -0.5822],
  ['GUILDFD', 'GLD', 'Guildford', 51.237, -0.5805],
  ['BRKWD', 'BKO', 'Brookwood', 51.3038, -0.6356],
  ['FRNBRMN', 'FNB', 'Farnborough (Main)', 51.2965, -0.7556],
  ['FLEET', 'FLE', 'Fleet', 51.2907, -0.8308],
  ['WNCHFLD', 'WNF', 'Winchfield', 51.2848, -0.907],
  ['HOOK', 'HOK', 'Hook', 51.28, -0.9617],
  ['BSNGSTK', 'BSK', 'Basingstoke', 51.2685, -1.0872],
  ['WRTHJN', '', 'Worting Junction', 51.2596, -1.1335],
  ['MICHDVR', 'MIC', 'Micheldever', 51.1823, -1.2626],
  ['WNCHSTR', 'WIN', 'Winchester', 51.0672, -1.3197],
  ['SHAWFD', 'SHW', 'Shawford', 51.0221, -1.3279],
  ['ESTLEGH', 'ESL', 'Eastleigh', 50.9692, -1.3497],
  ['SOTPKWY', 'SOA', 'Southampton Airport Parkway', 50.9507, -1.3634],
  ['STDENYS', 'SDN', 'St Denys', 50.9221, -1.3876],
  ['SOTON', 'SOU', 'Southampton Central', 50.9076, -1.4135],
  // East Coast main line
  ['KNGX', 'KGX', "London King's Cross", 51.532, -0.1233],
  ['FNPK', 'FPK', 'Finsbury Park', 51.5642, -0.1065],
  ['STEVNGE', 'SVG', 'Stevenage', 51.9017, -0.2073],
  ['HITCHIN', 'HIT', 'Hitchin', 51.9533, -0.2632],
  ['SANDY', 'SDY', 'Sandy', 52.125, -0.281],
  ['HNTNGDN', 'HUN', 'Huntingdon', 52.3285, -0.1924],
  ['PBRO', 'PBO', 'Peterborough', 52.5747, -0.2502],
  ['GRANTHM', 'GRA', 'Grantham', 52.9064, -0.6422],
  ['NWRKNG', 'NNG', 'Newark North Gate', 53.0817, -0.7998],
  ['RETFORD', 'RET', 'Retford', 53.3152, -0.9478],
  ['DONC', 'DON', 'Doncaster', 53.5222, -1.1395],
  ['YORK', 'YRK', 'York', 53.9581, -1.093],
  ['THIRSK', 'THI', 'Thirsk', 54.2283, -1.3727],
  ['DRLNGTN', 'DAR', 'Darlington', 54.5199, -1.5475],
  ['DRHM', 'DHM', 'Durham', 54.7792, -1.5817],
  ['NWCSTLE', 'NCL', 'Newcastle', 54.9683, -1.6171],
  ['MRPTH', 'MPT', 'Morpeth', 55.1625, -1.6828],
  ['ALNMTH', 'ALM', 'Alnmouth', 55.3926, -1.6366],
  ['BRWCKUT', 'BWK', 'Berwick-upon-Tweed', 55.7744, -2.011],
  ['DUNBAR', 'DUN', 'Dunbar', 55.9981, -2.5134],
  ['EDINBUR', 'EDB', 'Edinburgh', 55.952, -3.189],
  // West Coast main line
  ['EUSTON', 'EUS', 'London Euston', 51.5282, -0.1337],
  ['WATFDJ', 'WFJ', 'Watford Junction', 51.6636, -0.3967],
  ['MKNSCEN', 'MKC', 'Milton Keynes Central', 52.0344, -0.7741],
  ['RUGBY', 'RUG', 'Rugby', 52.3792, -1.2502],
  ['NNTN', 'NUN', 'Nuneaton', 52.5263, -1.4637],
  ['TMWTHLL', 'TAM', 'Tamworth', 52.6375, -1.6867],
  ['LCHTTVL', 'LTV', 'Lichfield Trent Valley', 52.6869, -1.8007],
  ['COLWICH', '', 'Colwich Junction', 52.788, -1.983],
  ['STAFFRD', 'STA', 'Stafford', 52.8039, -2.1221],
  ['STOKEOT', 'SOT', 'Stoke-on-Trent', 53.008, -2.1808],
  ['MACLSFD', 'MAC', 'Macclesfield', 53.2593, -2.1235],
  ['STKP', 'SPT', 'Stockport', 53.4055, -2.1626],
  ['MNCRPIC', 'MAN', 'Manchester Piccadilly', 53.4774, -2.2309],
  ['CREWE', 'CRE', 'Crewe', 53.0896, -2.4334],
  ['WRNGTBQ', 'WBQ', 'Warrington Bank Quay', 53.3866, -2.6031],
  ['WIGANNW', 'WGN', 'Wigan North Western', 53.5437, -2.6335],
  ['PRST', 'PRE', 'Preston', 53.7566, -2.7078],
  ['LANCSTR', 'LAN', 'Lancaster', 54.0487, -2.8075],
  ['OXENHLM', 'OXN', 'Oxenholme Lake District', 54.3049, -2.722],
  ['PENRITH', 'PNR', 'Penrith North Lakes', 54.662, -2.7584],
  ['CARLILE', 'CAR', 'Carlisle', 54.8906, -2.9334],
  ['LCKRBIE', 'LOC', 'Lockerbie', 55.1232, -3.3535],
  ['CRSTRSJ', '', 'Carstairs', 55.6912, -3.6681],
  ['MOTHRWL', 'MTH', 'Motherwell', 55.7918, -3.9945],
  ['GLGC', 'GLC', 'Glasgow Central', 55.859, -4.2577],
  // Great Western main line
  ['PADTON', 'PAD', 'London Paddington', 51.5154, -0.1755],
  ['EALINGB', 'EAL', 'Ealing Broadway', 51.5148, -0.3017],
  ['SLOUGH', 'SLO', 'Slough', 51.5118, -0.5916],
  ['MDNHEAD', 'MAI', 'Maidenhead', 51.5187, -0.7226],
  ['TWYFORD', 'TWY', 'Twyford', 51.4755, -0.8634],
  ['RDNGSTN', 'RDG', 'Reading', 51.4588, -0.9719],
  ['DIDCOTP', 'DID', 'Didcot Parkway', 51.6109, -1.2428],
  ['SWINDON', 'SWI', 'Swindon', 51.5655, -1.7855],
  ['CHPNHAM', 'CPM', 'Chippenham', 51.4625, -2.1153],
  ['BATHSPA', 'BTH', 'Bath Spa', 51.3775, -2.357],
  ['BRSTLTM', 'BRI', 'Bristol Temple Meads', 51.4491, -2.5813],
  // Scotland: Edinburgh - Glasgow via Falkirk High
  ['HAYMRKT', 'HYM', 'Haymarket', 55.9459, -3.2184],
  ['EDINPKS', 'EDP', 'Edinburgh Park', 55.9274, -3.3075],
  ['LNLTHGW', 'LIN', 'Linlithgow', 55.9765, -3.596],
  ['POLMONT', 'PMT', 'Polmont', 55.9846, -3.7151],
  ['FALKRKH', 'FKK', 'Falkirk High', 55.9918, -3.7922],
  ['CROY', 'CRO', 'Croy', 55.9556, -4.0359],
  ['LENZIE', 'LNZ', 'Lenzie', 55.9213, -4.1538],
  ['GLGQHL', 'GLQ', 'Glasgow Queen Street', 55.8622, -4.251],
];

export interface MockStation extends StationInfo {
  /** junctions/waypoints are not passenger stations */
  isStation: boolean;
}

export const MOCK_STATIONS: ReadonlyMap<string, MockStation> = new Map(
  ROWS.map(([tiploc, crs, name, lat, lon]) => [
    tiploc,
    { tiploc, crs: crs || undefined, name, lat, lon, isStation: crs !== '' },
  ]),
);

export function mockStation(tiploc: string): MockStation {
  const s = MOCK_STATIONS.get(tiploc);
  if (!s) throw new Error(`unknown mock TIPLOC ${tiploc}`);
  return s;
}
