'use strict';
// Tests for tools/lib/backfill.js (pure planning logic).
// Run: npm run test:backfill
const assert = require('assert');
const {
    seasonStartYear, earliestBackfillDate, planBackfill, isSourceDayComplete
} = require('./lib/backfill');

const CFG = {
    seasonStartBySource: { 'AT-07': '2026-11-27', 'AT-08': '2026-11-28', 'DE-BY': '2026-12-04' },
    maxSourceDaysPerRun: 80,
    staleConfigLookbackDays: 62
};
const SOURCES = ['DE-BY', 'AT-08', 'AT-07'];
let passed = 0;
function test(name, fn) { fn(); passed++; console.log(`ok - ${name}`); }

test('season convention Jul-Jun', () => {
    assert.strictEqual(seasonStartYear('2026-12-23'), 2026);
    assert.strictEqual(seasonStartYear('2027-01-15'), 2026);
    assert.strictEqual(seasonStartYear('2027-06-30'), 2026);
    assert.strictEqual(seasonStartYear('2027-07-01'), 2027);
});

test('asymmetric season starts bound each source', () => {
    assert.strictEqual(earliestBackfillDate('AT-07', '2026-12-23', CFG), '2026-11-27');
    assert.strictEqual(earliestBackfillDate('AT-08', '2026-12-23', CFG), '2026-11-28');
    assert.strictEqual(earliestBackfillDate('DE-BY', '2026-12-23', CFG), '2026-12-04');
});

test('restart-day plan: 70 source-days, oldest first, today excluded', () => {
    const { plan, missingTotal, remainingAfterCap } = planBackfill({
        sourceNames: SOURCES, todayStr: '2026-12-23', backfillConfig: CFG,
        isComplete: () => false
    });
    // AT-07 27Nov-22Dec=26, AT-08 28Nov-22Dec=25, DE-BY 4-22Dec=19
    assert.strictEqual(missingTotal, 70);
    assert.strictEqual(plan.length, 70);
    assert.strictEqual(remainingAfterCap, 0);
    assert.deepStrictEqual(plan[0], { sourceName: 'AT-07', dateStr: '2026-11-27' });
    assert.ok(plan.every(p => p.dateStr <= '2026-12-22'));
    const dates = plan.map(p => p.dateStr);
    assert.deepStrictEqual(dates, [...dates].sort());
});

test('present days and gaps', () => {
    const present = new Set(['AT-07|2026-11-27', 'DE-BY|2026-12-04', 'AT-08|2026-12-22']);
    const { plan, missingTotal } = planBackfill({
        sourceNames: SOURCES, todayStr: '2026-12-23', backfillConfig: CFG,
        isComplete: (s, d) => present.has(`${s}|${d}`)
    });
    assert.strictEqual(missingTotal, 67);
    assert.ok(!plan.some(p => present.has(`${p.sourceName}|${p.dateStr}`)));
});

test('cap is oldest-first and reports remainder', () => {
    const cfg = { ...CFG, maxSourceDaysPerRun: 10 };
    const { plan, missingTotal, remainingAfterCap } = planBackfill({
        sourceNames: SOURCES, todayStr: '2026-12-23', backfillConfig: cfg,
        isComplete: () => false
    });
    assert.strictEqual(plan.length, 10);
    assert.strictEqual(missingTotal, 70);
    assert.strictEqual(remainingAfterCap, 60);
    assert.strictEqual(plan[0].dateStr, '2026-11-27');
});

test('nothing missing is a no-op', () => {
    const { plan, missingTotal } = planBackfill({
        sourceNames: SOURCES, todayStr: '2026-12-23', backfillConfig: CFG,
        isComplete: () => true
    });
    assert.strictEqual(missingTotal, 0);
    assert.strictEqual(plan.length, 0);
});

test('stale config next season falls back to bounded lookback, never previous season', () => {
    // Nov 2027, config still says Nov/Dec 2026: window = today-62d.
    assert.strictEqual(earliestBackfillDate('AT-07', '2027-11-20', CFG), '2027-09-19');
    // Early season: floor is 1 Jul of current season.
    assert.strictEqual(earliestBackfillDate('AT-07', '2027-07-15', CFG), '2027-07-01');
    const { plan } = planBackfill({
        sourceNames: SOURCES, todayStr: '2027-11-20', backfillConfig: CFG,
        isComplete: () => false
    });
    assert.ok(plan.every(p => p.dateStr >= '2027-09-19'));
});

test('same-season config still applies in spring (no lookback truncation)', () => {
    assert.strictEqual(earliestBackfillDate('DE-BY', '2027-04-10', CFG), '2026-12-04');
});

test('future configured start means nothing to backfill yet', () => {
    assert.strictEqual(earliestBackfillDate('DE-BY', '2026-12-01', CFG), null);
    const { missingTotal } = planBackfill({
        sourceNames: ['DE-BY'], todayStr: '2026-12-01', backfillConfig: CFG,
        isComplete: () => false
    });
    assert.strictEqual(missingTotal, 0);
});

test('completeness: cache + expected PDFs', () => {
    const pdfs = new Set(['allgau-prealps']);
    const base = { cacheExists: true, cacheParses: true, pdfExists: s => pdfs.has(s) };
    assert.strictEqual(isSourceDayComplete({ ...base, expectedSlugs: ['allgau-prealps'] }), true);
    assert.strictEqual(isSourceDayComplete({ ...base, expectedSlugs: ['allgau-prealps', 'allgau-alps-central'] }), false);
    assert.strictEqual(isSourceDayComplete({ ...base, expectedSlugs: [] }), true);
    assert.strictEqual(isSourceDayComplete({ ...base, cacheExists: false, expectedSlugs: [] }), false);
    assert.strictEqual(isSourceDayComplete({ ...base, cacheParses: false, expectedSlugs: [] }), false);
});

console.log(`\n${passed} backfill tests passed`);
