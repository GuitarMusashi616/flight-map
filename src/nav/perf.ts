/** Rough still-air time and fuel. The figures are typical book values, good enough to load a sim aircraft. */
export interface Aircraft { id: string; name: string; cruise: number; tas: number; /** ft/min */ climb: number; /** lb per hour in the cruise */ burn: number }

export const AIRCRAFT: Aircraft[] = [
  { id: 'C172', name: 'Cessna 172', cruise: 7000, tas: 118, climb: 600, burn: 52 },
  { id: 'TBM9', name: 'Daher TBM 930', cruise: 28000, tas: 320, climb: 1700, burn: 400 },
  { id: 'B350', name: 'King Air 350', cruise: 28000, tas: 300, climb: 1800, burn: 720 },
  { id: 'C25C', name: 'Citation CJ4', cruise: 41000, tas: 435, climb: 2500, burn: 1250 },
  { id: 'A20N', name: 'Airbus A320neo', cruise: 36000, tas: 448, climb: 1900, burn: 4900 },
  { id: 'B738', name: 'Boeing 737-800', cruise: 36000, tas: 450, climb: 1900, burn: 5300 },
  { id: 'A310', name: 'Airbus A310', cruise: 35000, tas: 460, climb: 1700, burn: 9800 },
  { id: 'B78X', name: 'Boeing 787-10', cruise: 39000, tas: 488, climb: 1700, burn: 11800 },
  { id: 'B748', name: 'Boeing 747-8', cruise: 35000, tas: 490, climb: 1500, burn: 21500 },
  { id: 'A388', name: 'Airbus A380', cruise: 38000, tas: 490, climb: 1400, burn: 25500 },
];
export const aircraftById = (id: string) => AIRCRAFT.find((a) => a.id === id) ?? AIRCRAFT[4];

/** A cruise altitude that suits the distance, odd thousands eastbound and even ones westbound. */
export function suggestCruise(nm: number, course: number, a: Aircraft): number {
  let k = Math.round(Math.min(a.cruise, Math.max(3000, nm * (a.climb > 1000 ? 105 : 60))) / 1000);
  const east = course < 180;
  if (k % 2 === (east ? 0 : 1)) k--;
  return Math.max(3, k) * 1000;
}

const descentFpm = (a: Aircraft) => (a.climb > 1000 ? 1800 : 500);
/** Hours for a distance: the cruise speed, plus what the slower climb and descent cost. */
export const hours = (nm: number, cruise: number, a: Aircraft) => nm / a.tas + (0.32 * cruise) / a.climb / 60 + (0.25 * cruise) / descentFpm(a) / 60;

export interface Fuel { trip: number; altn: number; reserve: number; total: number }
export function fuel(nm: number, altnNm: number, cruise: number, a: Aircraft): Fuel {
  const burn = (d: number, alt: number) => (d > 0 ? a.burn * hours(d, alt, a) + (a.burn * 0.8 * alt) / a.climb / 60 : 0);
  const trip = burn(nm, cruise), altn = burn(altnNm, Math.min(cruise, 15000)), reserve = a.burn * 0.75;
  return { trip, altn, reserve, total: trip * 1.05 + altn + reserve };
}
export const hhmm = (h: number) => {
  const m = Math.round(h * 60);
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
};
