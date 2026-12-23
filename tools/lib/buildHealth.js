'use strict';
/**
 * Per-builder outcome tracking for tools/build.js.
 *
 * Design (exit behaviour): a single builder failure must not kill the
 * whole update/commit -- the other sections are still worth publishing
 * -- but it must be visible. So build.js records every builder outcome
 * here, writes them to archive/health.json with status 'degraded' when
 * anything failed, logs a loud summary, and still exits 0 for partial
 * failure. It exits non-zero only when nothing succeeded, or when the
 * health file itself could not be written (in which case there is no
 * honest in-repo signal to commit, so a red run is the signal and the
 * last-good site stays up).
 */

function errorMessage(e) {
    return (e && e.message) ? e.message : String(e);
}

/**
 * Run one builder, recording its outcome instead of swallowing errors.
 * Never throws: resolves to the outcome object pushed onto `results`.
 */
async function runBuilder(results, name, fn, logger) {
    const started = Date.now();
    // Reserve the slot up front so parallel builders are reported in
    // registration order, not completion order (stable health diffs).
    const slot = results.length;
    results.push(null);
    if (logger) logger.info(`Running ${name}...`);
    try {
        await fn();
        const outcome = {
            name,
            status: 'ok',
            durationSeconds: (Date.now() - started) / 1000
        };
        results[slot] = outcome;
        return outcome;
    } catch (e) {
        const outcome = {
            name,
            status: 'failed',
            error: errorMessage(e),
            durationSeconds: (Date.now() - started) / 1000
        };
        results[slot] = outcome;
        if (logger) logger.error(`Error in ${name}:`, e);
        return outcome;
    }
}

/** Record a failure that was handled inline (build continued anyway). */
function recordFailure(results, name, error) {
    const outcome = { name, status: 'failed', error: errorMessage(error), durationSeconds: 0 };
    results.push(outcome);
    return outcome;
}

function failedBuilders(results) {
    return results.filter(r => r && r.status === 'failed').map(r => r.name);
}

/**
 * Build the health.json payload.
 *
 * Backward compatibility: `status`, `lastBuild`, `builders` and
 * `durationSeconds` keep their previous names/types (`builders` stays
 * the legacy phase-descriptor map; `status` is still 'ok' on a clean
 * build, now 'degraded' instead of a hardcoded 'ok' when a builder
 * failed). Per-builder detail is added under `builderResults` /
 * `failedBuilders` rather than changing the shape of `builders`.
 */
function summarizeHealth(results, { lastBuild, durationSeconds, phases }) {
    const failed = failedBuilders(results);
    return {
        status: failed.length > 0 ? 'degraded' : 'ok',
        lastBuild,
        builders: phases,
        builderResults: results.filter(Boolean),
        failedBuilders: failed,
        durationSeconds
    };
}

/**
 * Exit code for the build process. Partial failure exits 0 so the
 * workflow still commits the sections that built plus the degraded
 * health file. Non-zero only if every builder failed (nothing worth
 * committing) or health.json could not be written.
 */
function exitCodeFor(results, { healthWritten }) {
    if (!healthWritten) return 1;
    const done = results.filter(Boolean);
    if (done.length > 0 && done.every(r => r.status === 'failed')) return 1;
    return 0;
}

module.exports = { runBuilder, recordFailure, failedBuilders, summarizeHealth, exitCodeFor };
