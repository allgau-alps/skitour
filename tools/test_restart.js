'use strict';
/**
 * Restart-fix regression tests (no network, no repo writes).
 * Run: npm run test:restart
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const lib = require('./lib/avalancheReport');
const mw = require('./lib/mountainWeather');

let passed = 0;
function check(name, fn) {
    fn();
    passed++;
    console.log(`ok - ${name}`);
}

// --- 404 handling is wired into fetch_daily and stays loud otherwise ---
check('fetch_daily treats 404 as no bulletin, other errors fail', () => {
    const src = fs.readFileSync(path.join(__dirname, 'fetch_daily.js'), 'utf8');
    assert.match(src, /e\.statusCode === 404/);
    assert.match(src, /no bulletin for/);
    assert.match(src, /errorStats\.errors\+\+/); // today errors fail the run; backfill errors retry
    assert.match(src, /process\.exit\(stats\.errors > 0 \? 1 : 0\)/);
});

// --- Incident merge guard ---
const legacy = [
    { id: 11221, date: '2026-01-11 11:38:00', location: 'Ifen-Kellerloch', lat: 47.35163, lon: 10.12298, details: { comments: 'legacy', images: [{ url: 'x' }] }, linked_profiles: [{ id: 24410 }] },
    { id: 11586, date: '2026-04-03 11:47:00', location: 'Schneid', lat: 47.49483, lon: 10.645, details: { comments: 'legacy2' }, linked_profiles: [] }
];
const fetched = [
    { id: 'uuid-ifen', publishedAt: '2026-01-12T00:00:00Z', publicData: { dateTime: '2026-01-11T09:38:00Z', location: 'Ifen-Kellerloch', latitude: 47.35163, longitude: 10.12298, avalancheRegion: 'AT-08-02', incidentDescription: { de: '' }, attachments: [] } },
    { id: 'uuid-schneid', publicData: { dateTime: '2026-04-03T09:47:00.000Z', location: 'Schneid', latitude: 47.494833, longitude: 10.645, avalancheRegion: 'AT-07-01', avalancheSize: 'medium', incidentDescription: { de: '' } } },
    { id: 'uuid-new', publicData: { dateTime: '2026-12-12T09:01:00.000Z', location: 'Fellhorn', latitude: 47.338412, longitude: 10.209553, avalancheRegion: 'DE-BY-12', avalancheSize: 'medium', incidentDescription: { de: '' }, attachments: [{ id: 'a1' }] } },
    { id: 'uuid-out', publicData: { dateTime: '2026-12-12T09:01:00.000Z', location: 'Far away', latitude: 47.0, longitude: 12.0, avalancheRegion: 'AT-07-09', incidentDescription: { de: 'x' } } }
];

check('incident merge dedupes legacy, adds strict only, preserves all local', () => {
    const { incidents, stats } = lib.mergeIncidents(legacy, fetched);
    assert.strictEqual(incidents.length, 3);
    assert.deepStrictEqual(stats, { matched: 2, added: 1, skippedOutOfArea: 1 });
    lib.assertIncidentSuperset(legacy, incidents);
    const ifen = incidents.find(i => i.id === 11221);
    assert.strictEqual(ifen.avalancheReportId, 'uuid-ifen');
    assert.strictEqual(ifen.details.comments, 'legacy');
    assert.strictEqual(ifen.details.images.length, 1);
    assert.strictEqual(ifen.linked_profiles.length, 1);
});

check('empty incident response keeps last-good (superset)', () => {
    const { incidents } = lib.mergeIncidents(legacy, []);
    assert.strictEqual(incidents.length, legacy.length);
    lib.assertIncidentSuperset(legacy, incidents);
});

check('superset assertion catches a drop', () => {
    assert.throws(() => lib.assertIncidentSuperset(legacy, [legacy[0]]), /Preservation guard/);
});

// --- Profile merge guard ---
check('profile merge matches embedded legacy id and preserves it', () => {
    const local = [{ profil_id: 25813, datum: '2026-04-05 13:00:00', ort: 'Rappenkopf', comments: 'ECTN 24' }];
    const raw = [
        { id: 'AT-08-02-20260405-L25813', dateTime: '2026-04-05T11:00:00.000Z', latitude: 47.2711, longitude: 10.1569, regionId: 'AT-08-02', location: 'Rappenkopf Allgäuer Alpen', elevation: 1770, aspect: 'N', ectScore: 'ECTN24', slopeAngleDeg: 38 },
        { id: 'AT-07-01-20261220-95f085', dateTime: '2026-12-20T15:39:00.000Z', latitude: 47.281529, longitude: 10.360558, regionId: 'AT-07-01', location: 'Jöchelspitze', elevation: 2184, aspect: 'NE', ectScore: 'ECTN11', slopeAngleDeg: 30 },
        { id: 'AT-07-09-20261220-aaaaaa', dateTime: '2026-12-20T15:39:00.000Z', latitude: 47.0, longitude: 12.0, regionId: 'AT-07-09', location: 'Far', elevation: 2000, aspect: 'N', slopeAngleDeg: 30 }
    ];
    const { profiles, stats } = lib.mergeRecentProfiles(local, raw, { now: new Date('2026-12-23T12:00:00Z') });
    assert.strictEqual(profiles.length, 2);
    assert.strictEqual(stats.matched, 1);
    assert.strictEqual(stats.added, 1);
    const rapp = profiles.find(p => p.profil_id === 25813);
    assert.strictEqual(rapp.avalancheReportId, 'AT-08-02-20260405-L25813');
    assert.strictEqual(rapp.comments, 'ECTN 24');
});

check('empty profile response keeps last-good', () => {
    const local = [{ profil_id: 25813, datum: '2026-04-05 13:00:00', ort: 'Rappenkopf' }];
    const { profiles } = lib.mergeRecentProfiles(local, [], { now: new Date('2026-12-23T12:00:00Z') });
    assert.strictEqual(profiles.length, 1);
});

check('Berlin local conversion handles CET and CEST', () => {
    assert.strictEqual(lib.toBerlinLocal('2026-01-11T09:16:00Z'), '2026-01-11 10:16:00');
    assert.strictEqual(lib.toBerlinLocal('2026-04-03T09:47:00Z'), '2026-04-03 11:47:00');
    assert.strictEqual(lib.seasonYearFor(new Date('2026-12-23T00:00:00Z')), 2026);
    assert.strictEqual(lib.seasonYearFor(new Date('2027-04-01T00:00:00Z')), 2026);
});

// --- Mountain weather ---
check('issued-date regex accepts colon and dot forms', () => {
    const colon = mw.parseIssuedDate('... 22.12.2026, um 14:00 Uhr ...');
    const dot = mw.parseIssuedDate('... 22.12.2026, um 14.00 Uhr ...');
    const en = mw.parseIssuedDate('... 22.12.2026, at 2.00 p.m. ...');
    for (const d of [colon, dot, en]) {
        assert.strictEqual(d.getFullYear(), 2026);
        assert.strictEqual(d.getMonth(), 11);
        assert.strictEqual(d.getDate(), 22);
        assert.strictEqual(d.getHours(), 14);
    }
    assert.strictEqual(mw.parseIssuedDate('no date here'), null);
    assert.strictEqual(mw.targetDateForIssued(colon), '2026-12-23');
    assert.strictEqual(mw.targetDateForIssued(new Date(2026, 11, 22, 9, 0)), '2026-12-22');
});

check('weather fetcher is non-blocking and flags staleness', () => {
    const src = fs.readFileSync(path.join(__dirname, 'fetch_weather_report.js'), 'utf8');
    assert.match(src, /weather_report_status\.json/);
    assert.match(src, /status: 'stale'/);
    assert.match(src, /process\.exit\(0\)/);
    assert.doesNotMatch(src, /throw e;\s*\n\s*\}\s*\n\s*\/\/ Exponential/);
});

// --- Workflow commit pattern covers generated section pages ---
check('workflow commits generated section pages', () => {
    const yml = fs.readFileSync(path.join(__dirname, '../.github/workflows/daily-fetch.yml'), 'utf8');
    for (const dir of ['data/**', 'archive/**', 'incidents/**', 'profiles/**',
        'ground-conditions/**', 'webcams/**', 'snow-depth/**', 'forecast-archive/**']) {
        assert.ok(yml.includes(dir), `missing ${dir} in file_pattern`);
    }
});

console.log(`\n${passed} restart tests passed.`);
