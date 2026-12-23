'use strict';

/**
 * Season backfill planning (pure logic, no I/O).
 *
 * The daily fetch normally only asks for today (plus tomorrow on evening
 * runs), so any day the workflow did not run — a disabled schedule, a
 * broken fetcher, a late season restart — leaves a permanent hole in the
 * forecast archive. This module works out which past source-days of the
 * current season are missing so fetch_daily.js can heal them on the next
 * run, oldest first, capped per run.
 *
 * Bounds, per source:
 * - Earliest: the source's configured season-start date (config.js
 *   BACKFILL.seasonStartBySource), when that date belongs to the current
 *   Jul–Jun season. Update those dates each autumn when each service
 *   publishes its first bulletin.
 * - If the configured start is stale (previous season, i.e. nobody updated
 *   it), fall back to a rolling lookback window instead of trying to
 *   backfill a whole year: max(1 Jul of the current season, today -
 *   staleConfigLookbackDays). The archive builder's season convention is
 *   Jul–Dec = season starting that year, Jan–Jun = season started the
 *   previous year, and the same convention is used here, so a season
 *   rollover never reaches back into the previous season.
 * - Latest: yesterday. Today/tomorrow are the normal fetch path's job.
 *
 * A source-day counts as present only when the caller says it is complete
 * (bulletin cache present and every expected micro-region PDF on disk).
 * Days a service published no bulletin (HTTP 404) are logged by the caller
 * and simply remain "missing" by this check; they are retried on later
 * runs within the cap. That is deliberate: a 404 can also mean "not
 * published yet" for very recent dates, and the retry cost is one small
 * JSON request. Season-start bounds keep pre-season 404s out entirely.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function parseDateUTC(dateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
    if (!m) return null;
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return Number.isNaN(d.getTime()) ? null : d;
}

function formatDateUTC(date) {
    const y = date.getUTCFullYear();
    const m = String(date.getUTCMonth() + 1).padStart(2, '0');
    const d = String(date.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function addDays(dateStr, days) {
    const d = parseDateUTC(dateStr);
    if (!d) return null;
    return formatDateUTC(new Date(d.getTime() + days * DAY_MS));
}

/** Season start year for a date: Jul–Dec -> that year, Jan–Jun -> previous. */
function seasonStartYear(dateStr) {
    const d = parseDateUTC(dateStr);
    if (!d) return null;
    return d.getUTCMonth() >= 6 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
}

/**
 * Earliest date (YYYY-MM-DD) backfill may fetch for one source, or null
 * when there is nothing to consider (e.g. configured start is in future).
 */
function earliestBackfillDate(sourceName, todayStr, backfillConfig) {
    const cfg = backfillConfig || {};
    const configured = (cfg.seasonStartBySource || {})[sourceName];
    const lookbackDays = Number.isFinite(cfg.staleConfigLookbackDays)
        ? cfg.staleConfigLookbackDays : 62;

    if (configured && parseDateUTC(configured)
        && seasonStartYear(configured) === seasonStartYear(todayStr)) {
        return configured > todayStr ? null : configured;
    }

    // Stale or missing config: bounded rolling window inside this season.
    const seasonFloor = `${seasonStartYear(todayStr)}-07-01`;
    const windowStart = addDays(todayStr, -lookbackDays);
    return windowStart > seasonFloor ? windowStart : seasonFloor;
}

/**
 * Plan missing source-days.
 *
 * @param {object} args
 * @param {string[]} args.sourceNames
 * @param {string} args.todayStr YYYY-MM-DD (local bulletin day)
 * @param {object} args.backfillConfig config.js BACKFILL
 * @param {(sourceName: string, dateStr: string) => boolean} args.isComplete
 * @returns {{plan: Array<{sourceName: string, dateStr: string}>,
 *            missingTotal: number, remainingAfterCap: number}}
 *   plan is oldest-first (date, then source order) and capped at
 *   backfillConfig.maxSourceDaysPerRun.
 */
function planBackfill({ sourceNames, todayStr, backfillConfig, isComplete }) {
    const cfg = backfillConfig || {};
    const cap = Number.isFinite(cfg.maxSourceDaysPerRun)
        ? cfg.maxSourceDaysPerRun : 80;
    const yesterday = addDays(todayStr, -1);
    const missing = [];

    for (const sourceName of sourceNames) {
        const earliest = earliestBackfillDate(sourceName, todayStr, cfg);
        if (!earliest || earliest > yesterday) continue;
        for (let d = earliest; d <= yesterday; d = addDays(d, 1)) {
            if (!isComplete(sourceName, d)) {
                missing.push({ sourceName, dateStr: d });
            }
        }
    }

    const order = new Map(sourceNames.map((n, i) => [n, i]));
    missing.sort((a, b) => (a.dateStr < b.dateStr ? -1
        : a.dateStr > b.dateStr ? 1
            : order.get(a.sourceName) - order.get(b.sourceName)));

    return {
        plan: missing.slice(0, cap),
        missingTotal: missing.length,
        remainingAfterCap: Math.max(0, missing.length - cap)
    };
}

/**
 * Completeness of one source-day from what is on disk.
 * expectedSlugs: micro-region slugs the cached bulletin covers (empty when
 * the bulletin covers none of ours — then nothing is expected).
 */
function isSourceDayComplete({ cacheExists, cacheParses, expectedSlugs, pdfExists }) {
    if (!cacheExists || !cacheParses) return false;
    return (expectedSlugs || []).every(slug => pdfExists(slug));
}

module.exports = {
    parseDateUTC,
    formatDateUTC,
    addDays,
    seasonStartYear,
    earliestBackfillDate,
    planBackfill,
    isSourceDayComplete
};
