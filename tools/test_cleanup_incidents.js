'use strict';
/**
 * Cleanup regression tests: incident page rendering (no network, no writes).
 * Covers legacy LAWIS { id, text } size/type fields rendering as
 * "[object Object]", "N/A" elevation/incline/aspect, undecoded numeric
 * nearby-profile aspects, and the removal of the hard-coded incident
 * exclusion list (all records in data/incidents.json must render).
 * Run: node tools/test_cleanup_incidents.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const {
    formatIncidentValue,
    decodeAspect,
    normalizeIncidentForDisplay,
    stripMissingMetaItems,
    isRenderableIncident
} = require('./lib/builders/buildIncidentPages');
const { generateIncidentPage } = require('./lib/templates');

let passed = 0;
function check(name, fn) {
    fn();
    passed++;
    console.log(`ok - ${name}`);
}

// --- Structured legacy size/type flatten to human text ---
check('legacy { id, text } size/type render as text, not [object Object]', () => {
    assert.strictEqual(formatIncidentValue({ id: 2, text: '2: medium avalanche' }), '2: medium avalanche');
    assert.strictEqual(formatIncidentValue({ id: 1, text: 'slab' }), 'slab');
    assert.strictEqual(formatIncidentValue({ id: 3, text: 'loose' }), 'loose');
});

check('plain string values pass through (avalanche.report records)', () => {
    assert.strictEqual(formatIncidentValue('medium'), 'medium');
    assert.strictEqual(formatIncidentValue('slab'), 'slab');
    assert.strictEqual(formatIncidentValue('person'), 'person');
});

check('missing / unknown values normalise to null (omitted, not shown)', () => {
    for (const v of [null, undefined, '', '-', 'unknown', 'Unknown',
        { id: 6, text: 'unknown' }, { id: 4, text: 'unknown' }, { id: 0, text: null }, {}]) {
        assert.strictEqual(formatIncidentValue(v), null, `expected null for ${JSON.stringify(v)}`);
    }
});

// --- Aspect decoding ---
check('numeric aspect codes decode to compass directions', () => {
    assert.strictEqual(decodeAspect(1), 'N');
    assert.strictEqual(decodeAspect(2), 'NE');
    assert.strictEqual(decodeAspect('4'), 'SE');
    assert.strictEqual(decodeAspect(8), 'NW');
    assert.strictEqual(decodeAspect('NE'), 'NE');
    assert.strictEqual(decodeAspect({ id: 6, text: 'SW' }), 'SW');
    assert.strictEqual(decodeAspect({ id: 3 }), 'E');
});

check('missing / unknown aspect decodes to null', () => {
    for (const v of [null, undefined, '', '-', 'unknown', 9, { id: 9, text: 'unknown' }]) {
        assert.strictEqual(decodeAspect(v), null, `expected null for ${JSON.stringify(v)}`);
    }
});

// --- Whole-record normalisation ---
const legacy = {
    id: 9527,
    date: '2019-01-06 14:30:00',
    location: 'Schoppernau: Diedamskopf',
    details: {
        comments: 'legacy text',
        location: { elevation: 1540, slope_angle: 40, aspect: { id: 4, text: 'SE' } },
        avalanche: {
            size: { id: 2, text: '2: medium avalanche' },
            type: { id: 1, text: 'slab' },
            release: { id: 1, text: 'artificial' }
        }
    }
};

check('legacy record: size/type flattened, elevation/incline/aspect lifted', () => {
    const display = normalizeIncidentForDisplay(legacy);
    assert.strictEqual(display.details.avalanche.size, '2: medium avalanche');
    assert.strictEqual(display.details.avalanche.type, 'slab');
    assert.strictEqual(display.elevation, 1540);
    assert.strictEqual(display.incline, 40);
    assert.strictEqual(display.aspect, 'SE');
    // Source record must not be mutated.
    assert.deepStrictEqual(legacy.details.avalanche.size, { id: 2, text: '2: medium avalanche' });
    assert.strictEqual(legacy.elevation, undefined);
});

check('unknown size/type with nothing else displayable drops the block', () => {
    const display = normalizeIncidentForDisplay({
        id: 10872,
        date: '2024-01-16 12:04:00',
        location: 'Gaichtspitze',
        details: {
            comments: 'text',
            location: { elevation: null, slope_angle: null, aspect: { id: 9, text: 'unknown' } },
            avalanche: { size: { id: 6, text: 'unknown' }, type: { id: 4, text: 'unknown' } }
        }
    });
    assert.strictEqual(display.details.avalanche, undefined);
    assert.strictEqual(display.elevation, undefined);
    assert.strictEqual(display.incline, undefined);
    assert.strictEqual(display.aspect, undefined);
});

check('new avalanche.report record passes through unchanged in substance', () => {
    const display = normalizeIncidentForDisplay({
        id: 'uuid',
        date: '2026-12-12 10:01:00',
        location: 'Fellhorn',
        elevation: 1780,
        incline: 37,
        aspect: 'E',
        details: {
            avalanche: { size: 'medium', type: 'slab', trigger: 'person', dangerRating: 'considerable' }
        }
    });
    assert.strictEqual(display.elevation, 1780);
    assert.strictEqual(display.incline, 37);
    assert.strictEqual(display.aspect, 'E');
    assert.strictEqual(display.details.avalanche.size, 'medium');
    assert.strictEqual(display.details.avalanche.trigger, 'person');
    assert.strictEqual(display.details.avalanche.dangerRating, 'considerable');
});

check('record with no detail fields does not throw', () => {
    const display = normalizeIncidentForDisplay({ id: 1, date: '2026-01-01 00:00:00', location: 'X' });
    assert.strictEqual(display.elevation, undefined);
    assert.strictEqual(display.aspect, undefined);
});

// --- N/A meta items are omitted, real values kept ---
check('stripMissingMetaItems omits N/A items and keeps real ones', () => {
    const html = [
        '<div class="meta-item"><strong>Elevation:</strong> N/A</div>',
        '<div class="meta-item"><strong>Incline:</strong> 40°</div>',
        '<div class="meta-item"><strong>Aspect:</strong> N/A</div>',
        '<div class="meta-item"><strong>Location:</strong> Fellhorn</div>'
    ].join('\n');
    const stripped = stripMissingMetaItems(html);
    assert.ok(!stripped.includes('N/A'));
    assert.ok(stripped.includes('Incline:</strong> 40°'));
    assert.ok(stripped.includes('Location:</strong> Fellhorn'));
});

// --- No hard-coded exclusions; filter keeps real records ---
check('builder source contains no exclusion list or excluded IDs', () => {
    const src = fs.readFileSync(
        path.join(__dirname, 'lib', 'builders', 'buildIncidentPages.js'), 'utf8');
    assert.doesNotMatch(src, /excludedIds/);
    for (const id of ['10354', '10791', '10796', '10872']) {
        assert.ok(!src.includes(id), `builder still mentions formerly excluded id ${id}`);
    }
});

check('renderable filter: description, structured detail or images pass', () => {
    assert.strictEqual(isRenderableIncident({ id: 10354, details: { comments: 'x' } }), true);
    assert.strictEqual(isRenderableIncident({ id: 10791, details: { avalanche: { size: 'medium' } } }), true);
    assert.strictEqual(isRenderableIncident({ id: 10796, avalancheReportId: 'uuid' }), true);
    assert.strictEqual(isRenderableIncident({ id: 10872, details: { attachments: [{}] } }), true);
    assert.strictEqual(isRenderableIncident({ id: 1, details: {} }, true), true);
    assert.strictEqual(isRenderableIncident({ id: 1, details: {} }), false);
    assert.strictEqual(isRenderableIncident({ id: 1 }), false);
});

// --- Real data: every incident renders, cleanly ---
check('all incidents in data/incidents.json pass the filter and render clean', () => {
    const incidents = JSON.parse(fs.readFileSync(
        path.join(__dirname, '..', 'data', 'incidents.json'), 'utf8'));
    assert.ok(incidents.length >= 31, `expected at least 31 incidents, got ${incidents.length}`);

    const renderable = incidents.filter(inc => isRenderableIncident(inc, false));
    assert.strictEqual(renderable.length, incidents.length,
        'every stored incident should pass the render filter');

    for (const id of [10354, 10791, 10796, 10872]) {
        assert.ok(renderable.some(inc => String(inc.id) === String(id)),
            `formerly excluded incident ${id} must render`);
    }

    for (const inc of incidents) {
        const html = stripMissingMetaItems(
            generateIncidentPage(normalizeIncidentForDisplay(inc), '', '', '', '../'));
        assert.ok(!html.includes('[object Object]'), `incident ${inc.id} renders [object Object]`);
        assert.ok(!html.includes('N/A'), `incident ${inc.id} renders N/A`);
        assert.doesNotMatch(html, /Aspect: \d/, `incident ${inc.id} renders undecoded aspect`);
        assert.doesNotMatch(html, /(Size|Type|Trigger): unknown/,
            `incident ${inc.id} renders unknown size/type/trigger`);
    }
});

console.log(`\n${passed} cleanup incident tests passed.`);
