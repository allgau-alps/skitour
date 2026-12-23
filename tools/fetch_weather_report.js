const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');
require('dotenv').config();
const { log } = require('./lib/utils');
const { translateText } = require('./lib/translator');
const { parseIssuedDate, targetDateForIssued, latestArchiveDate } = require('./lib/mountainWeather');

const OUTPUT_FILE = path.join(__dirname, '../data/weather_archive.json');
const STATUS_FILE = path.join(__dirname, '../data/weather_report_status.json');

/**
 * Mountain weather (DWD Regional Weather Advice for the German Alps,
 * scraped from the Bavarian avalanche service) feeds the "Mountain
 * Weather" pages linked from forecast archive cards. It is valuable
 * context alongside the bulletin, but it must never block bulletin
 * updates: on failure the last-good archive is retained untouched,
 * staleness is flagged in data/weather_report_status.json and the
 * logs, and the script exits 0. Forecast cards simply have no
 * Mountain Weather link for days with no report.
 */
function writeStatus(status) {
    try {
        let existing = null;
        if (fs.existsSync(STATUS_FILE)) {
            try { existing = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8')); } catch (e) { /* rewrite below */ }
        }
        // Avoid churn: only write on status/date change, not every run.
        if (existing && existing.status === status.status &&
            existing.latestReportDate === status.latestReportDate) return;
        fs.writeFileSync(STATUS_FILE, JSON.stringify(status, null, 2));
    } catch (e) {
        log.warn(`Could not write weather report status: ${e.message}`);
    }
}

function loadArchive() {
    if (!fs.existsSync(OUTPUT_FILE)) return [];
    try {
        const data = JSON.parse(fs.readFileSync(OUTPUT_FILE, 'utf8'));
        return Array.isArray(data) ? data : [];
    } catch (e) {
        log.warn('Failed to parse existing weather archive; treating as empty for status only');
        return [];
    }
}

// --- Fetching Logic ---

const main = async () => {
    const maxRetries = 3;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        let browser = null;

        try {
            log.info(`Fetching LWD Bayern Weather Report via Puppeteer (attempt ${attempt}/${maxRetries})...`);

            // Launch Puppeteer with improved CI stability settings
            browser = await puppeteer.launch({
                headless: true,
                args: [
                    '--no-sandbox',
                    '--disable-setuid-sandbox',
                    '--disable-dev-shm-usage',
                    '--disable-gpu',
                    '--disable-software-rasterizer',
                    '--single-process'
                ]
            });

            const page = await browser.newPage();

            // Set a reasonable viewport
            await page.setViewport({ width: 1280, height: 720 });

            // Set default timeout for all operations
            await page.setDefaultTimeout(30000);

            // Navigate with increased timeout and retry on detachment
            const url = 'https://lawinenwarndienst.bayern.de/webclient/weather-report';
            let navigationSuccess = false;

            for (let navAttempt = 1; navAttempt <= 2; navAttempt++) {
                try {
                    await page.goto(url, {
                        waitUntil: 'networkidle0',
                        timeout: 90000
                    });
                    navigationSuccess = true;
                    break;
                } catch (navError) {
                    if (navError.message.includes('detached') && navAttempt === 1) {
                        log.warn('Frame detached during navigation, retrying in 5s...');
                        await new Promise(r => setTimeout(r, 5000));
                    } else {
                        throw navError;
                    }
                }
            }

            if (!navigationSuccess) {
                throw new Error('Failed to navigate after frame detachment retry');
            }

            // Wait for the content to appear with reasonable timeout
            const selector = '.panel-body.weather-report.lwdb-p';
            try {
                await page.waitForSelector(selector, { timeout: 15000 });
            } catch (e) {
                log.warn('Specific weather report selector not found, trying fallback...');
                // Wait a bit longer for alternative rendering
                await new Promise(r => setTimeout(r, 5000));
            }

            // Extract HTML content
            const content = await page.evaluate(() => {
                const el = document.querySelector('.panel-body.weather-report.lwdb-p') ||
                          document.querySelector('.weather-report') ||
                          document.querySelector('.panel-body');
                return el ? el.outerHTML : null;
            });

            if (!content) {
                log.error('No weather report content found after navigation');
                await browser.close();
                // Continue to next retry instead of returning
                throw new Error('Empty content retrieved');
            }

            // Extract Date for Archiving. Source now writes
            // "22.12.2026, um 14:00 Uhr" (colon); older reports used
            // "14.00 Uhr". parseIssuedDate accepts both. If the date
            // cannot be parsed, fail this attempt rather than archive
            // a wrong-dated report: last-good data stays in place.
            const issuedDate = parseIssuedDate(content);
            if (!issuedDate) {
                throw new Error('Could not parse issued date from weather report content');
            }
            log.info(`Report Issued: ${issuedDate.toLocaleString()}`);
            const targetDateStr = targetDateForIssued(issuedDate);
            log.info(`Target Date for Archive: ${targetDateStr}`);

            // Translate with fallback
            log.info('Translating content...');
            let translatedHtml;
            try {
                translatedHtml = await translateText(content, { format: 'html' });
            } catch (transError) {
                log.warn(`Translation failed: ${transError.message}. Using original German content.`);
                translatedHtml = content; // Fallback to original
            }

            // Prepare Entry. Never start fresh over a parse failure:
            // that would delete the mountain-weather archive.
            let archive = loadArchive();
            if (fs.existsSync(OUTPUT_FILE) && archive.length === 0 &&
                fs.readFileSync(OUTPUT_FILE, 'utf8').trim() !== '[]') {
                throw new Error('Existing weather archive is unparseable; refusing to overwrite it');
            }

            // Format Issued String
            const dayStr = issuedDate.toLocaleDateString('en-GB', { weekday: 'long' });
            const dateStr = issuedDate.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
            const timeStr = issuedDate.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }).replace(':', '.');
            const formattedIssued = `${dayStr}, ${dateStr}, at ${timeStr}`;

            const newEntry = {
                date: targetDateStr,
                title: `Mountain Weather Report (${targetDateStr})`,
                issued: formattedIssued,
                html_content: content,
                translated_content: translatedHtml || content,
                fetched_at: new Date().toISOString()
            };

            const existingIndex = archive.findIndex(a => a.date === targetDateStr);
            if (existingIndex >= 0) {
                log.info(`Updating existing entry for ${targetDateStr}`);
                archive[existingIndex] = newEntry;
            } else {
                log.info(`Creating new entry for ${targetDateStr}`);
                archive.push(newEntry);
                archive.sort((a, b) => b.date.localeCompare(a.date));
            }

            fs.writeFileSync(OUTPUT_FILE, JSON.stringify(archive, null, 2));
            log.info(`Weather archive updated successfully.`);
            writeStatus({
                status: 'ok',
                latestReportDate: latestArchiveDate(archive),
                checkedAt: new Date().toISOString()
            });

            await browser.close();
            return; // Success - exit retry loop

        } catch (e) {
            log.error(`Attempt ${attempt}/${maxRetries} failed:`, e.message);

            // Ensure browser is closed on error
            if (browser) {
                try {
                    await browser.close();
                } catch (closeError) {
                    // Ignore close errors
                }
            }

            // Isolation: after retries, keep last-good archive, flag
            // staleness, and exit 0 so bulletin fetch/build/commit
            // proceed. A scrape hiccup must not stop avalanche
            // forecast updates.
            if (attempt === maxRetries) {
                const archive = loadArchive();
                const latest = latestArchiveDate(archive);
                log.warn(`Mountain weather fetch failed after ${maxRetries} attempts (${e.message}). ` +
                    `Keeping last-good archive (latest report: ${latest || 'none'}); continuing without blocking forecasts.`);
                writeStatus({
                    status: 'stale',
                    latestReportDate: latest,
                    lastError: e.message,
                    checkedAt: new Date().toISOString()
                });
                return;
            }

            // Exponential backoff: 2s, 4s, 8s
            const delay = Math.pow(2, attempt) * 1000;
            log.info(`Retrying in ${delay}ms...`);
            await new Promise(r => setTimeout(r, delay));
        }
    }
};

main().catch(e => {
    log.warn(`Mountain weather fetch failed (${e.message}); keeping last-good archive, continuing.`);
    process.exit(0);
});
