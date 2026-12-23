'use strict';
/**
 * Robustness regression tests: honest build health, weather-stations
 * overwrite guard, uploads isolation/dedupe wiring.
 * No network, no repo writes (temp files only).
 * Run: npm run test:robustness (also part of npm test)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const {
    runBuilder, recordFailure, summarizeHealth, exitCodeFor
} = require('./lib/buildHealth');
const {
    parseExistingStations, loadExistingStations, checkOverwrite, writeStationsGuarded
} = require('./lib/weatherStationsGuard');

let passed = 0;
async function check(name, fn) {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
}

const quietLogger = { info() {}, warn() {}, error() {} };

(async () => {
    // --- Build health aggregation ---
    await check('all builders ok -> status ok, exit 0, legacy fields kept', async () => {
        const results = [];
        await runBuilder(results, 'a', () => {}, quietLogger);
        await runBuilder(results, 'b', async () => {}, quietLogger);
        const health = summarizeHealth(results, {
            lastBuild: '2026-12-23T00:00:00.000Z',
            durationSeconds: 1.5,
            phases: { phase1: 'parallel', phase2: 'profiles', phase3: 'index' }
        });
        assert.strictEqual(health.status, 'ok');
        assert.strictEqual(health.lastBuild, '2026-12-23T00:00:00.000Z');
        assert.strictEqual(health.durationSeconds, 1.5);
        assert.deepStrictEqual(health.builders, { phase1: 'parallel', phase2: 'profiles', phase3: 'index' });
        assert.deepStrictEqual(health.failedBuilders, []);
        assert.strictEqual(health.builderResults.length, 2);
        assert.strictEqual(exitCodeFor(results, { healthWritten: true }), 0);
    });

    await check('one builder fails -> degraded, recorded, exit still 0', async () => {
        const results = [];
        await runBuilder(results, 'good', () => {}, quietLogger);
        const outcome = await runBuilder(results, 'bad', () => { throw new Error('boom'); }, quietLogger);
        assert.strictEqual(outcome.status, 'failed');
        assert.strictEqual(outcome.error, 'boom');
        const health = summarizeHealth(results, { lastBuild: 'x', durationSeconds: 1, phases: {} });
        assert.strictEqual(health.status, 'degraded');
        assert.deepStrictEqual(health.failedBuilders, ['bad']);
        // Partial failure must not kill the update/commit.
        assert.strictEqual(exitCodeFor(results, { healthWritten: true }), 0);
    });

    await check('all builders fail -> exit 1; health unwritten -> exit 1', async () => {
        const results = [];
        await runBuilder(results, 'a', () => { throw new Error('x'); }, quietLogger);
        recordFailure(results, 'b', new Error('y'));
        assert.strictEqual(exitCodeFor(results, { healthWritten: true }), 1);
        assert.strictEqual(exitCodeFor([{ name: 'a', status: 'ok' }], { healthWritten: false }), 1);
    });

    await check('parallel builders reported in registration order', async () => {
        const results = [];
        await Promise.allSettled([
            runBuilder(results, 'slow', () => new Promise(r => setTimeout(r, 20)), quietLogger),
            runBuilder(results, 'fast-fail', () => { throw new Error('x'); }, quietLogger)
        ]);
        assert.deepStrictEqual(results.map(r => r.name), ['slow', 'fast-fail']);
    });

    await check('build.js wires outcomes into health and does not re-fetch uploads', () => {
        const src = fs.readFileSync(path.join(__dirname, 'build.js'), 'utf8');
        assert.match(src, /summarizeHealth\(results/);
        assert.match(src, /BUILD DEGRADED/);
        assert.doesNotMatch(src, /status: 'ok'/);
        assert.doesNotMatch(src, /require\('\.\/fetch_uploads'\)/);
    });

    // --- Weather stations overwrite guard ---
    const bavarian = [
        { id: '7', name: 'Hochgrat', data: [{ TS: 't1' }, { TS: 't2' }] },
        { id: '8', name: 'Fellhorn', data: [{ TS: 't1' }, { TS: 't2' }] }
    ];
    const tawes = [
        { id: 'AT-11305', name: 'Warth (TAWES)', data: [{ TS: 't1' }, { TS: 't2' }] },
        { id: 'AT-172', name: 'Schoppernau (TAWES)', data: [{ TS: 't1' }, { TS: 't2' }] }
    ];
    const existing = [...bavarian, ...tawes];

    await check('parseExistingStations: missing ok, corrupt refused, legacy object ok', () => {
        assert.deepStrictEqual(parseExistingStations(null), { ok: true, stations: [] });
        assert.strictEqual(parseExistingStations('{not json').ok, false);
        assert.strictEqual(parseExistingStations('42').ok, false);
        assert.strictEqual(parseExistingStations('').ok, false);
        const legacy = parseExistingStations(JSON.stringify({ a: bavarian[0] }));
        assert.strictEqual(legacy.ok, true);
        assert.strictEqual(legacy.stations.length, 1);
    });

    await check('guard allows normal update preserving other source', () => {
        const next = [
            { id: '7', name: 'Hochgrat', data: [{ TS: 't1' }, { TS: 't2' }, { TS: 't3' }] },
            bavarian[1], ...tawes
        ];
        assert.strictEqual(checkOverwrite(existing, next, ['7', '8']).ok, true);
        // First run: no existing file, own stations only.
        assert.strictEqual(checkOverwrite([], bavarian, ['7', '8']).ok, true);
    });

    await check('guard refuses dropping or shrinking other-source stations', () => {
        const dropped = checkOverwrite(existing, bavarian, ['7', '8']);
        assert.strictEqual(dropped.ok, false);
        assert.match(dropped.reasons.join(' '), /other-source/);
        const shrunkOther = [...bavarian, { ...tawes[0], data: [{ TS: 't1' }] }, tawes[1]];
        assert.strictEqual(checkOverwrite(existing, shrunkOther, ['7', '8']).ok, false);
        // Symmetric: Geosphere writer must preserve Bavarian stations.
        assert.strictEqual(checkOverwrite(existing, tawes, ['AT-11305', 'AT-172']).ok, false);
    });

    await check('guard refuses empty / drastically shrunk lists', () => {
        assert.strictEqual(checkOverwrite(existing, [], ['7', '8']).ok, false);
        const gutted = existing.map(s => ({ ...s, data: [] }));
        // Other-source shrink alone already refuses; also total points.
        assert.strictEqual(checkOverwrite(existing, gutted, ['7', '8']).ok, false);
        const ownGutted = [
            { id: '7', name: 'Hochgrat', data: [] },
            { id: '8', name: 'Fellhorn', data: [] },
            ...tawes
        ];
        // Half the points remain (TAWES intact): allowed, own-source
        // fetch failure keeps last-good entries in practice.
        assert.strictEqual(checkOverwrite(existing, ownGutted, ['7', '8']).ok, true);
    });

    await check('writeStationsGuarded keeps corrupt/last-good file untouched', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skitour-guard-'));
        const file = path.join(dir, 'weather_stations.json');
        try {
            fs.writeFileSync(file, '{corrupt');
            const info = loadExistingStations(file);
            assert.strictEqual(info.ok, false);
            assert.strictEqual(writeStationsGuarded(file, info, bavarian, ['7', '8'], quietLogger), false);
            assert.strictEqual(fs.readFileSync(file, 'utf8'), '{corrupt');

            fs.writeFileSync(file, JSON.stringify(existing));
            const goodInfo = loadExistingStations(file);
            assert.strictEqual(
                writeStationsGuarded(file, goodInfo, bavarian, ['7', '8'], quietLogger), false);
            assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), existing);

            const next = [...bavarian, ...tawes];
            assert.strictEqual(
                writeStationsGuarded(file, goodInfo, next, ['7', '8'], quietLogger), true);
            assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), next);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await check('weather fetchers are serialised and non-blocking', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
        assert.match(pkg.scripts['fetch:weather:all'], /fetch:weather; npm run fetch:geosphere/);
        assert.match(pkg.scripts['fetch:all'], /fetch:weather:all/);
        assert.doesNotMatch(pkg.scripts['fetch:all'], /fetch:weather fetch|fetch:geosphere/);
        for (const f of ['fetch_weather.js', 'fetch_geosphere.js', 'fetch_uploads.js']) {
            const src = fs.readFileSync(path.join(__dirname, f), 'utf8');
            assert.doesNotMatch(src, /process\.exit\(1\)/, `${f} must be non-blocking`);
        }
        // Uploads fetched once: in fetch:all, not in build (checked above).
        assert.match(pkg.scripts['fetch:all'], /fetch:uploads/);
    });

    console.log(`\n${passed} robustness tests passed.`);
})().catch(e => {
    console.error(e);
    process.exit(1);
});
