'use strict';

/**
 * Mountain-weather report helpers.
 *
 * tools/fetch_weather_report.js scrapes the DWD Regional Weather Advice
 * for the German Alpine region from the Bavarian avalanche service
 * (lawinenwarndienst.bayern.de/webclient/weather-report). That text is
 * the mountain-weather component accompanying the Bavarian bulletin; it
 * is archived in data/weather_archive.json and rendered as
 * archive/weather/<date>.html, linked as "Mountain Weather" from the
 * forecast archive cards. It must never block bulletin updates: on
 * failure the last-good archive is retained and staleness is flagged.
 */

/**
 * Parse the issued timestamp from report HTML.
 * Accepts German "22.12.2026, um 14:00 Uhr" and the older "14.00 Uhr"
 * dot form, plus the English "at 2.00 p.m." variant.
 * Returns a Date (local wall time) or null.
 */
function parseIssuedDate(content) {
    if (!content) return null;
    const german = content.match(/(\d{2})\.(\d{2})\.(\d{4}), um (\d{1,2})[:.](\d{2}) Uhr/);
    if (german) {
        const [, day, month, year, hour, minute] = german;
        return new Date(`${year}-${month}-${day}T${hour.padStart(2, '0')}:${minute}:00`);
    }
    const english = content.match(/(\d{2})\.(\d{2})\.(\d{4}), at (\d{1,2})[:.](\d{2}) (a\.m\.|p\.m\.)/);
    if (english) {
        const [, day, month, year, hourRaw, minute, ampm] = english;
        let hour = parseInt(hourRaw, 10);
        if (ampm === 'p.m.' && hour !== 12) hour += 12;
        if (ampm === 'a.m.' && hour === 12) hour = 0;
        return new Date(`${year}-${month}-${day}T${String(hour).padStart(2, '0')}:${minute}:00`);
    }
    return null;
}

/**
 * Archive target date for a report: issued at/after 14:00 local covers
 * the next bulletin day, otherwise the same day. Returns YYYY-MM-DD
 * using local calendar fields (not UTC, which can shift the day).
 */
function targetDateForIssued(issuedDate) {
    const target = new Date(issuedDate);
    if (target.getHours() >= 14) target.setDate(target.getDate() + 1);
    const y = target.getFullYear();
    const m = String(target.getMonth() + 1).padStart(2, '0');
    const d = String(target.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

/** Latest archive date (YYYY-MM-DD) or null for an empty archive. */
function latestArchiveDate(archive) {
    if (!Array.isArray(archive) || archive.length === 0) return null;
    return archive.map(a => a.date).filter(Boolean).sort().pop() || null;
}

module.exports = { parseIssuedDate, targetDateForIssued, latestArchiveDate };
