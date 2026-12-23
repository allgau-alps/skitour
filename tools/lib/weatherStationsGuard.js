'use strict';
/**
 * Overwrite guard for data/weather_stations.json, shared by the two
 * writers (tools/fetch_weather.js for the Bavarian stations and
 * tools/fetch_geosphere.js for the Austrian TAWES stations).
 *
 * The file is shared: each writer must preserve the other source's
 * stations. Historically both ran in parallel and an unparseable file
 * made a writer "start fresh", silently dropping the other source.
 * package.json now serialises the two fetchers, and this guard is the
 * second line of defence: refuse to write (keeping the last-good file
 * untouched, logging loudly, and letting the other source / the rest
 * of the run continue) when
 *   - the existing file exists but is unparseable / not a station list,
 *   - the new list would drop a station belonging to the other source
 *     (or shrink that station's data), or
 *   - the new list shrinks drastically (fewer stations, or under half
 *     the total data points).
 */
const fs = require('fs');

function stationKey(station) {
    if (!station || typeof station !== 'object') return null;
    if (station.id !== undefined && station.id !== null) return String(station.id);
    if (station.name) return String(station.name);
    return null;
}

function dataPointCount(station) {
    return (station && Array.isArray(station.data)) ? station.data.length : 0;
}

/**
 * Parse existing file contents. `raw === null` means the file does not
 * exist yet (first run), which is fine. Anything present but not a
 * station array (or the legacy object-of-stations shape) is corrupt:
 * callers must refuse to overwrite it rather than start fresh.
 */
function parseExistingStations(raw) {
    if (raw === null || raw === undefined) return { ok: true, stations: [] };
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        return { ok: false, stations: [], error: `unparseable JSON: ${e.message}` };
    }
    if (Array.isArray(parsed)) return { ok: true, stations: parsed };
    if (parsed && typeof parsed === 'object') {
        const values = Object.values(parsed);
        if (values.every(v => v && typeof v === 'object')) {
            return { ok: true, stations: values };
        }
    }
    return { ok: false, stations: [], error: 'existing JSON is not a station list' };
}

function loadExistingStations(filePath) {
    if (!fs.existsSync(filePath)) return { ok: true, stations: [] };
    let raw;
    try {
        raw = fs.readFileSync(filePath, 'utf8');
    } catch (e) {
        return { ok: false, stations: [], error: `unreadable: ${e.message}` };
    }
    return parseExistingStations(raw);
}

/**
 * Decide whether `next` may replace `existing` for a writer that owns
 * `ownIds` (its own station ids; every other existing station belongs
 * to the other source and must survive intact).
 * Pure: returns { ok, reasons }.
 */
function checkOverwrite(existing, next, ownIds) {
    const reasons = [];
    const own = new Set((ownIds || []).map(String));

    if (!Array.isArray(next)) {
        return { ok: false, reasons: ['new station list is not an array'] };
    }
    if (existing.length > 0 && next.length === 0) {
        reasons.push(`new list is empty but existing file has ${existing.length} stations`);
    }
    if (next.length < existing.length) {
        reasons.push(`station count would shrink ${existing.length} -> ${next.length}`);
    }

    const nextByKey = new Map();
    for (const station of next) {
        const key = stationKey(station);
        if (key === null) {
            reasons.push('new list contains a station with no id or name');
        } else {
            nextByKey.set(key, station);
        }
    }

    for (const station of existing) {
        const key = stationKey(station);
        if (key === null || own.has(key)) continue;
        const replacement = nextByKey.get(key);
        if (!replacement) {
            reasons.push(`would drop other-source station ${station.name || key} (id ${key})`);
        } else if (dataPointCount(replacement) < dataPointCount(station)) {
            reasons.push(
                `would shrink other-source station ${station.name || key} data ` +
                `${dataPointCount(station)} -> ${dataPointCount(replacement)} points`);
        }
    }

    const existingPoints = existing.reduce((n, s) => n + dataPointCount(s), 0);
    const nextPoints = next.reduce((n, s) => n + dataPointCount(s), 0);
    if (existingPoints > 0 && nextPoints < existingPoints / 2) {
        reasons.push(`total data points would shrink drastically ${existingPoints} -> ${nextPoints}`);
    }

    return { ok: reasons.length === 0, reasons };
}

/**
 * Write `next` to `filePath` only if the guard passes. `existingInfo`
 * is the result of loadExistingStations() taken before fetching.
 * Returns true if written. On refusal the file is left untouched and
 * the refusal is logged loudly; callers continue (non-blocking).
 */
function writeStationsGuarded(filePath, existingInfo, next, ownIds, logger) {
    if (!existingInfo.ok) {
        logger.error(
            `REFUSING to overwrite ${filePath}: existing file is corrupt ` +
            `(${existingInfo.error}). Keeping it untouched for manual repair; ` +
            'not starting fresh and dropping the other source\'s stations.');
        return false;
    }
    const verdict = checkOverwrite(existingInfo.stations, next, ownIds);
    if (!verdict.ok) {
        logger.error(
            `REFUSING to overwrite ${filePath}: ${verdict.reasons.join('; ')}. ` +
            'Keeping last-good file untouched.');
        return false;
    }
    fs.writeFileSync(filePath, JSON.stringify(next, null, 2));
    return true;
}

module.exports = {
    stationKey,
    parseExistingStations,
    loadExistingStations,
    checkOverwrite,
    writeStationsGuarded
};
