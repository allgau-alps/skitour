const fs = require('fs');
const path = require('path');
const { log } = require('./lib/utils');
const { validateEnv } = require('./lib/validateEnv');
const { translateText } = require('./lib/translator');

/**
 * Profile enrichment — local only since the avalanche.report migration.
 *
 * The old version fetched per-profile detail from the frozen LAWIS
 * v2_3 API. The avalanche.report profiles export already carries
 * elevation/aspect/slope/ECT in its summaries, and legacy profiles in
 * the repo already carry their LAWIS comments/tests. This step now
 * only normalises aliases, derives stability_tests from ectScore or
 * comments when missing, and translates comments when a key is
 * available. It never deletes records and never blocks the workflow.
 */

const rootDir = path.resolve(__dirname, '..');
const incidentsPath = path.join(rootDir, 'data', 'incidents.json');
const recentPath = path.join(rootDir, 'data', 'recent_profiles.json');

function parseTests(comment) {
    if (!comment) return [];
    const tests = [];
    const regex = /(ECT[A-Z]*\s*\d+)(?:\s*@\s*([\d.]+)\s*cm)?/g;
    let match;
    const text = String(comment).replace(/\r\n/g, '\n');
    while ((match = regex.exec(text)) !== null) {
        const parts = match[1].match(/([A-Z]+)\s*(\d+)/);
        if (!parts) continue;
        let code = '';
        let baseType = parts[1];
        if (baseType.endsWith('P')) { code = 'P'; baseType = baseType.slice(0, -1); }
        else if (baseType.endsWith('N')) { code = 'N'; baseType = baseType.slice(0, -1); }
        tests.push({
            type: { text: baseType },
            step: parseInt(parts[2], 10),
            height: match[2] ? parseFloat(match[2]) : null,
            result: { text: code === 'P' ? 'propagation (P)' : (code === 'N' ? 'no propagation (N)' : '') }
        });
    }
    return tests;
}

function parseEctScore(score) {
    if (!score) return [];
    return String(score).split(',').map(s => s.trim()).filter(Boolean)
        .flatMap(s => parseTests(s.replace(/^(ECT[PN])(\d+)$/, '$1 $2')));
}

async function enrichProfile(p) {
    if (p.location && !p.ort) p.ort = p.location;
    if (p.ort && !p.location) p.location = p.ort;
    const elevation = p.elevation != null ? p.elevation : p.seehoehe;
    if (elevation != null) { p.elevation = elevation; p.seehoehe = elevation; }
    const slope = p.slope != null ? p.slope : (p.hangneigung != null ? p.hangneigung : p.neigung);
    if (slope != null) { p.slope = slope; p.hangneigung = slope; p.neigung = slope; }

    if (!Array.isArray(p.stability_tests) || p.stability_tests.length === 0) {
        const fromScore = parseEctScore(p.ectScore);
        const fromComments = fromScore.length ? [] : parseTests(p.comments);
        const tests = fromScore.length ? fromScore : fromComments;
        if (tests.length > 0) p.stability_tests = tests;
    }

    if (p.comments && !p.comments_en &&
        (process.env.GCP_TRANSLATE_KEY || process.env.GOOGLE_TRANSLATE_KEY)) {
        try {
            const translated = await translateText(p.comments);
            if (translated) p.comments_en = translated;
        } catch (e) {
            log.warn(`Translation failed for profile ${p.profil_id || p.id}: ${e.message}`);
        }
    }
}

async function run() {
    validateEnv({ required: [], optional: ['GCP_TRANSLATE_KEY', 'GOOGLE_TRANSLATE_KEY'] });
    log.info('Enriching profiles from local data (avalanche.report summaries already carry detail)...');

    let incidents = [];
    let recent = [];
    try {
        if (fs.existsSync(incidentsPath)) incidents = JSON.parse(fs.readFileSync(incidentsPath, 'utf8'));
        if (fs.existsSync(recentPath)) recent = JSON.parse(fs.readFileSync(recentPath, 'utf8'));
    } catch (e) {
        log.warn(`Could not parse profile data (${e.message}); leaving files untouched.`);
        return;
    }

    const seen = new Set();
    const all = [];
    for (const p of recent) { const k = String(p.profil_id || p.id); if (!seen.has(k)) { seen.add(k); all.push(p); } }
    for (const inc of incidents) {
        for (const lp of inc.linked_profiles || []) {
            const k = String(lp.id || lp.profil_id);
            if (!seen.has(k)) { seen.add(k); all.push(lp); }
        }
    }
    for (const p of all) await enrichProfile(p);
    log.info(`Enriched ${all.length} profiles locally.`);

    fs.writeFileSync(incidentsPath, JSON.stringify(incidents, null, 2));
    fs.writeFileSync(recentPath, JSON.stringify(recent, null, 2));
    log.info('Saved enrichment updates.');
}

run().catch(e => {
    log.warn(`Profile enrichment failed (${e.message}); keeping last-good data, continuing.`);
    process.exit(0);
});
