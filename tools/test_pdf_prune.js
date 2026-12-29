'use strict';
// Tests for tools/lib/prunePdfVersions.js. Run: npm run test:prune
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { pruneFalsePdfVersions, seasonStart } = require('./lib/prunePdfVersions');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log(`ok - ${name}`); }

function makePdf(text, creationDate) {
    const content = zlib.deflateSync(Buffer.from(`BT /F1 12 Tf (${text}) Tj ET`));
    return Buffer.concat([
        Buffer.from('%PDF-1.7\n1 0 obj\n<</Length ' + content.length + '/Filter/FlateDecode>>\nstream\n'),
        content,
        Buffer.from(`\nendstream\nendobj\n99 0 obj\n<</CreationDate(D:${creationDate})>>\nendobj\n%%EOF\n`)
    ]);
}

const quiet = { info() {}, warn() {}, error() {} };
const NOW = new Date('2026-12-29T14:00:00Z');

function fixture(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-prune-'));
    const pdfsDir = path.join(root, 'data', 'pdfs');
    const archiveDir = path.join(root, 'archive');
    for (const [rel, buf] of Object.entries(files)) {
        const dest = path.join(root, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, buf);
    }
    return { root, pdfsDir, archiveDir };
}
const exists = (root, rel) => fs.existsSync(path.join(root, rel));

test('season start is 1 July of the containing season', () => {
    assert.strictEqual(seasonStart(new Date('2026-12-29T00:00:00Z')), '2026-07-01');
    assert.strictEqual(seasonStart(new Date('2027-03-01T00:00:00Z')), '2026-07-01');
    assert.strictEqual(seasonStart(new Date('2027-07-01T00:00:00Z')), '2027-07-01');
});

test('false version deleted from data and archive; genuine and base kept', () => {
    const base = makePdf('Danger level 2', '20261226170000');
    const falseV2 = makePdf('Danger level 2', '20261227210000'); // regenerated
    const genuine = makePdf('Danger level 3 may be reached', '20261224073100');
    const { root, pdfsDir, archiveDir } = fixture({
        'data/pdfs/east/2026-12-27.pdf': base,
        'data/pdfs/east/2026-12-27_20261226-1600_v2.pdf': falseV2,
        'archive/east/2026-12/2026-12-27_20261226-1600_v2.pdf': falseV2,
        'data/pdfs/east/2026-12-24.pdf': base,
        'data/pdfs/east/2026-12-24_20261224-0631_v2.pdf': genuine,
        'archive/east/2026-12/2026-12-24_20261224-0631_v2.pdf': genuine
    });
    const { deleted } = pruneFalsePdfVersions({ pdfsDir, archiveDir, now: NOW, logger: quiet });
    assert.strictEqual(deleted.length, 2);
    assert.ok(!exists(root, 'data/pdfs/east/2026-12-27_20261226-1600_v2.pdf'));
    assert.ok(!exists(root, 'archive/east/2026-12/2026-12-27_20261226-1600_v2.pdf'));
    assert.ok(exists(root, 'data/pdfs/east/2026-12-27.pdf'));
    assert.ok(exists(root, 'data/pdfs/east/2026-12-24_20261224-0631_v2.pdf'));
    assert.ok(exists(root, 'archive/east/2026-12/2026-12-24_20261224-0631_v2.pdf'));

    // Idempotent: second run is a no-op.
    const again = pruneFalsePdfVersions({ pdfsDir, archiveDir, now: NOW, logger: quiet });
    assert.strictEqual(again.deleted.length, 0);
});

test('unparseable version is never deleted', () => {
    const { root, pdfsDir, archiveDir } = fixture({
        'data/pdfs/east/2026-12-27.pdf': makePdf('Danger level 2', '20261226170000'),
        'data/pdfs/east/2026-12-27_20261226-1600_v2.pdf': Buffer.from('%PDF-1.7 no streams here')
    });
    const { deleted } = pruneFalsePdfVersions({ pdfsDir, archiveDir, now: NOW, logger: quiet });
    assert.strictEqual(deleted.length, 0);
    assert.ok(exists(root, 'data/pdfs/east/2026-12-27_20261226-1600_v2.pdf'));
});

test('previous season is untouched, even if duplicate', () => {
    const base = makePdf('Danger level 2', '20260326170000');
    const dup = makePdf('Danger level 2', '20260327210000');
    const { root, pdfsDir, archiveDir } = fixture({
        'data/pdfs/east/2026-03-27.pdf': base,
        'data/pdfs/east/2026-03-27_20260326-1600_v2.pdf': dup
    });
    const { deleted } = pruneFalsePdfVersions({ pdfsDir, archiveDir, now: NOW, logger: quiet });
    assert.strictEqual(deleted.length, 0);
    assert.ok(exists(root, 'data/pdfs/east/2026-03-27_20260326-1600_v2.pdf'));
});

test('duplicate of a genuine update: earliest version kept, later duplicate pruned', () => {
    const { root, pdfsDir, archiveDir } = fixture({
        'data/pdfs/east/2026-12-24.pdf': makePdf('Danger level 2', '20261223170000'),
        'data/pdfs/east/2026-12-24_20261224-0631_v2.pdf': makePdf('Danger level 3', '20261224073100'),
        'data/pdfs/east/2026-12-24_20261224-0631_v3.pdf': makePdf('Danger level 3', '20261224120000')
    });
    const { deleted } = pruneFalsePdfVersions({ pdfsDir, archiveDir, now: NOW, logger: quiet });
    assert.strictEqual(deleted.length, 1);
    assert.ok(exists(root, 'data/pdfs/east/2026-12-24_20261224-0631_v2.pdf'));
    assert.ok(!exists(root, 'data/pdfs/east/2026-12-24_20261224-0631_v3.pdf'));
});

test('no base file: earliest version kept, duplicate pruned', () => {
    const { root, pdfsDir, archiveDir } = fixture({
        'data/pdfs/east/2026-12-28_20261227-1600.pdf': makePdf('Danger level 2', '20261227170000'),
        'data/pdfs/east/2026-12-28_20261227-1600_v2.pdf': makePdf('Danger level 2', '20261228120000')
    });
    const { deleted } = pruneFalsePdfVersions({ pdfsDir, archiveDir, now: NOW, logger: quiet });
    assert.strictEqual(deleted.length, 1);
    assert.ok(exists(root, 'data/pdfs/east/2026-12-28_20261227-1600.pdf'));
});

console.log(`\n${passed} pdf-prune tests passed`);
