'use strict';
// Tests for PDF content comparison in tools/pdf_fetcher.js.
// Run: npm run test:pdf
//
// The per-region PDF endpoints regenerate the PDF on every request
// (CreationDate/ModDate, XMP packet, object order all differ), so
// update detection must compare bulletin content, not bytes. These
// tests build synthetic PDFs with the same regeneration noise.
const assert = require('assert');
const zlib = require('zlib');
const { pdfContentFingerprint, pdfsContentEqual } = require('./pdf_fetcher');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log(`ok - ${name}`); }

// Minimal PDF with the given stream objects, in the given order.
function makePdf(streams, creationDate) {
    const parts = [Buffer.from('%PDF-1.7\n')];
    streams.forEach((content, i) => {
        const compressed = zlib.deflateSync(content);
        parts.push(Buffer.from(
            `${i + 1} 0 obj\n<</Length ${compressed.length}/Filter/FlateDecode>>\nstream\n`));
        parts.push(compressed);
        parts.push(Buffer.from('\nendstream\nendobj\n'));
    });
    parts.push(Buffer.from(
        `99 0 obj\n<</CreationDate(D:${creationDate})/ModDate(D:${creationDate})>>\nendobj\n%%EOF\n`));
    return Buffer.concat(parts);
}

const xmp = date => Buffer.from(
    `<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>\n<x:xmpmeta xmlns:x="adobe:ns:meta/">` +
    `<rdf:RDF><rdf:Description><xmp:CreateDate>${date}</xmp:CreateDate></rdf:Description></rdf:RDF></x:xmpmeta>`);
const page = text => Buffer.from(`BT /F1 12 Tf (${text}) Tj ET`);
const font = Buffer.from('fake-font-program-bytes');

const original = makePdf([page('Danger level 2'), font, xmp('2026-12-26T17:00:00+01:00')], '20261226185937');
// Same bulletin, regenerated: different dates, XMP, object order.
const regenerated = makePdf([xmp('2026-12-27T21:23:17+01:00'), font, page('Danger level 2')], '20261227222317');
// Genuine update: page content changed.
const updated = makePdf([page('Danger level 3 may be reached'), font, xmp('2026-12-24T07:31:00+01:00')], '20261224073100');

test('regenerated identical bulletin is content-equal despite different bytes', () => {
    assert.ok(!original.equals(regenerated));
    assert.ok(pdfsContentEqual(original, regenerated));
    assert.strictEqual(pdfContentFingerprint(original), pdfContentFingerprint(regenerated));
});

test('genuine content change is not content-equal', () => {
    assert.ok(!pdfsContentEqual(original, updated));
    assert.notStrictEqual(pdfContentFingerprint(original), pdfContentFingerprint(updated));
});

test('byte-identical PDFs are content-equal', () => {
    assert.ok(pdfsContentEqual(original, Buffer.from(original)));
});

test('unparseable input has no fingerprint and is not silently equal', () => {
    const junk = Buffer.from('%PDF-1.7 no streams here');
    assert.strictEqual(pdfContentFingerprint(junk), null);
    assert.ok(!pdfsContentEqual(original, junk));
    assert.ok(!pdfsContentEqual(junk, Buffer.from('%PDF-1.7 different junk')));
});

test('uncompressed streams are fingerprinted too', () => {
    const raw = Buffer.concat([
        Buffer.from('%PDF-1.7\n1 0 obj\n<</Length 11>>\nstream\nhello world\nendstream\nendobj\n%%EOF\n')
    ]);
    const rawRegen = Buffer.concat([
        Buffer.from('%PDF-1.7\n1 0 obj\n<</CreationDate(D:20261228000000)>>\nendobj\n' +
            '2 0 obj\n<</Length 11>>\nstream\nhello world\nendstream\nendobj\n%%EOF\n')
    ]);
    assert.ok(pdfsContentEqual(raw, rawRegen));
});

console.log(`\n${passed} pdf-version tests passed`);
