const { log: logger } = require('./lib/utils');
const { fetchJsonWithRetry } = require('./lib/fetcher');
const { TAWES_STATIONS, PATHS } = require('./lib/config');
const { loadExistingStations, writeStationsGuarded } = require('./lib/weatherStationsGuard');

const OUTPUT_FILE = PATHS.weatherStations;
const DATASET = 'klima-v2-1h';

// Austrian TAWES stations. This file is shared with fetch_weather.js
// (Bavarian stations): package.json serialises the two writers
// (fetch:weather:all) and lib/weatherStationsGuard refuses any write
// that would drop the other source's stations. Failures here are
// non-blocking (exit 0, last-good file kept), like mountain weather.
const fetchGeosphere = async () => {
    // 1. Load Existing Data. A corrupt existing file is never
    // overwritten / started fresh: that would drop the Bavarian
    // stations. Keep it untouched for manual repair and continue.
    const existingInfo = loadExistingStations(OUTPUT_FILE);
    if (!existingInfo.ok) {
        logger.error(
            `Existing ${OUTPUT_FILE} is corrupt (${existingInfo.error}). ` +
            'REFUSING to overwrite it or start fresh (that would drop the ' +
            'Bavarian stations); keeping it for manual repair and continuing.');
        return;
    }
    const existingStations = existingInfo.stations;
    // Snapshot before in-place updates, for the overwrite guard.
    const existingSnapshot = existingStations.slice();

    // 2. Build TAWES Request
    const now = new Date();
    // Fetch last 7 days to match previous logic
    const START_DATE = new Date(now.getTime() - (7 * 24 * 60 * 60 * 1000)).toISOString();

    const urlParams = new URLSearchParams();
    urlParams.append('start', START_DATE);
    urlParams.append('end', now.toISOString());
    urlParams.append('output_format', 'geojson');
    // Add multiple station IDs
    TAWES_STATIONS.forEach(s => urlParams.append('station_ids', s.id));

    const PARAMS = 'tl,rr,sh,dd,ff,ffx';
    PARAMS.split(',').forEach(p => urlParams.append('parameters', p));

    const URL = `https://dataset.api.hub.geosphere.at/v1/station/historical/${DATASET}?${urlParams.toString()}`;
    logger.info(`Fetching Austrian Weather Data from ${URL}...`);

    try {
        const response = await fetchJsonWithRetry(URL, {
            timeout: 20000,
            maxRetries: 3,
            initialDelay: 1000,
            backoffMultiplier: 2
        });

        // 3. Process Response
        if (!response.features || !response.timestamps) {
            logger.error('Invalid Geosphere response format; keeping last-good data.');
            return;
        }
        let updatedStations = 0;

        const timestamps = response.timestamps.map(ts => new Date(ts).toISOString());

        for (const feature of response.features) {
            const stationId = feature.properties.station;
            // Config IDs match response IDs? Config has simple string '11012', response likely same
            const meta = TAWES_STATIONS.find(s => String(s.id) === String(stationId));
            if (!meta) continue;

            const params = feature.properties.parameters;

            // Transform to our format: { TS, HS, TL, ff, ... }
            const dataPoints = [];
            for (let i = 0; i < timestamps.length; i++) {
                const tl = params.tl && params.tl.data[i] !== null ? params.tl.data[i] : null;
                const hs = params.sh && params.sh.data[i] !== null ? params.sh.data[i] : null;
                const rr = params.rr ? params.rr.data[i] : null;
                const ff = params.ff ? params.ff.data[i] : null;
                const dd = params.dd ? params.dd.data[i] : null;

                if (tl !== null || hs !== null || rr !== null || ff !== null) {
                    dataPoints.push({
                        TS: timestamps[i],
                        TL: tl,
                        HS: hs,
                        RR: rr,
                        ff: ff,
                        dd: dd
                    });
                }
            }

            // Merge with existing
            const existingStation = existingStations.find(s => String(s.id) === `AT-${stationId}`);
            const mergedData = new Map();

            if (existingStation && existingStation.data) {
                existingStation.data.forEach(d => mergedData.set(d.TS, d));
            }

            dataPoints.forEach(d => mergedData.set(d.TS, d));

            // Sort and Limit
            const allData = Array.from(mergedData.values()).sort((a, b) => new Date(a.TS).getTime() - new Date(b.TS).getTime());
            const recentData = allData.slice(-1100);

            // Update/Create Station Entry
            const index = existingStations.findIndex(s => String(s.id) === `AT-${stationId}`);
            const newEntry = {
                name: `${meta.name} (TAWES)`,
                id: `AT-${stationId}`,
                source: 'Geosphere Austria',
                lat: meta.lat,
                lon: meta.lon,
                elevation: meta.elevation,
                lastUpdated: new Date().toISOString(),
                data: recentData
            };

            if (index >= 0) {
                existingStations[index] = newEntry;
            } else {
                existingStations.push(newEntry);
            }
            updatedStations++;
        }

        if (updatedStations === 0) {
            logger.error(
                'Geosphere response contained no recognised TAWES stations; ' +
                'keeping last-good data untouched.');
            return;
        }
        const written = writeStationsGuarded(
            OUTPUT_FILE, { ok: true, stations: existingSnapshot }, existingStations,
            TAWES_STATIONS.map(s => `AT-${s.id}`), logger);
        if (written) {
            logger.info(`Updated ${updatedStations} Austrian stations.`);
        }

    } catch (e) {
        logger.error('Failed to fetch Geosphere data; keeping last-good data and continuing:', e.message);
    }
};

fetchGeosphere();
