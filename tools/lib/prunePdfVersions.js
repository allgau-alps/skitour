'use strict';
const fs = require('fs');
const path = require('path');
const { PATHS } = require('./config');
const { log: defaultLog } = require('./utils');
const { pdfContentFingerprint } = require('../pdf_fetcher');

/**
 * Prune false forecast-PDF versions from the current season.
 *
 * Before PR #7, update detection compared downloaded PDFs byte for
 * byte. The per-region endpoints regenerate the PDF on every request,
 * so identical bulletins were archived as false `_v2` versions
 * (22 of them, 23-28 Dec 2026, verified content-identical to the
 * plain PDF; East 24 Dec and West 25 Dec `_v2` are genuine updates).
 * Deleting those 44 files (data + archive copies) by hand through the
 * API needed one approval per file, so instead the build prunes them:
 * any versioned PDF whose content fingerprint matches another version
 * kept for the same region/date is a duplicate, not an update.
 *
 * Safety rules:
 * - Scope is the current season only (from 1 July). Older seasons
 *   were fetched from the static endpoint; their versions are left
 *   exactly as archived. This also bounds the work: only dates with
 *   more than one PDF are fingerprinted, and once clean that is just
 *   the handful of genuine updates.
 * - The plain/base file (`YYYY-MM-DD.pdf`) is never deleted. If no
 *   base exists, the earliest version is kept.
 * - A version whose fingerprint cannot be parsed (null) is never
 *   deleted, and never causes another file to be deleted.
 * - Genuine updates have a different fingerprint and are kept.
 * - Idempotent: a clean tree is a no-op.
 *
 * Deletions land in data/pdfs/** and archive/**, both covered by the
 * workflow auto-commit file_pattern, and this runs before
 * buildPdfArchive so month pages regenerate without the dead links.
 */

/** Start (1 July) of the season containing `now`, as YYYY-MM-DD. */
function seasonStart(now) {
    const year = now.getUTCMonth() >= 6 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
    return `${year}-07-01`;
}

/** Ordering: base file first, then versions oldest to newest. */
function versionOrder(file) {
    const ts = file.match(/_(\d{8})-(\d{4})(?:_v(\d+))?\.pdf$/);
    if (ts) return [1, ts[1] + ts[2], parseInt(ts[3] || '1', 10)];
    const v = file.match(/_v(\d+)\.pdf$/);
    if (v) return [1, '', parseInt(v[1], 10)];
    return [0, '', 0]; // plain/base
}

function compareVersions(a, b) {
    const ka = versionOrder(a);
    const kb = versionOrder(b);
    if (ka[0] !== kb[0]) return ka[0] - kb[0];
    if (ka[1] !== kb[1]) return ka[1] < kb[1] ? -1 : 1;
    return ka[2] - kb[2];
}

function pruneFalsePdfVersions(options = {}) {
    const pdfsDir = options.pdfsDir || PATHS.pdfs;
    const archiveDir = options.archiveDir || PATHS.archive;
    const now = options.now || new Date();
    const logger = options.logger || defaultLog;
    const from = seasonStart(now);
    const deleted = [];

    if (!fs.existsSync(pdfsDir)) return { deleted, seasonStart: from };

    for (const slug of fs.readdirSync(pdfsDir).sort()) {
        const regionDir = path.join(pdfsDir, slug);
        if (!fs.statSync(regionDir).isDirectory()) continue;

        // Group this season's PDFs by bulletin date.
        const byDate = new Map();
        for (const file of fs.readdirSync(regionDir)) {
            const m = file.match(/^(\d{4}-\d{2}-\d{2})(?:_.*)?\.pdf$/);
            if (!m || m[1] < from) continue;
            if (!byDate.has(m[1])) byDate.set(m[1], []);
            byDate.get(m[1]).push(file);
        }

        for (const [dateStr, files] of [...byDate.entries()].sort()) {
            if (files.length < 2) continue; // nothing to deduplicate
            files.sort(compareVersions);

            const keptFingerprints = new Map(); // fingerprint -> kept file
            for (const file of files) {
                const filePath = path.join(regionDir, file);
                const fingerprint = pdfContentFingerprint(fs.readFileSync(filePath));
                if (fingerprint === null) {
                    logger.warn(`prune: keeping ${slug}/${file} (unparseable PDF, cannot prove duplicate)`);
                    continue;
                }
                const duplicateOf = keptFingerprints.get(fingerprint);
                if (!duplicateOf) {
                    keptFingerprints.set(fingerprint, file);
                    continue;
                }
                // Content-identical to a version already kept for this
                // date: a false version. Base file sorts first and is
                // therefore never the one deleted.
                fs.unlinkSync(filePath);
                deleted.push(`data/pdfs/${slug}/${file}`);
                logger.info(`prune: deleted false version ${slug}/${file} (content-identical to ${duplicateOf})`);

                const archiveCopy = path.join(archiveDir, slug, dateStr.substring(0, 7), file);
                if (fs.existsSync(archiveCopy)) {
                    fs.unlinkSync(archiveCopy);
                    deleted.push(`archive/${slug}/${dateStr.substring(0, 7)}/${file}`);
                    logger.info(`prune: deleted archive copy ${slug}/${dateStr.substring(0, 7)}/${file}`);
                }
            }
        }
    }

    if (deleted.length === 0) {
        logger.info(`prune: no false PDF versions in current season (from ${from})`);
    } else {
        logger.info(`prune: deleted ${deleted.length} false-version file(s)`);
    }
    return { deleted, seasonStart: from };
}

module.exports = { pruneFalsePdfVersions, seasonStart };
