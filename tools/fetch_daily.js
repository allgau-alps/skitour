const fs = require('fs');
const path = require('path');
const { fetchJsonWithRetry } = require('./lib/fetcher');
const { processBulletinForPdfs } = require('./pdf_fetcher');
const { formatDate, log } = require('./lib/utils');
const { SOURCES, PATHS, BACKFILL, REGION_PDF_MAP } = require('./lib/config');
const { planBackfill, isSourceDayComplete } = require('./lib/backfill');

// Determine target date
// Default: Today
// Override: CLI argument (YYYY-MM-DD)
let targetDate = new Date();
if (process.argv[2]) {
    targetDate = new Date(process.argv[2]);
}

// Helper for Cache Directory
const CACHE_DIR = PATHS.bulletinCache;
if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });

// Stats tracking
const stats = { fetched: 0, cached: 0, pdfsNew: 0, pdfsUpdated: 0, errors: 0, noBulletin: 0 };
// Backfill failures are tracked separately: they are logged loudly and
// retried next run, but must not fail this run — a failed fetch step
// skips build/commit in the workflow, which would discard every
// backfilled day already fetched in this run.
const backfillStats = { planned: 0, missingTotal: 0, remainingAfterCap: 0, errors: 0 };

// Helper to fetch and process a single source
/**
 * Fetches JSON metadata for a source and triggers PDF processing.
 * 
 * @param {object} source - Source configuration object from config.js
 * @param {string} source.name - Unique identifier (e.g. 'DE-BY')
 * @param {function} source.url - Function returning API URL: (date) => string
 * @param {string} source.type - 'lawinen-warnung' or 'avalanche-report'
 * @param {string} dateStr - Date string in YYYY-MM-DD format
 * @returns {Promise<boolean>} True if successful, false otherwise
 */
async function fetchAndProcess(source, dateStr, opts = {}) {
    const errorStats = opts.backfill ? backfillStats : stats;
    const url = source.url(dateStr);
    const cacheFile = path.join(CACHE_DIR, `${source.name}_${dateStr}.json`);

    log.info(`Fetching ${source.name}...`);

    try {
        const data = await fetchJsonWithRetry(url);
        // Normalize for comparison (and saving)
        // Using stringify ensures consistent formatting in cache
        const contentStr = JSON.stringify(data);

        let isNew = true;
        if (fs.existsSync(cacheFile)) {
            const cacheStr = fs.readFileSync(cacheFile, 'utf-8');
            // Compare strings. This might trigger one update if cache was raw formatted, 
            // but effectively self-heals the cache format.
            if (contentStr === cacheStr) {
                log.info(`${source.name}: No changes (cached)`);
                stats.cached++;
                isNew = false;
            }
        }

        if (isNew) {
            stats.fetched++;
            // Update Cache
            fs.writeFileSync(cacheFile, contentStr); // Save the normalized string
            log.info(`${source.name}: Updated cache`);
        }

        // Always process PDFs (even if JSON cached) to retry missing/failed downloads
        const bulletins = Array.isArray(data) ? data : data.bulletins;
        if (bulletins) {
            for (const bulletin of bulletins) {
                const result = await processBulletinForPdfs(bulletin, dateStr, source.type);
                if (result && result.status === 'new') stats.pdfsNew++;
                if (result && result.status === 'updated') stats.pdfsUpdated++;
                // PDF failures must fail the run, not pass silently.
                if (result && result.errors > 0) errorStats.errors += result.errors;
            }
        }

        return true;

    } catch (e) {
        // A 404 bulletin JSON means that service published no bulletin
        // for this date (season not started / already ended, or an
        // evening run asking for tomorrow before publication). That is
        // a normal state, not a failure: log it and carry on so the
        // other sources still fetch, build and commit. This asymmetry
        // is what stopped updates in April 2026 (AT-08 ended 21 Apr,
        // its JSON 404'd, and every run failed before build/commit).
        // Every other failure stays loud and fails the run.
        if (e && e.statusCode === 404) {
            log.warn(`${source.name}: no bulletin for ${dateStr} (HTTP 404) - skipping source`);
            stats.noBulletin++;
            return true;
        }
        log.error(`${source.name} processing failed${opts.backfill ? ' (backfill; will retry next run)' : ''}`, e);
        errorStats.errors++;
        return false;
    }
}


/**
 * Is a past source-day fully archived? Complete means the bulletin JSON
 * is cached and every micro-region PDF that bulletin covers is on disk
 * at data/pdfs/<slug>/<date>.pdf (the builder copies from there into
 * archive/<slug>/<month>/). A cached bulletin covering none of our
 * micro-regions expects no PDF and counts as complete.
 */
function isArchived(sourceName, dateStr) {
    const cacheFile = path.join(CACHE_DIR, `${sourceName}_${dateStr}.json`);
    const cacheExists = fs.existsSync(cacheFile);
    let cacheParses = false;
    let expectedSlugs = [];
    if (cacheExists) {
        try {
            const data = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
            cacheParses = true;
            const bulletins = Array.isArray(data) ? data : data.bulletins;
            for (const bulletin of bulletins || []) {
                for (const r of bulletin.regions || []) {
                    const slug = REGION_PDF_MAP[typeof r === 'string' ? r : r.regionID];
                    if (slug && !expectedSlugs.includes(slug)) expectedSlugs.push(slug);
                }
            }
        } catch (e) {
            log.warn(`${sourceName} ${dateStr}: cached bulletin JSON unreadable (${e.message}); will refetch`);
        }
    }
    return isSourceDayComplete({
        cacheExists,
        cacheParses,
        expectedSlugs,
        pdfExists: slug => fs.existsSync(path.join(PATHS.pdfs, slug, `${dateStr}.pdf`))
    });
}

/**
 * Heal missing source-days from this season (see lib/backfill.js).
 * Runs after the normal today/tomorrow fetch so fresh bulletins always
 * take priority. Oldest first, capped per run; 404 days log as
 * no-bulletin and stay eligible for retry; other failures are logged
 * loudly, counted in backfillStats, and retried next run without
 * failing this run (so already-fetched days still build and commit).
 */
async function runBackfill(todayStr) {
    const { plan, missingTotal, remainingAfterCap } = planBackfill({
        sourceNames: SOURCES.map(s => s.name),
        todayStr,
        backfillConfig: BACKFILL,
        isComplete: isArchived
    });
    backfillStats.planned = plan.length;
    backfillStats.missingTotal = missingTotal;
    backfillStats.remainingAfterCap = remainingAfterCap;

    if (missingTotal === 0) {
        log.info('Backfill: no missing source-days this season.');
        return;
    }
    log.info(`Backfill: ${missingTotal} missing source-day(s) this season; fetching ${plan.length} oldest-first this run`
        + (remainingAfterCap > 0 ? ` (${remainingAfterCap} remain for later runs)` : '') + '.');

    // Group by date; sources in parallel per date, dates sequential.
    const byDate = new Map();
    for (const item of plan) {
        if (!byDate.has(item.dateStr)) byDate.set(item.dateStr, []);
        byDate.get(item.dateStr).push(item.sourceName);
    }
    for (const [dateStr, sourceNames] of byDate) {
        log.info(`=== Backfill: ${dateStr} (${sourceNames.join(', ')}) ===`);
        await Promise.all(sourceNames.map(name =>
            fetchAndProcess(SOURCES.find(s => s.name === name), dateStr, { backfill: true })));
    }
}

(async () => {
    const dates = [targetDate];

    // If running automatically (no CLI arg) and it is evening (UTC Hour >= 15)
    // Include tomorrow's bulletin
    if (!process.argv[2]) {
        const utcHour = new Date().getUTCHours();
        if (utcHour >= 15) {
            const tomorrow = new Date(targetDate);
            tomorrow.setDate(tomorrow.getDate() + 1);
            dates.push(tomorrow);
            log.info(`Evening run (UTC ${utcHour}:00). Including tomorrow.`);
        }
    }

    for (const date of dates) {
        const dStr = formatDate(date);
        log.info(`=== Processing: ${dStr} ===`);

        // Parallel fetch all sources for this date
        await Promise.all(SOURCES.map(source => fetchAndProcess(source, dStr)));
    }

    // Self-heal missing season days on automatic runs only; an explicit
    // CLI date stays a single-date fetch exactly as before.
    if (!process.argv[2]) {
        await runBackfill(formatDate(targetDate));
    }

    // Summary
    log.info(`--- Summary ---`);
    log.info(`Sources fetched: ${stats.fetched}, cached: ${stats.cached}`);
    log.info(`PDFs new: ${stats.pdfsNew}, updated: ${stats.pdfsUpdated}`);
    if (stats.noBulletin > 0) log.warn(`No bulletin (404, skipped): ${stats.noBulletin}`);
    if (backfillStats.missingTotal > 0) {
        log.info(`Backfill: planned ${backfillStats.planned} of ${backfillStats.missingTotal} missing source-day(s)`
            + (backfillStats.remainingAfterCap > 0 ? `, ${backfillStats.remainingAfterCap} remain for later runs` : ''));
    }
    if (backfillStats.errors > 0) {
        log.error(`Backfill errors: ${backfillStats.errors} (logged above; those days retry next run, fetched days still commit)`);
    }
    if (stats.errors > 0) log.warn(`Errors: ${stats.errors}`);

    process.exit(stats.errors > 0 ? 1 : 0);
})();
