'use strict';

/**
 * avalanche.report incident/profile mapping and preservation merges.
 *
 * LAWIS ended its lifecycle and its v2_3 API is a frozen 2025 snapshot.
 * The documented successor is the avalanche.report API (plain GET, no
 * sign-in). Incidents are served per warning-service host; profiles are
 * served by one export endpoint on avalanche.report.
 *
 * Preservation rule (Lance, 23 Dec 2026): always preserve incidents.
 * Merges here are therefore unions: a fetched record may enrich or match
 * a locally held record, but no local record is ever dropped because an
 * API stopped returning it, changed geography, or failed.
 */

const STRICT_MICRO_REGIONS = ['AT-07-01', 'AT-08-01', 'DE-BY-11', 'DE-BY-12'];

const INCIDENT_HOSTS = [
    { region: 'AT-07', host: 'https://avalanche.report' },
    { region: 'AT-08', host: 'https://at-08.lawinen-warnung.eu' },
    { region: 'DE-BY', host: 'https://de-by.lawinen-warnung.eu' }
];

const REGION_SLUG = {
    'DE-BY-11': 'allgau-prealps',
    'DE-BY-12': 'allgau-alps-central',
    'AT-08-01': 'allgau-alps-west',
    'AT-07-01': 'allgau-alps-east'
};

const ASPECT_ID = { N: 1, NE: 2, E: 3, SE: 4, S: 5, SW: 6, W: 7, NW: 8 };

/** Season start year for a date (Sep onwards = that year's season). */
function seasonYearFor(date) {
    const d = date instanceof Date ? date : new Date(date);
    return d.getUTCMonth() >= 8 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
}

/** Format a UTC instant as Europe/Berlin local "YYYY-MM-DD HH:mm:ss". */
function toBerlinLocal(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return null;
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/Berlin',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hour12: false
    }).formatToParts(d).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
    const hour = parts.hour === '24' ? '00' : parts.hour;
    return `${parts.year}-${parts.month}-${parts.day} ${hour}:${parts.minute}:${parts.second}`;
}

/** Parse a legacy local "YYYY-MM-DD HH:mm:ss" string to epoch ms (naive). */
function parseLocalNaive(str) {
    if (!str) return NaN;
    return Date.parse(String(str).replace(' ', 'T') + 'Z');
}

function coordsClose(aLat, aLon, bLat, bLon, tol = 0.002) {
    return [aLat, aLon, bLat, bLon].every(v => typeof v === 'number' && isFinite(v)) &&
        Math.abs(aLat - bLat) <= tol && Math.abs(aLon - bLon) <= tol;
}

/**
 * Map one avalanche.report incident payload to the site's incident schema.
 * Description text may be empty in the new API; structured avalanche /
 * involvement detail is kept under details so pages can still show it.
 */
function mapIncident(raw) {
    const p = (raw && raw.publicData) || {};
    const desc = p.incidentDescription || {};
    const comments = desc.de || desc.en || '';
    return {
        id: raw.id,
        avalancheReportId: raw.id,
        source: 'avalanche.report',
        date: toBerlinLocal(p.dateTime),
        location: p.location || 'Unknown location',
        avalancheRegion: p.avalancheRegion || null,
        lat: typeof p.latitude === 'number' ? p.latitude : null,
        lon: typeof p.longitude === 'number' ? p.longitude : null,
        elevation: p.startZoneElevation != null ? p.startZoneElevation : null,
        incline: p.startZoneIncline != null ? p.startZoneIncline : null,
        aspect: p.startZoneAspect || null,
        url: 'https://lawinen.report/incidents',
        publishedAt: raw.publishedAt || null,
        details: {
            comments,
            comments_en: desc.en || null,
            images: [],
            attachments: Array.isArray(p.attachments) ? p.attachments : [],
            avalanche: {
                size: p.avalancheSize || null,
                type: p.avalancheType || null,
                trigger: p.trigger || null,
                remoteTriggering: p.remoteTriggering || null,
                slabWidth: p.slabWidth != null ? p.slabWidth : null,
                crownDepthAvg: p.crownDepthAvg != null ? p.crownDepthAvg : null,
                dangerRating: p.dangerRating || null,
                problems: p.avalancheProblems || [],
                relevantProblem: p.relevantAvalancheProblem || null,
                startZoneAspect: p.startZoneAspect || null,
                startZoneElevation: p.startZoneElevation != null ? p.startZoneElevation : null,
                startZoneIncline: p.startZoneIncline != null ? p.startZoneIncline : null
            },
            involved: p.involvementsFatalitiesBurials || null,
            personInvolvement: p.personInvolvement || null,
            reportStatus: p.reportStatus || null
        },
        linked_profiles: []
    };
}

/** True when a mapped new incident is the same event as a local record. */
function incidentMatchesLocal(mapped, local) {
    if (!mapped || !local) return false;
    if (String(local.id) === String(mapped.id)) return true;
    if (local.avalancheReportId && String(local.avalancheReportId) === String(mapped.id)) return true;
    // Legacy LAWIS records have no UUID in the new API; they match exactly
    // on local datetime + coordinates (verified for the 2025/26 records).
    if (mapped.date === local.date &&
        coordsClose(mapped.lat, mapped.lon, local.lat, local.lon)) return true;
    // Some legacy timestamps are an hour out (e.g. Ifen-Kellerloch
    // 11:38 local vs 09:38 UTC in January) but coordinates are exact.
    return String(mapped.date).slice(0, 10) === String(local.date).slice(0, 10) &&
        coordsClose(mapped.lat, mapped.lon, local.lat, local.lon, 0.0005);
}

/**
 * Union-merge fetched incidents into local incidents.
 * - Local records are never dropped (superset guarantee).
 * - A fetched record matching a local one enriches it in place, keeping
 *   the local id (stable page URLs), images, comments and linked profiles.
 * - Unmatched fetched records are added only if their micro-region is in
 *   the strict site set; matching itself is geography-blind so legacy
 *   records just outside the strict set (e.g. AT-08-02) still dedupe.
 */
function mergeIncidents(localIncidents, fetchedRaw) {
    const local = Array.isArray(localIncidents) ? localIncidents : [];
    const merged = local.map(inc => ({ ...inc }));
    const stats = { matched: 0, added: 0, skippedOutOfArea: 0 };

    for (const raw of fetchedRaw || []) {
        const mapped = mapIncident(raw);
        if (!mapped.date) continue;
        const idx = merged.findIndex(inc => incidentMatchesLocal(mapped, inc));
        if (idx >= 0) {
            const existing = merged[idx];
            const details = { ...(existing.details || {}) };
            // Keep local comments/images; fill gaps from the new payload.
            if (!details.comments && mapped.details.comments) details.comments = mapped.details.comments;
            if (!details.comments_en && mapped.details.comments_en) details.comments_en = mapped.details.comments_en;
            if (!Array.isArray(details.images) || details.images.length === 0) {
                details.images = mapped.details.images;
            }
            if (!details.attachments && mapped.details.attachments.length) {
                details.attachments = mapped.details.attachments;
            }
            if (!details.avalanche) details.avalanche = mapped.details.avalanche;
            if (!details.involved) details.involved = mapped.details.involved;
            merged[idx] = {
                ...existing,
                avalancheReportId: mapped.avalancheReportId,
                source: existing.source || mapped.source,
                avalancheRegion: existing.avalancheRegion || mapped.avalancheRegion,
                elevation: existing.elevation != null ? existing.elevation : mapped.elevation,
                incline: existing.incline != null ? existing.incline : mapped.incline,
                aspect: existing.aspect || mapped.aspect,
                details,
                linked_profiles: existing.linked_profiles || []
            };
            stats.matched++;
        } else if (STRICT_MICRO_REGIONS.includes(mapped.avalancheRegion)) {
            merged.push(mapped);
            stats.added++;
        } else {
            stats.skippedOutOfArea++;
        }
    }

    merged.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    return { incidents: merged, stats };
}

/** Assert every local incident id survives a merge. Throws if not. */
function assertIncidentSuperset(before, after) {
    const afterIds = new Set((after || []).map(i => String(i.id)));
    const missing = (before || []).filter(i => !afterIds.has(String(i.id)));
    if (missing.length > 0) {
        throw new Error(`Preservation guard: merge would drop ${missing.length} local incident(s): ` +
            missing.map(i => i.id).join(', '));
    }
    return true;
}

/** Legacy LAWIS numeric id embedded in a migrated profile id, or null. */
function legacyProfileId(id) {
    const m = String(id || '').match(/-L(\d+)$/);
    return m ? parseInt(m[1], 10) : null;
}

/** Map one profiles-export JSON summary to the site's profile schema. */
function mapProfile(raw) {
    const legacyId = legacyProfileId(raw.id);
    const aspectId = ASPECT_ID[String(raw.aspect || '').toUpperCase()] || null;
    return {
        profil_id: raw.id,
        id: raw.id,
        legacy_id: legacyId,
        source: 'avalanche.report',
        avalancheRegion: raw.regionId || null,
        region: raw.region || null,
        datum: toBerlinLocal(raw.dateTime),
        ort: raw.location || `Profile ${raw.id}`,
        location: raw.location || null,
        seehoehe: raw.elevation != null ? raw.elevation : null,
        elevation: raw.elevation != null ? raw.elevation : null,
        latitude: raw.latitude != null ? raw.latitude : null,
        longitude: raw.longitude != null ? raw.longitude : null,
        hangneigung: raw.slopeAngleDeg != null ? raw.slopeAngleDeg : null,
        neigung: raw.slopeAngleDeg != null ? raw.slopeAngleDeg : null,
        slope: raw.slopeAngleDeg != null ? raw.slopeAngleDeg : null,
        exposition: aspectId,
        exposition_id: aspectId,
        aspect: raw.aspect || null,
        snowHeight: raw.snowHeight != null ? raw.snowHeight : null,
        ectScore: raw.ectScore || null,
        rbScore: raw.rbScore || null,
        kbtScore: raw.kbtScore || null,
        stability: raw.stability || null,
        // No ready-made graphic endpoint exists; link out to the profiles app.
        external_url: 'https://lawinen.report/profiles'
    };
}

function profileKey(p) {
    return String(p.profil_id || p.id);
}

/**
 * Union-merge fetched profiles into the local recent-profiles list.
 * Local records are preserved when they are incident-linked, legacy
 * LAWIS records, or still inside the recent window; fetched records are
 * added only for the strict micro-regions inside the window. An empty
 * fetched list therefore keeps last-good data untouched.
 */
function mergeRecentProfiles(localProfiles, fetchedRaw, options = {}) {
    const now = options.now ? new Date(options.now) : new Date();
    const windowDays = options.windowDays || 21;
    const linkedIds = new Set((options.linkedIds || []).map(String));
    const cutoff = now.getTime() - windowDays * 24 * 60 * 60 * 1000;
    const stats = { matched: 0, added: 0, preserved: 0, agedOut: 0 };

    const byKey = new Map();
    for (const p of localProfiles || []) {
        const key = profileKey(p);
        const legacy = typeof p.profil_id === 'number' || p.legacy_id != null;
        const linked = linkedIds.has(key) || (p.legacy_id != null && linkedIds.has(String(p.legacy_id)));
        const recent = parseLocalNaive(p.datum) >= cutoff;
        if (legacy || linked || recent) {
            byKey.set(key, { ...p });
            if (!recent) stats.preserved++;
        } else {
            stats.agedOut++;
        }
    }

    for (const raw of fetchedRaw || []) {
        const mapped = mapProfile(raw);
        if (!mapped.datum) continue;
        // Match local by new id or embedded legacy id.
        let key = null;
        if (byKey.has(mapped.id)) key = mapped.id;
        else if (mapped.legacy_id != null && byKey.has(String(mapped.legacy_id))) key = String(mapped.legacy_id);
        if (key) {
            const existing = byKey.get(key);
            byKey.set(key, {
                ...mapped,
                ...existing,
                avalancheReportId: mapped.id,
                avalancheRegion: existing.avalancheRegion || mapped.avalancheRegion,
                external_url: existing.external_url || mapped.external_url
            });
            stats.matched++;
        } else if (STRICT_MICRO_REGIONS.includes(mapped.avalancheRegion) &&
            parseLocalNaive(mapped.datum) >= cutoff) {
            byKey.set(mapped.id, mapped);
            stats.added++;
        }
    }

    const profiles = [...byKey.values()]
        .sort((a, b) => String(b.datum).localeCompare(String(a.datum)));
    return { profiles, stats };
}

module.exports = {
    STRICT_MICRO_REGIONS,
    INCIDENT_HOSTS,
    REGION_SLUG,
    seasonYearFor,
    toBerlinLocal,
    parseLocalNaive,
    mapIncident,
    incidentMatchesLocal,
    mergeIncidents,
    assertIncidentSuperset,
    legacyProfileId,
    mapProfile,
    mergeRecentProfiles
};
