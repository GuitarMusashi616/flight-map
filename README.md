<img src="assets/icon.svg" width="64" height="64" alt="">

# Flight Map

**[Open Flight Map](https://guitarmusashi616.github.io/flight-map/)**

A free route planner for sim pilots: real airports, waypoints, airways, SIDs, STARs and approaches from
the MSFS 2020 navigation data. It is a static site with no accounts, keys or server.

    npm install
    npm run dev        # http://localhost:5173
    npm run build      # static site in dist/
    npm test           # route finder and route reader against the real data

For flight simulation only. Never use for real navigation.

## Navigation data

`public/navdata/` is made by `npm run setup-navdata`, which reads a local MSFS 2020 install (read-only;
`--source` or `SIMULATOR_ROOT` for another folder than `/mnt/d/MSFS 2020`). The BGL reader comes from
interactive-3d-msfs2020-flight-tutorial. For full airport names and IATA codes, first save
https://davidmegginson.github.io/ourairports-data/airports.csv as `.cache/ourairports/airports.csv`.

The data is frozen at the sim's AIRAC cycle, and its rights belong to its publishers: check the terms
before you host it publicly.

Simplifications: procedures are drawn as straight lines between their points, missed approaches, holds
and procedure turns are left out, and airways are treated as two-way.

## Outside services (called from the browser)

- Map: OpenFreeMap (OpenStreetMap data)
- Place search: Photon by komoot. The text typed in the map search box is sent there.

## Code

- `scripts/setup-navdata.mjs`: BGL to `public/navdata/` (file formats are described there)
- `src/nav/db.ts`: loads the data, lookups; `router.ts`: A* over the airways and route suggestions;
  `plan.ts`: plan to path and route text; `parse.ts`: route text to plan; `export.ts`: .pln and .fms;
  `perf.ts`: time and fuel estimates
- `src/store.ts`: state and every change to the plan
- `src/map/`: MapLibre map; `src/ui/`: panel and map search
