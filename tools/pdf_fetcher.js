const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { log } = require('./lib/utils');
const { downloadImageWithRetry } = require('./lib/fetcher'); // Generic file downloader
const { REGION_PDF_MAP, PATHS } = require('./lib/config');

// Using downloadImageWithRetry as generic file downloader.
// NOTE: it returns null on failure instead of throwing, and returns the
// destination path immediately if the file already exists. Both behaviours
// are handled explicitly in downloadPdfChecked below.
const downloadPdf = downloadImageWithRetry;

// A real bulletin PDF is hundreds of KB. Anything tiny, or not starting
// with the %PDF magic bytes, is an error page or a truncated download and
// must never be archived as a bulletin.
const MIN_PDF_BYTES = 1024;

function assertValidPdf(filePath) {
    const stat = fs.statSync(filePath);
    if (stat.size < MIN_PDF_BYTES) {
        throw new Error(`Downloaded file is only ${stat.size} bytes, not a bulletin PDF`);
    }
    const fd = fs.openSync(filePath, 'r');
    try {
        const header = Buffer.alloc(4);
        fs.readSync(fd, header, 0, 4, 0);
        if (header.toString('ascii') !== '%PDF') {
            throw new Error('Downloaded file does not start with %PDF magic bytes');
        }
    } finally {
        fs.closeSync(fd);
    }
}

/**
 * Download a PDF and verify it really is one.
 * Throws on any failure; never leaves an invalid file at destPath.
 */
async function downloadPdfChecked(url, destPath) {
    // The downloader skips existing files, so clear any stale temp file
    // first or a leftover could be mistaken for a fresh download.
    if (fs.existsSync(destPath)) fs.unlinkSync(destPath);

    const result = await downloadPdf(url, destPath);
    if (!result) {
        throw new Error(`PDF download failed: ${url}`);
    }
    try {
        assertValidPdf(destPath);
    } catch (e) {
        if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
        throw e;
    }
    return destPath;
}

/**
 * The PDF endpoints are date-based: they need the bulletin's
 * validTime.startTime (falling back to publicationTime), formatted as
 * YYYY-MM-DDTHH:MM:SS.000Z. Source usually gives "2026-03-29T15:00:00+00:00".
 */
function getDateParam(bulletin, dateStr, slug) {
    const raw = (bulletin.validTime && bulletin.validTime.startTime) || bulletin.publicationTime;
    if (!raw) {
        // Fallback to previous behaviour (dateStr at 16:00 UTC) - may fail,
        // and if it does the failure is now loud rather than silent.
        const fallback = `${dateStr}T16:00:00.000Z`;
        log.warn(`Missing validTime/publicationTime for ${slug}/${dateStr}, falling back to ${fallback}`);
        return fallback;
    }
    let dateParam = raw.replace('+00:00', '.000Z');
    if (!dateParam.endsWith('Z') && !dateParam.includes('.')) {
        dateParam = dateParam + '.000Z';
    }
    return dateParam;
}

/**
 * Build the official PDF URL for one region of a bulletin.
 *
 * Bavaria (DE-BY) and Vorarlberg (AT-08) moved in the 2026/27 season from
 * the shared admin.lawinen-warnung.eu bulletin-ID endpoint (which now
 * returns HTTP 400 for current bulletins) to per-region hosts with a
 * date-based endpoint, the same shape Tyrol (AT-07) already used:
 *   https://de-by.lawinen-warnung.eu/api/bulletins/pdf?date=...&region=DE-BY&microRegionId=DE-BY-12&...
 *   https://at-08.lawinen-warnung.eu/api/bulletins/pdf?date=...&region=AT-08&microRegionId=AT-08-01&...
 * Verified live against the 23 Dec 2026 bulletins for all four regions.
 */
function buildPdfUrl(bulletin, dateStr, sourceType, regionId, slug) {
    const dateParam = encodeURIComponent(getDateParam(bulletin, dateStr, slug));
    if (sourceType === 'avalanche-report') {
        // Tyrol/Euregio (AT-07): unchanged.
        return `https://api.avalanche.report/albina/api/bulletins/pdf?date=${dateParam}&region=EUREGIO&microRegionId=${regionId}&lang=en&grayscale=false`;
    }
    if (sourceType === 'lawinen-warnung') {
        // Region parameter/host are derived from the region ID itself
        // (DE-BY-11 -> DE-BY, AT-08-01 -> AT-08), so a bulletin covering
        // regions from both services still fetches each from its own host.
        const regionParam = regionId.split('-').slice(0, 2).join('-');
        const host = `${regionParam.toLowerCase()}.lawinen-warnung.eu`;
        return `https://${host}/api/bulletins/pdf?date=${dateParam}&region=${regionParam}&microRegionId=${regionId}&lang=en&grayscale=false`;
    }
    return null;
}

/**
 * Content fingerprint of a bulletin PDF, ignoring regeneration noise.
 *
 * The per-region PDF endpoints regenerate the PDF on every request:
 * CreationDate/ModDate, the XMP metadata packet and object ordering
 * differ between downloads of the SAME bulletin, so a byte-for-byte
 * comparison always reports "updated" and archives a false version
 * (verified 28 Dec 2026: 7 of 8 sampled plain vs _v2 pairs from
 * 24-27 Dec were text-identical; the eighth was a genuine update).
 *
 * The fingerprint hashes the decompressed content streams (page
 * content, fonts, images), sorted so object order does not matter,
 * excluding the XMP metadata stream, whose dates/IDs are exactly the
 * regeneration noise. A genuine bulletin update changes page content
 * and therefore the fingerprint. Returns null when no streams can be
 * extracted, so callers can fall back to byte comparison rather than
 * silently treating an unparseable PDF as unchanged.
 */
function pdfContentFingerprint(buf) {
    const hashes = [];
    let pos = 0;
    while (pos < buf.length) {
        const kw = buf.indexOf('stream', pos);
        if (kw === -1) break;
        // Skip the 'stream' inside 'endstream'.
        if (kw >= 3 && buf.toString('ascii', kw - 3, kw) === 'end') { pos = kw + 6; continue; }
        let start = kw + 6;
        if (buf[start] === 0x0d && buf[start + 1] === 0x0a) start += 2;
        else if (buf[start] === 0x0a || buf[start] === 0x0d) start += 1;
        else { pos = kw + 6; continue; } // 'stream' as part of other data

        // Prefer the dictionary /Length for exact stream bytes; the
        // dictionary immediately precedes the stream keyword.
        let raw = null;
        const dictText = buf.toString('latin1', Math.max(0, kw - 1024), kw);
        const lenMatch = /\/Length\s+(\d+)\s*(?:>>|\/)/.exec(dictText.slice(dictText.lastIndexOf('<<')));
        if (lenMatch) {
            const len = parseInt(lenMatch[1], 10);
            if (len > 0 && start + len <= buf.length) raw = buf.subarray(start, start + len);
        }
        if (!raw) {
            const end = buf.indexOf('endstream', start);
            if (end === -1) break;
            raw = buf.subarray(start, end);
            // Strip the EOL that precedes endstream but is not stream data.
            if (raw.length >= 2 && raw[raw.length - 2] === 0x0d && raw[raw.length - 1] === 0x0a) raw = raw.subarray(0, raw.length - 2);
            else if (raw.length >= 1 && (raw[raw.length - 1] === 0x0a || raw[raw.length - 1] === 0x0d)) raw = raw.subarray(0, raw.length - 1);
        }
        pos = start + raw.length;

        let decoded;
        try { decoded = zlib.inflateSync(raw); } catch (e) { decoded = raw; }
        // XMP metadata carries creation/modify dates and document IDs:
        // regeneration noise, not bulletin content.
        if (decoded.subarray(0, 1024).includes('xmpmeta')) continue;
        hashes.push(crypto.createHash('sha256').update(decoded).digest('hex'));
    }
    if (hashes.length === 0) return null;
    hashes.sort();
    return crypto.createHash('sha256').update(hashes.join('\n')).digest('hex');
}

/** True when two PDFs carry the same bulletin content (see above). */
function pdfsContentEqual(bufA, bufB) {
    if (bufA.equals(bufB)) return true;
    const fpA = pdfContentFingerprint(bufA);
    const fpB = pdfContentFingerprint(bufB);
    return fpA !== null && fpA === fpB;
}

/** Version suffix for an archived update, from publicationTime (UTC). */
function versionSuffix(bulletin) {
    if (bulletin.publicationTime) {
        const d = new Date(bulletin.publicationTime);
        if (!isNaN(d.getTime())) {
            const y = d.getUTCFullYear();
            const m = String(d.getUTCMonth() + 1).padStart(2, '0');
            const day = String(d.getUTCDate()).padStart(2, '0');
            const H = String(d.getUTCHours()).padStart(2, '0');
            const M = String(d.getUTCMinutes()).padStart(2, '0');
            return `_${y}${m}${day}-${H}${M}`;
        }
        log.error(`Unparseable publicationTime: ${bulletin.publicationTime}`);
    }
    return '_v2';
}

/**
 * Download the PDF for one region, archiving a changed version with a
 * timestamp suffix. Returns 'new', 'updated', or undefined (no change).
 * Throws on download/validation failure.
 */
async function fetchRegionPdf(bulletin, dateStr, url, slug) {
    const baseDest = path.join(PATHS.pdfs, slug, `${dateStr}.pdf`);
    fs.mkdirSync(path.dirname(baseDest), { recursive: true });

    if (!fs.existsSync(baseDest)) {
        log.info(`  Downloading to: ${slug}/${dateStr}.pdf`);
        await downloadPdfChecked(url, baseDest);
        log.info(`  Downloaded PDF for ${slug}/${dateStr}.pdf`);
        return 'new';
    }

    // File exists - download to temp and compare CONTENT (not bytes:
    // the endpoint regenerates the PDF each request, so identical
    // bulletins never download byte-identical) against every version
    // already archived for this date, base file included. Matching
    // any of them means no update: this also makes the first run
    // after this fix a no-op for dates that already carry a false
    // _v2, and stops a genuine update being re-archived on later runs.
    const tempDest = baseDest + '.tmp';
    try {
        await downloadPdfChecked(url, tempDest);
        const bufNew = fs.readFileSync(tempDest);

        const dir = path.dirname(baseDest);
        const archived = fs.readdirSync(dir)
            .filter(name => name === `${dateStr}.pdf`
                || (name.startsWith(`${dateStr}_`) && name.endsWith('.pdf')));
        for (const name of archived) {
            if (pdfsContentEqual(fs.readFileSync(path.join(dir, name)), bufNew)) {
                log.info(`  ${slug}/${dateStr}: bulletin unchanged (matches ${name}).`);
                fs.unlinkSync(tempDest);
                return undefined;
            }
        }

        log.info(`  Update detected for ${slug}/${dateStr}.pdf!`);
        let suffix = versionSuffix(bulletin);
        let versionDest = path.join(dir, `${dateStr}${suffix}.pdf`);
        // Same publication timestamp but different content already
        // archived under that name: take the next free _vN name
        // rather than overwriting an archived version.
        for (let n = 2; fs.existsSync(versionDest); n++) {
            suffix = `${versionSuffix(bulletin)}_v${n}`;
            versionDest = path.join(dir, `${dateStr}${suffix}.pdf`);
        }

        fs.renameSync(tempDest, versionDest);
        log.info(`  Archived update as: ${slug}/${dateStr}${suffix}.pdf`);
        return 'updated';
    } catch (e) {
        if (fs.existsSync(tempDest)) fs.unlinkSync(tempDest);
        throw e;
    }
}

// sourceType: 'lawinen-warnung' (Bavaria/Vorarlberg) or 'avalanche-report' (Tyrol/Euregio)
/**
 * Extracts and downloads the official PDFs for a bulletin JSON object.
 * Checks for version conflicts and archives updates with timestamp suffixes.
 *
 * Failures are loud: every failed region download is counted in the
 * returned errors total, which fetch_daily.js adds to stats.errors so the
 * process (and the workflow run) exits non-zero. One region failing does
 * not stop the other regions in the same bulletin from being fetched.
 * There is no "legitimately absent PDF" case here: this is only called
 * for bulletins the JSON feed says exist, so a failed PDF download is
 * always an error.
 *
 * @param {object} bulletin - The raw JSON bulletin object
 * @param {string[]|object[]} bulletin.regions - List of region IDs covered
 * @param {string} [bulletin.publicationTime] - Timestamp of publication
 * @param {string} dateStr - Date string YYYY-MM-DD
 * @param {string} [sourceType='lawinen-warnung'] - API type for the PDF URL format
 * @returns {Promise<{status: string|undefined, errors: number}>}
 *   status is 'new' or 'updated' if any PDF was new/updated.
 */
async function processBulletinForPdfs(bulletin, dateStr, sourceType = 'lawinen-warnung') {
    if (!bulletin.regions) return { status: undefined, errors: 0 };

    const regions = bulletin.regions.map(r => (typeof r === 'string' ? r : r.regionID));
    const matchedRegions = [];
    for (const rid of regions) {
        const slug = REGION_PDF_MAP[rid];
        if (slug) matchedRegions.push({ regionId: rid, slug });
    }
    if (matchedRegions.length === 0) return { status: undefined, errors: 0 };

    const uuid = bulletin.id || bulletin.bulletinID;
    log.info(`Found relevant bulletin ${uuid || '(no uuid)'} for regions: ${matchedRegions.map(r => r.slug).join(', ')}`);

    let resultStatus;
    let errors = 0;

    for (const { regionId, slug } of matchedRegions) {
        const url = buildPdfUrl(bulletin, dateStr, sourceType, regionId, slug);
        if (!url) {
            log.error(`  Unknown sourceType: ${sourceType}, cannot fetch PDF for ${slug}/${dateStr}`);
            errors++;
            continue;
        }
        log.info(`  PDF URL: ${url}`);
        try {
            const status = await fetchRegionPdf(bulletin, dateStr, url, slug);
            if (status === 'new') resultStatus = 'new';
            else if (status === 'updated' && resultStatus !== 'new') resultStatus = 'updated';
        } catch (e) {
            log.error(`  Failed to download PDF for ${slug}/${dateStr}: ${e.message}`);
            errors++;
        }
    }

    return { status: resultStatus, errors };
}

module.exports = { processBulletinForPdfs, buildPdfUrl, assertValidPdf, pdfContentFingerprint, pdfsContentEqual };
