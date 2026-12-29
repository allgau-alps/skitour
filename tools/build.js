const fs = require('fs');
const path = require('path');
const { PATHS } = require('./lib/config');
const { log: logger } = require('./lib/utils');
const { buildPdfArchive } = require('./lib/builders/buildPdfArchive');
const { pruneFalsePdfVersions } = require('./lib/prunePdfVersions');
const { buildWeatherPages } = require('./lib/builders/buildWeatherPages');
const { buildIncidentPages } = require('./lib/builders/buildIncidentPages');
const { buildProfilePages } = require('./lib/builders/buildProfilePages');
const { buildSnowDepth } = require('./lib/builders/buildSnowDepth');
const { runBuilder, recordFailure, summarizeHealth, exitCodeFor } = require('./lib/buildHealth');

async function main() {
    logger.info('Starting build process...');
    logger.info(`PATHS.archive: ${PATHS.archive}`);
    logger.info(`PATHS.root: ${PATHS.root}`);

    const start = Date.now();
    // Every builder outcome is recorded and published in health.json.
    // A failed builder degrades health and is logged loudly, but does
    // not stop the other sections building or being committed; see
    // lib/buildHealth.js for the exit-code design.
    const results = [];

    await runBuilder(results, 'ensureArchiveDir', () => {
        if (!fs.existsSync(PATHS.archive)) {
            fs.mkdirSync(PATHS.archive, { recursive: true });
        }
    }, logger);

    // Prune false forecast-PDF versions (content-identical duplicates
    // archived before PR #7) before the archive builder runs, so month
    // pages regenerate without links to the deleted files. Current
    // season only; genuine updates are kept. See lib/prunePdfVersions.js.
    await runBuilder(results, 'pruneFalsePdfVersions', () => pruneFalsePdfVersions(), logger);

    // Phase 1: Run independent builders in parallel.
    // Note: uploads are fetched once, in fetch:all (fetch:uploads),
    // before this build runs -- buildGroundConditions and
    // buildProfilePages read data/uploads.json from disk. This build
    // deliberately does not re-fetch them (it used to, as a second
    // fetch per run). Running `npm run build` standalone therefore
    // uses the last fetched uploads; run `npm run fetch:uploads`
    // first if fresh uploads are needed.
    logger.info('Running independent builders in parallel...');
    const phase1Start = Date.now();

    await Promise.allSettled([
        runBuilder(results, 'buildWeatherPages', () => buildWeatherPages(), logger),
        runBuilder(results, 'buildPdfArchive', () => buildPdfArchive(), logger),
        runBuilder(results, 'buildIncidentPages', () => buildIncidentPages(), logger),
        runBuilder(results, 'buildSnowDepth', () => buildSnowDepth(), logger),
        runBuilder(results, 'buildGroundConditions', () => {
            const { buildGroundConditions } = require('./lib/builders/buildGroundConditions');
            buildGroundConditions();
        }, logger)
    ]);

    logger.info(`Phase 1 completed in ${(Date.now() - phase1Start) / 1000}s`);

    // Phase 2: Build profiles (reads uploads fetched by fetch:all)
    await runBuilder(results, 'buildProfilePages', () => buildProfilePages(), logger);

    // Phase 3: Generate Archive Root Index (Now just for Regions)
    await runBuilder(results, 'buildArchiveIndex', () => {
        const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Forecast Archive</title>
    <link rel="icon" href="data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22><text y=%22.9em%22 font-size=%2290%22>⛷️</text></svg>">
    <link rel="stylesheet" href="../styles.css">
</head>
<body>
    <div class="container">
        <header><div class="header-content"><span class="logo">Skitour Allgäu</span>
        <div class="date-nav">
            Updated morning, afternoon and evening.<br>
            Tomorrow’s avalanche forecast is added the evening before. Other data can lag a few hours behind — for the latest official bulletin, check <a href="https://avalanche.report/">avalanche.report</a>.
        </div></div></header>
        <h1>Forecast Archive</h1>
        <div class="grid">
            <a href="../incidents/index.html" class="card"><h2>Incidents</h2></a>
            <a href="../profiles/index.html" class="card"><h2>Snow Profiles</h2></a>
            <a href="../snow-depth/index.html" class="card"><h2>Snow Depth</h2></a>
             <a href="../index.html" class="card" style="background:#eee;"><h2>&larr; Main Site</h2></a>
        </div>
        
        <h2>Regions</h2>
        <div class="grid">
            ${getRegionLinks(results)}
        </div>
        <footer><p>Generated on ${new Date().toLocaleString()}</p></footer>
    </div>
</body>
</html>`;

        const indexDest = path.join(PATHS.archive, 'index.html');
        fs.writeFileSync(indexDest, indexHtml);
        logger.info('Archive index generated.');
    }, logger);

    // Health file: written even if the index (or any builder) failed,
    // so a fresh health.json honestly reports degraded builds instead
    // of the previous hardcoded 'ok'.
    const healthData = summarizeHealth(results, {
        lastBuild: new Date().toISOString(),
        durationSeconds: (Date.now() - start) / 1000,
        // Legacy phase-descriptor map, kept for backward compatibility;
        // per-builder outcomes are in healthData.builderResults.
        phases: {
            phase1: 'parallel',
            phase2: 'profiles',
            phase3: 'index'
        }
    });
    let healthWritten = false;
    try {
        fs.writeFileSync(path.join(PATHS.archive, 'health.json'), JSON.stringify(healthData, null, 2));
        healthWritten = true;
        logger.info(`Health check file generated (status: ${healthData.status}).`);
    } catch (e) {
        logger.error('Error generating health.json:', e);
    }

    if (healthData.failedBuilders.length > 0) {
        logger.error(
            `BUILD DEGRADED: ${healthData.failedBuilders.length} builder(s) failed: ` +
            `${healthData.failedBuilders.join(', ')}. Other sections were still built; ` +
            'see archive/health.json builderResults for errors.');
    }
    logger.info(`Build completed in ${(Date.now() - start) / 1000}s (status: ${healthData.status})`);

    // Partial failure exits 0 so the workflow commits what built plus
    // the degraded health file. Non-zero only when nothing succeeded
    // or health.json could not be written (see lib/buildHealth.js).
    process.exitCode = exitCodeFor(results, { healthWritten });
    if (process.exitCode !== 0) {
        logger.error('BUILD FAILED: exiting non-zero; last-good site stays up.');
    }
}

function getRegionLinks(results) {
    try {
        const { REGION_CONFIG } = require('./lib/config');
        return Object.values(REGION_CONFIG).map(r =>
            `<a href="${r.slug}/index.html" class="card"><h2>${r.label}</h2></a>`
        ).join('');
    } catch (e) {
        // Index still generated (without region links), but the
        // failure is recorded so health reports degraded.
        logger.error('Error in getRegionLinks:', e);
        if (results) recordFailure(results, 'getRegionLinks', e);
        return '';
    }
}

main().catch(e => {
    logger.error('Fatal error in build:', e);
    process.exitCode = 1;
});
