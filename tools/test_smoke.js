const fs = require('fs');
const path = require('path');
const { PATHS, REGION_CONFIG } = require('./lib/config');

console.log("💨 Running Smoke Test...");

let errors = [];

function assert(condition, message) {
    if (!condition) {
        console.error(`❌ ${message}`);
        errors.push(message);
    } else {
        console.log(`✅ ${message}`);
    }
}

function checkJson(filePath, label) {
    try {
        if (!fs.existsSync(filePath)) {
            assert(false, `Missing JSON file: ${label} (${filePath})`);
            return;
        }
        const content = fs.readFileSync(filePath, 'utf8');
        JSON.parse(content);
        assert(true, `Valid JSON: ${label}`);
    } catch (e) {
        assert(false, `Corrupt JSON: ${label} - ${e.message}`);
    }
}

// 1. Check Directories
assert(fs.existsSync(PATHS.data), "Data directory exists");
assert(fs.existsSync(PATHS.archive), "Archive directory exists");

// 2. Check Core Data Files
checkJson(PATHS.weatherStations, "Weather Stations");
checkJson(PATHS.incidents, "Incidents");
checkJson(PATHS.weatherArchive, "Weather Reports");

// 3. Check Archive Output
Object.keys(REGION_CONFIG).forEach(regionSlug => {
    const regionDir = path.join(PATHS.archive, regionSlug);
    const indexFile = path.join(regionDir, 'index.html');
    assert(fs.existsSync(indexFile), `Region archive exists: ${regionSlug}`);
});

const mainIndex = path.join(PATHS.archive, 'index.html');
assert(fs.existsSync(mainIndex), "Main index.html exists");

// Note: archive/_headers does not exist (GitHub Pages ignores
// _headers; the root copy is a Cloudflare leftover). Do not assert it.

const healthFile = path.join(PATHS.archive, 'health.json');
checkJson(healthFile, "Health Check");
try {
    const health = JSON.parse(fs.readFileSync(healthFile, 'utf8'));
    assert(['ok', 'degraded'].includes(health.status),
        `Health status is ok/degraded (got: ${health.status})`);
    // builderResults is present from the first build after per-builder
    // health landed; validate its shape when present.
    if (health.builderResults !== undefined) {
        assert(Array.isArray(health.builderResults), "Health builderResults is an array");
        const failed = (health.builderResults || [])
            .filter(r => r.status === 'failed').map(r => r.name);
        assert(
            (failed.length === 0) === (health.status === 'ok'),
            `Health status matches builder outcomes (status: ${health.status}, failed: ${failed.join(', ') || 'none'})`);
    }
} catch (e) {
    assert(false, `Health Check shape: ${e.message}`);
}

// Summary
console.log("\n--------------------------------");
if (errors.length > 0) {
    console.error(`💥 Smoke Test FAILED with ${errors.length} errors.`);
    process.exit(1);
} else {
    console.log("✨ All Systems Operational. Smoke Test PASSED.");
    process.exit(0);
}
