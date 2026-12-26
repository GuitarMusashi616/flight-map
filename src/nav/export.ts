/** Flight plan files: MSFS 2020 / 2024 (.pln) and X-Plane 11 / 12 (.fms). */
import type { Airport, AirportData } from './db.ts';
import { lookup, nearestNamed } from './db.ts';
import { dist } from './geo.ts';
import type { PathLeg, Plan } from './plan.ts';

const esc = (s: string) => s.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
function dms(v: number, pos: string, neg: string) {
  const t = Math.round(Math.abs(v) * 360000);
  return `${v < 0 ? neg : pos}${Math.floor(t / 360000)}° ${Math.floor((t % 360000) / 6000)}' ${((t % 6000) / 100).toFixed(2)}"`;
}
const lla = (p: { lat: number; lon: number }, ft: number) => `${dms(p.lat, 'N', 'S')},${dms(p.lon, 'E', 'W')},${ft < 0 ? '-' : '+'}${Math.abs(ft).toFixed(2).padStart(9, '0')}`;

const DESIG: Record<string, string> = { L: 'LEFT', R: 'RIGHT', C: 'CENTER' };
const runwayXml = (id: string) => (id ? `<RunwayNumberFP>${parseInt(id, 10)}</RunwayNumberFP>${DESIG[id.at(-1)!] ? `<RunwayDesignatorFP>${DESIG[id.at(-1)!]}</RunwayDesignatorFP>` : ''}` : '');

export interface ExportInput { plan: Plan; path: PathLeg[]; dep: Airport; arr: Airport; depData: AirportData; arrData: AirportData; cruise: number }

const kindOf = (l: PathLeg) => l.point?.kind ?? lookup(l.ident).find((f) => dist(f, l) < 1)?.kind ?? 'wpt';
const real = (path: PathLeg[]) => path.slice(1, -1).filter((l) => !l.pseudo && !l.ident.startsWith('RW'));

export function toPln({ plan, path, dep, arr, cruise }: ExportInput): string {
  const TYPE = { vor: 'VOR', ndb: 'NDB', wpt: 'Intersection', user: 'User', airport: 'Airport' };
  const wp = (id: string, type: string, pos: string, extra: string) => `        <ATCWaypoint id="${esc(id)}">
            <ATCWaypointType>${type}</ATCWaypointType>
            <WorldPosition>${pos}</WorldPosition>
            <SpeedMaxFP>-1</SpeedMaxFP>
${extra ? `            ${extra}\n` : ''}        </ATCWaypoint>`;
  const icao = (ident: string, region = '', airport = '') => `<ICAO>${region ? `<ICAORegion>${region}</ICAORegion>` : ''}<ICAOIdent>${esc(ident)}</ICAOIdent>${airport ? `<ICAOAirport>${airport}</ICAOAirport>` : ''}</ICAO>`;
  let user = 0;
  // The approach is named on the destination, and the sim adds its legs.
  const middle = real(path).filter((l) => l.phase !== 'app').map((l) => {
    const kind = kindOf(l);
    const f = nearestNamed(l.ident, l);
    const fix = f && dist(f, l) < 1 ? f : undefined;
    const proc =
      l.phase === 'dep' && plan.sid ? `<DepartureFP>${plan.sid}</DepartureFP>${runwayXml(plan.depRwy)}`
      : l.phase === 'arr' && plan.star ? `<ArrivalFP>${plan.star}</ArrivalFP>${runwayXml(plan.arrRwy)}` : '';
    const awy = l.phase === 'enr' && l.via && l.via !== 'DCT' ? `<ATCAirway>${esc(l.via)}</ATCAirway>` : '';
    const id = kind === 'user' ? `USR${++user}` : l.ident;
    return wp(id, TYPE[kind], lla(l, cruise), awy + proc + (kind === 'user' ? '' : icao(l.ident, fix?.region, fix?.airport)));
  });
  const [type, rwy] = plan.app.split(' ');
  const suffix = plan.app.split(' ')[2];
  const app = plan.app ? `<ApproachTypeFP>${type === 'RNAV' ? 'RNAV' : type}</ApproachTypeFP>${suffix ? `<SuffixFP>${suffix}</SuffixFP>` : ''}${runwayXml(rwy)}` : runwayXml(plan.arrRwy);
  return `<?xml version="1.0" encoding="UTF-8"?>
<SimBase.Document Type="AceXML" version="1,0">
    <Descr>AceXML Document</Descr>
    <FlightPlan.FlightPlan>
        <Title>${dep.ident} to ${arr.ident}</Title>
        <FPType>IFR</FPType>
        <RouteType>${cruise >= 18000 ? 'HighAlt' : 'LowAlt'}</RouteType>
        <CruisingAlt>${cruise.toFixed(3)}</CruisingAlt>
        <DepartureID>${dep.ident}</DepartureID>
        <DepartureLLA>${lla(dep, dep.elev)}</DepartureLLA>
        <DestinationID>${arr.ident}</DestinationID>
        <DestinationLLA>${lla(arr, arr.elev)}</DestinationLLA>
        <Descr>${dep.ident} to ${arr.ident}</Descr>
${plan.depRwy ? `        <DeparturePosition>${plan.depRwy}</DeparturePosition>\n` : ''}        <DepartureName>${esc(dep.name)}</DepartureName>
        <DestinationName>${esc(arr.name)}</DestinationName>
        <AppVersion>
            <AppVersionMajor>11</AppVersionMajor>
            <AppVersionBuild>282174</AppVersionBuild>
        </AppVersion>
${[wp(dep.ident, 'Airport', lla(dep, dep.elev), runwayXml(plan.depRwy) + icao(dep.ident)), ...middle, wp(arr.ident, 'Airport', lla(arr, arr.elev), app + icao(arr.ident))].join('\n')}
    </FlightPlan.FlightPlan>
</SimBase.Document>
`;
}

export function toFms({ plan, path, dep, arr, cruise }: ExportInput): string {
  const CODE = { airport: 1, ndb: 2, vor: 3, wpt: 11, user: 28 };
  const rows = [`1 ${dep.ident} ADEP ${dep.elev.toFixed(6)} ${dep.lat.toFixed(6)} ${dep.lon.toFixed(6)}`];
  // X-Plane adds the legs of the SID and the STAR itself.
  for (const l of real(path)) if (l.phase === 'enr') rows.push(`${CODE[kindOf(l)]} ${l.ident} ${l.via === 'DCT' ? 'DRCT' : l.via} ${cruise.toFixed(6)} ${l.lat.toFixed(6)} ${l.lon.toFixed(6)}`);
  rows.push(`1 ${arr.ident} ADES ${arr.elev.toFixed(6)} ${arr.lat.toFixed(6)} ${arr.lon.toFixed(6)}`);
  const head = ['I', '1100 Version', 'CYCLE 2008', `ADEP ${dep.ident}`];
  if (plan.depRwy) head.push(`DEPRWY RW${plan.depRwy}`);
  if (plan.sid) head.push(`SID ${plan.sid}`, ...(plan.sidTrans ? [`SIDTRANS ${plan.sidTrans}`] : []));
  head.push(`ADES ${arr.ident}`);
  if (plan.arrRwy) head.push(`DESRWY RW${plan.arrRwy}`);
  if (plan.star) head.push(`STAR ${plan.star}`, ...(plan.starTrans ? [`STARTRANS ${plan.starTrans}`] : []));
  return [...head, `NUMENR ${rows.length}`, ...rows, ''].join('\n');
}

export function download(name: string, text: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/octet-stream' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
