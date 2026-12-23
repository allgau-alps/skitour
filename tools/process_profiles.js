const fs = require('fs');
const path = require('path');
const { log: logger, getDistance } = require('./lib/utils');
const { fetchJsonWithRetry } = require('./lib/fetcher');
const {
    STRICT_MICRO_REGIONS,
    seasonYearFor,
    mapProfile,
    mergeRecentProfiles,
    parseLocalNaive
} = require('./lib/avalancheReport');

/**
 * Snow profiles — avalanche.report profiles export (LAWIS successor).
 *
 *   GET https://avalanche.report/profiles-app/api/profiles/export
 *       ?format=json&regions=AT-07,AT-08,DE-BY&dateFrom=...&dateTo=...
 *
 * format=json returns summaries (id, dateTime UTC, coords, regionId
 * micro-region, location, elevation, aspect letter, snowHeight,
 * ectScore/rbScore/kbtScore, stability, slopeAngleDeg). The documented
 * format is a ZIP of CAAML XML; if JSON disappears, that is the
 * fallback. There is no ready-made profile graphic endpoint, so
 * profile pages link out to lawinen.report/profiles.
 *
 * Preservation: recent_profiles.json union-merges (see
 * lib/avalancheReport.js). Legacy LAWIS and incident-linked profiles
 * are kept; new profiles are added only for the strict four
 * micro-regions inside the 21-day recent window. Incident
 * linked_profiles are unioned, never cleared. Any failure keeps
 * last-good data and exits 0 — profiles must never block forecasts.
 */

const INCIDENTS_FILE = path.join(__dirname, '../data/incidents.json');
const RECENT_PROFILES_FILE = path.join(__dirname, '../data/recent_profiles.json');
const MATCH_DIST_KM = 1.0;
const MATCH_TIME_DAYS = 2;
const RECENT_WINDOW_DAYS = 21;

function loadJson(file, fallback) {
    if (!fs.existsSync(file)) return fallback;
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        logger.warn(`Could not parse ${file}; keeping it untouched.`);
        return null;
    }
}

(async () => {
    logger.info('--- Processing Snow Profiles (avalanche.report) ---');

    const incidents = loadJson(INCIDENTS_FILE, []);
    const localRecent = loadJson(RECENT_PROFILES_FILE, []);
    if (incidents === null || localRecent === null) return;
    logger.info(`Loaded ${incidents.length} incidents, ${localRecent.length} local recent profiles.`);

    // Export window: previous season start covers incident matching for
    // last season's incidents plus the recent window, without pulling
    // the full multi-year history every run.
    const now = new Date();
    const fromYear = seasonYearFor(now) - 1;
    const dateFrom = `${fromYear}-09-01`;
    const dateTo = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const url = 'https://avalanche.report/profiles-app/api/profiles/export' +
        `?format=json&regions=AT-07,AT-08,DE-BY&dateFrom=${dateFrom}&dateTo=${dateTo}`;

    let fetched;
    try {
        fetched = await fetchJsonWithRetry(url);
        if (!Array.isArray(fetched)) throw new Error('Profiles export is not an array');
    } catch (e) {
        logger.warn(`Profiles export failed (${e.message}); keeping last-good profiles, continuing.`);
        return;
    }
    logger.info(`Fetched ${fetched.length} profile summaries (${dateFrom} to ${dateTo}).`);
    if (fetched.length === 0 && localRecent.length > 0) {
        logger.warn('Profiles export returned empty; keeping last-good recent_profiles.json untouched.');
        return;
    }

    const linkedIds = [];
    for (const inc of incidents) {
        for (const lp of inc.linked_profiles || []) linkedIds.push(lp.id);
    }

    const { profiles: recentProfiles, stats } = mergeRecentProfiles(localRecent, fetched, {
        now,
        windowDays: RECENT_WINDOW_DAYS,
        linkedIds
    });
    logger.info(`Recent profiles merge: ${stats.added} added, ${stats.matched} matched, ${stats.preserved} preserved beyond window, ${stats.agedOut} aged out.`);

    // Incident matching: union only. Existing linked_profiles (with
    // their downloaded LAWIS graphics) are never cleared; fetched
    // strict-micro-region profiles within 1 km / 48 h are added.
    const mapped = fetched.map(mapProfile)
        .filter(p => STRICT_MICRO_REGIONS.includes(p.avalancheRegion) && p.datum);
    let matchedIncidents = 0;
    for (const inc of incidents) {
        if (!Array.isArray(inc.linked_profiles)) inc.linked_profiles = [];
        const have = new Set(inc.linked_profiles.map(lp => String(lp.id)));
        const iTime = parseLocalNaive(inc.date);
        if (isNaN(iTime) || typeof inc.lat !== 'number' || typeof inc.lon !== 'number') continue;
        for (const p of mapped) {
            if (have.has(String(p.id))) continue;
            if (p.legacy_id != null && have.has(String(p.legacy_id))) continue;
            const timeDiffDays = Math.abs(iTime - parseLocalNaive(p.datum)) / 86400000;
            if (timeDiffDays > MATCH_TIME_DAYS) continue;
            const dist = getDistance(inc.lat, inc.lon, p.latitude, p.longitude);
            if (dist > MATCH_DIST_KM) continue;
            inc.linked_profiles.push({
                id: p.id,
                date: p.datum,
                dist_km: dist.toFixed(3),
                elevation: p.elevation,
                aspect: p.aspect,
                latitude: p.latitude,
                longitude: p.longitude,
                location: p.location,
                ort: p.ort,
                seehoehe: p.seehoehe,
                slope: p.slope,
                neigung: p.neigung,
                hangneigung: p.hangneigung,
                exposition: p.exposition,
                exposition_id: p.exposition_id,
                ectScore: p.ectScore,
                stability: p.stability,
                avalancheRegion: p.avalancheRegion,
                external_url: p.external_url,
                url: p.external_url,
                local_path: null
            });
            have.add(String(p.id));
        }
        if (inc.linked_profiles.length > 0) {
            matchedIncidents++;
            inc.linked_profiles.sort((a, b) => parseFloat(a.dist_km) - parseFloat(b.dist_km));
        }
    }
    logger.info(`Incidents with linked profiles: ${matchedIncidents}.`);

    fs.writeFileSync(INCIDENTS_FILE, JSON.stringify(incidents, null, 2));
    fs.writeFileSync(RECENT_PROFILES_FILE, JSON.stringify(recentProfiles, null, 2));
    logger.info(`Saved ${incidents.length} incidents and ${recentProfiles.length} recent profiles.`);
})().catch(e => {
    logger.warn(`Profiles processing failed (${e.message}); keeping last-good data, continuing.`);
    process.exit(0);
});
