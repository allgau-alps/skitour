const { log: logger } = require('./lib/utils');
const { fetchJsonWithRetry } = require('./lib/fetcher');
const { WEATHER_STATIONS, PATHS } = require('./lib/config');
const { loadExistingStations, writeStationsGuarded } = require('./lib/weatherStationsGuard');

const OUTPUT_FILE = PATHS.weatherStations;

// Bavarian stations. This file is shared with fetch_geosphere.js
// (Austrian TAWES stations): package.json serialises the two writers
// (fetch:weather:all) and lib/weatherStationsGuard refuses any write
// that would drop the other source's stations. Failures here are
// non-blocking (exit 0, last-good file kept) so the Geosphere fetch
// and the rest of the run still proceed, like mountain weather.
const main = async () => {
    logger.info('Fetching weather station data...');
    try {
        const existingInfo = loadExistingStations(OUTPUT_FILE);
        if (!existingInfo.ok) {
            logger.error(
                `Existing ${OUTPUT_FILE} is corrupt (${existingInfo.error}). ` +
                'REFUSING to overwrite it or start fresh (that would drop the ' +
                'Austrian TAWES stations); keeping it for manual repair and continuing.');
            return;
        }
        const existingData = existingInfo.stations;
        let fetchFailures = 0;

        const results = await Promise.all(WEATHER_STATIONS.map(async (station) => {
            logger.info(`Fetching ${station.name}...`);
            try {
                // Use shared fetchJson with 10s timeout
                const newData = await fetchJsonWithRetry(station.apiUrl, { timeout: 10000 });
                if (!Array.isArray(newData)) {
                    throw new Error(`Unexpected response for ${station.name}: not an array`);
                }

                // Find existing station data to merge with
                const existingStation = existingData.find(s => s.id === station.id) || { data: [] };

                // Merge arrays: create a map of TS -> entry to deduplicate
                const mergedMap = new Map();

                // Add existing data
                (existingStation.data || []).forEach(item => mergedMap.set(item.TS, item));

                // Add/Overwrite with new data
                newData.forEach(item => mergedMap.set(item.TS, item));

                // Convert back to array and sort
                const allData = Array.from(mergedMap.values()).sort((a, b) => new Date(a.TS) - new Date(b.TS));

                // The API returns data in 10-minute intervals. 
                // 6 points/hour * 24 hours * 7 days = 1008 points.
                // Keeping 1100 to ensure we cover full 7 days.
                const recentData = allData.slice(-1100);

                return {
                    ...station,
                    lastUpdated: new Date().toISOString(),
                    data: recentData
                };
            } catch (error) {
                fetchFailures++;
                logger.error(`Failed to fetch ${station.name}:`, error.message);
                // Return existing data if fetch fails
                const existingStation = existingData.find(s => s.id === station.id);
                return existingStation || {
                    ...station,
                    error: error.message,
                    data: []
                };
            }
        }));

        // Merge results into existingData preserving other stations
        const finalStationsMap = new Map();

        // 1. Add all existing stations to map
        existingData.forEach(s => {
            if (s.name) finalStationsMap.set(s.name, s);
        });

        // 2. Overwrite/Add updated Bavarian stations
        results.forEach(r => {
            finalStationsMap.set(r.name, r);
        });

        const outputList = Array.from(finalStationsMap.values());
        const written = writeStationsGuarded(
            OUTPUT_FILE, existingInfo, outputList,
            WEATHER_STATIONS.map(s => s.id), logger);
        if (written) {
            logger.info(`Successfully wrote data to ${OUTPUT_FILE}`);
        }
        if (fetchFailures > 0) {
            logger.error(
                `Bavarian weather: ${fetchFailures}/${WEATHER_STATIONS.length} station ` +
                'fetch(es) failed; last-good data kept for those stations.');
        }

    } catch (error) {
        // Non-blocking: keep last-good file, let Geosphere/other
        // fetchers and the build proceed.
        logger.error('Bavarian weather fetch failed; keeping last-good data and continuing:', error);
    }
};

main();
