const fs = require('fs');
const path = require('path');
const { fetchJsonWithRetry } = require('./lib/fetcher');
const { translateText } = require('./lib/translator');
const { log } = require('./lib/utils');
const { validateEnv } = require('./lib/validateEnv');
const {
    INCIDENT_HOSTS,
    REGION_SLUG,
    seasonYearFor,
    mergeIncidents,
    assertIncidentSuperset
} = require('./lib/avalancheReport');

/**
 * Incidents fetcher — avalanche.report API (LAWIS successor).
 *
 * LAWIS ended its lifecycle; its v2_3 API is a frozen 2025 snapshot and
 * rebuilding from it deleted the 2025/26 incidents on 23 Dec 2026.
 * Incidents now come from each warning service's host:
 *   AT-07  https://avalanche.report/api/incidents?region=AT-07&seasonYear=YYYY
 *   AT-08  https://at-08.lawinen-warnung.eu/api/incidents?...
 *   DE-BY  https://de-by.lawinen-warnung.eu/api/incidents?...
 * (plain GET, no sign-in; seasonYear = season start year).
 *
 * Preservation rule: local incidents are never dropped. Fetched records
 * union-merge into data/incidents.json (see lib/avalancheReport.js);
 * new records are added only for the strict four micro-regions
 * (AT-07-01, AT-08-01, DE-BY-11, DE-BY-12). Any host failure keeps
 * last-good data and exits 0 — this chain must never block forecast
 * updates or delete incident info.
 *
 * Filename kept so package.json scripts and workflow stay unchanged.
 */

const OUTPUT_FILE = path.join(__dirname, '../data/incidents.json');

function loadLocalIncidents() {
    if (!fs.existsSync(OUTPUT_FILE)) return [];
    try {
        const data = JSON.parse(fs.readFileSync(OUTPUT_FILE, 'utf8'));
        return Array.isArray(data) ? data : [];
    } catch (e) {
        log.warn(`Could not parse ${OUTPUT_FILE}; refusing to overwrite it.`);
        return null;
    }
}

async function fetchHostIncidents(host, region, seasonYear) {
    const url = `${host}/api/incidents?region=${region}&seasonYear=${seasonYear}`;
    const data = await fetchJsonWithRetry(url);
    if (!Array.isArray(data)) throw new Error(`Incidents response from ${host} is not an array`);
    return data;
}

async function ensurePdfLink(inc) {
    const { PATHS } = require('./lib/config');
    const DAILY_PDF_DIR = PATHS.pdfs;
    const INCIDENT_PDF_DIR = PATHS.incidentBulletins;

    const dateStr = inc.date || (inc.details && inc.details.date);
    if (!dateStr) return;
    const iDate = dateStr.split(' ')[0].split('T')[0];

    let primarySlug = REGION_SLUG[inc.avalancheRegion] || 'allgau-alps-central';
    if (!inc.avalancheRegion) {
        if (inc.regionId === 2) primarySlug = 'allgau-alps-west';
        else if (inc.regionId === 1) primarySlug = 'allgau-alps-east';
        if (inc.subregionId === 158 || inc.subregionId === 82) primarySlug = 'allgau-alps-west';
    }

    const allSlugs = ['allgau-alps-central', 'allgau-alps-west', 'allgau-alps-east', 'allgau-prealps'];
    const slugs = [primarySlug, ...allSlugs.filter(s => s !== primarySlug)];

    const dateObj = new Date(iDate);
    if (isNaN(dateObj.getTime())) return;
    const ym = iDate.slice(0, 7);

    let foundPath = null;
    for (const slug of slugs) {
        const checkPath = path.join(INCIDENT_PDF_DIR, slug, ym, `${iDate}.pdf`);
        if (fs.existsSync(checkPath)) {
            foundPath = `incident_bulletins/${slug}/${ym}/${iDate}.pdf`;
            break;
        }
    }
    if (!foundPath) {
        for (const slug of slugs) {
            const checkPath = path.join(DAILY_PDF_DIR, slug, `${iDate}.pdf`);
            if (fs.existsSync(checkPath)) {
                const targetAbsPath = path.join(INCIDENT_PDF_DIR, slug, ym, `${iDate}.pdf`);
                try {
                    fs.mkdirSync(path.dirname(targetAbsPath), { recursive: true });
                    fs.copyFileSync(checkPath, targetAbsPath);
                    foundPath = `incident_bulletins/${slug}/${ym}/${iDate}.pdf`;
                } catch (e) { /* ignore */ }
                break;
            }
        }
    }
    if (foundPath) inc.pdf_path = foundPath;
}

(async () => {
    validateEnv({ required: [], optional: ['GCP_TRANSLATE_KEY', 'GOOGLE_TRANSLATE_KEY'] });

    const local = loadLocalIncidents();
    if (local === null) {
        log.warn('Keeping existing incidents file untouched.');
        return;
    }
    log.info(`Loaded ${local.length} local incidents (preservation guard: none may be dropped).`);

    const currentSeason = seasonYearFor(new Date());
    const seasons = [currentSeason - 1, currentSeason];
    const fetched = [];
    let failures = 0;

    for (const { region, host } of INCIDENT_HOSTS) {
        for (const seasonYear of seasons) {
            try {
                const rows = await fetchHostIncidents(host, region, seasonYear);
                log.info(`${region} ${seasonYear}/${String(seasonYear + 1).slice(2)}: ${rows.length} incidents from ${host}`);
                fetched.push(...rows);
            } catch (e) {
                failures++;
                log.warn(`Incidents fetch failed for ${region} season ${seasonYear} (${e.message}); keeping local data for that source.`);
            }
        }
    }

    if (fetched.length === 0) {
        log.warn('No incidents fetched from any host; keeping last-good incidents.json untouched.');
        return;
    }

    const { incidents, stats } = mergeIncidents(local, fetched);
    log.info(`Merge: ${stats.matched} matched/enriched, ${stats.added} new strict-micro-region, ${stats.skippedOutOfArea} out-of-area skipped, ${failures} host/season failures.`);

    for (const inc of incidents) {
        const d = inc.details || {};
        if (d.comments && !d.comments_en) {
            try {
                const en = await translateText(d.comments);
                if (en) d.comments_en = en;
            } catch (e) {
                log.warn(`Translation failed for incident ${inc.id}: ${e.message}`);
            }
        }
        await ensurePdfLink(inc);
    }

    assertIncidentSuperset(local, incidents);
    fs.writeFileSync(OUTPUT_FILE, JSON.stringify(incidents, null, 2));
    log.info(`Saved ${incidents.length} incidents (was ${local.length}) to ${OUTPUT_FILE}`);
})().catch(e => {
    // Isolation: incidents must never block forecast updates.
    log.warn(`Incidents fetch failed (${e.message}); keeping last-good data, continuing.`);
    process.exit(0);
});
