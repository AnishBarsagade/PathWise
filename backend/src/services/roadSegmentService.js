/**
 * PathWise Road Segment Service
 *
 * Handles zone normalization, scenario/effective-date filtering, score and
 * schema validation, demo seeding payload preparation, and edge-factor payload
 * construction for Nagpur road segments.
 */

const fs = require('fs');
const path = require('path');
const { zones: DEMO_ZONES, demoRoadSegments } = require('../data/demoData');

const DEFAULT_DELIVERIES_CSV_PATH = path.resolve(__dirname, '../../../data/deliveries.csv');

const SUPPORTED_SCENARIOS = Object.freeze([
  'baseline',
  'weekday_peak',
  'weekend',
  'monsoon',
  'roadworks',
]);

const SUPPORTED_DIRECTIONS = Object.freeze([
  'bidirectional',
  'one_way',
  'directed',
]);

const SUPPORTED_STATUSES = Object.freeze([
  'active',
  'inactive',
  'closed',
  'maintenance',
]);

const OPERATIONAL_STATUSES = Object.freeze([
  'active',
  'closed',
  'maintenance',
]);

const ROAD_STATUS_POLICY = Object.freeze({
  active: Object.freeze({
    traversable: true,
    restricted: false,
    blocked: false,
    policy: 'normal',
    description: 'Open road segment; use recorded traffic and road-condition scores normally.',
  }),
  maintenance: Object.freeze({
    traversable: true,
    restricted: true,
    blocked: false,
    policy: 'restricted_maintenance',
    description: 'Road segment under maintenance; restricted corridor, must not be treated as an ordinary active road.',
  }),
  closed: Object.freeze({
    traversable: false,
    restricted: true,
    blocked: true,
    policy: 'blocked',
    description: 'Closed road segment; non-traversable corridor.',
  }),
  inactive: Object.freeze({
    traversable: false,
    restricted: true,
    blocked: true,
    policy: 'excluded',
    description: 'Inactive/disabled road-segment record; excluded from operational scenario matching.',
  }),
});

const STATUS_RESOLUTION_PRIORITY = Object.freeze({
  closed: 0,
  maintenance: 1,
  active: 2,
});

const SCORE_MIN = 1;
const SCORE_MAX = 5;

const CANONICAL_ZONE_MAP = (() => {
  const map = new Map();
  const register = (name) => {
    const key = String(name).toLowerCase().replace(/[\s_-]+/g, ' ').trim();
    map.set(key, name);
  };
  for (const [zoneName] of DEMO_ZONES) {
    register(zoneName);
  }
  register('DEPOT');
  return map;
})();

/**
 * Normalize a zone name safely.
 * Returns null for missing, non-string, or blank zones.
 * Canonicalizes known Nagpur zone names (case/whitespace/separator insensitive)
 * and preserves trimmed single-spaced custom zone strings.
 */
function normalizeZone(zone) {
  if (typeof zone !== 'string') return null;
  const cleaned = zone.trim().replace(/\s+/g, ' ');
  if (!cleaned) return null;

  const lookupKey = cleaned.toLowerCase().replace(/[\s_-]+/g, ' ').trim();
  if (CANONICAL_ZONE_MAP.has(lookupKey)) {
    return CANONICAL_ZONE_MAP.get(lookupKey);
  }
  return cleaned;
}

function zoneKey(zone) {
  const normalized = normalizeZone(zone);
  return normalized ? normalized.toLowerCase() : null;
}

/**
 * Validate a finite score in the 1–5 range.
 */
function validateScore(value, fieldName) {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'object') {
    throw new Error(`${fieldName} must be a finite number between ${SCORE_MIN} and ${SCORE_MAX}.`);
  }
  if (typeof value === 'string' && value.trim() === '') {
    throw new Error(`${fieldName} must be a finite number between ${SCORE_MIN} and ${SCORE_MAX}.`);
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < SCORE_MIN || num > SCORE_MAX) {
    throw new Error(`${fieldName} must be a finite number between ${SCORE_MIN} and ${SCORE_MAX}.`);
  }
  return num;
}

function normalizeScenario(scenario, { required = false, defaultValue = 'baseline' } = {}) {
  if (scenario === undefined || scenario === null || (typeof scenario === 'string' && scenario.trim() === '')) {
    if (required) {
      throw new Error(`Scenario is required. Supported scenarios: ${SUPPORTED_SCENARIOS.join(', ')}.`);
    }
    return defaultValue;
  }
  if (typeof scenario !== 'string') {
    throw new Error(`Invalid scenario. Supported scenarios: ${SUPPORTED_SCENARIOS.join(', ')}.`);
  }
  const normalized = scenario.trim().toLowerCase();
  if (!SUPPORTED_SCENARIOS.includes(normalized)) {
    throw new Error(`Unsupported scenario '${scenario}'. Supported scenarios: ${SUPPORTED_SCENARIOS.join(', ')}.`);
  }
  return normalized;
}

function normalizeDirection(direction, { defaultValue = 'bidirectional' } = {}) {
  if (direction === undefined || direction === null || (typeof direction === 'string' && direction.trim() === '')) {
    return defaultValue;
  }
  if (typeof direction !== 'string') {
    throw new Error(`Invalid direction. Supported directions: ${SUPPORTED_DIRECTIONS.join(', ')}.`);
  }
  const normalized = direction.trim().toLowerCase().replace(/-/g, '_');
  if (!SUPPORTED_DIRECTIONS.includes(normalized)) {
    throw new Error(`Unsupported direction '${direction}'. Supported directions: ${SUPPORTED_DIRECTIONS.join(', ')}.`);
  }
  return normalized;
}

function normalizeStatus(status, { defaultValue = 'active' } = {}) {
  if (status === undefined || status === null || (typeof status === 'string' && status.trim() === '')) {
    return defaultValue;
  }
  if (typeof status !== 'string') {
    throw new Error(`Invalid status. Supported statuses: ${SUPPORTED_STATUSES.join(', ')}.`);
  }
  const normalized = status.trim().toLowerCase();
  if (!SUPPORTED_STATUSES.includes(normalized)) {
    throw new Error(`Unsupported status '${status}'. Supported statuses: ${SUPPORTED_STATUSES.join(', ')}.`);
  }
  return normalized;
}

function parseEffectiveDate(value, fieldName) {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    return null;
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error(`${fieldName} must be a valid ISO date.`);
    }
    return value.toISOString();
  }
  if (typeof value !== 'string') {
    throw new Error(`${fieldName} must be a valid ISO date string.`);
  }
  const trimmed = value.trim();
  const timestamp = Date.parse(trimmed);
  if (Number.isNaN(timestamp)) {
    throw new Error(`${fieldName} must be a valid ISO date string.`);
  }
  return new Date(timestamp).toISOString();
}

function validateEffectiveRange(effectiveFrom, effectiveTo) {
  if (effectiveFrom && effectiveTo && Date.parse(effectiveFrom) > Date.parse(effectiveTo)) {
    throw new Error('effective_from cannot be later than effective_to.');
  }
}

function normalizeOptionalText(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new Error('Optional text fields must be strings.');
  }
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function resolveSource(rawSource, isDemo, existingRecord = null) {
  if (rawSource === undefined || rawSource === null || (typeof rawSource === 'string' && rawSource.trim() === '')) {
    if (isDemo) return 'demo';
    return existingRecord && existingRecord.source ? existingRecord.source : 'manual';
  }
  if (typeof rawSource !== 'string') {
    throw new Error('source must be a string.');
  }
  const cleaned = rawSource.trim().toLowerCase();
  if (cleaned === 'live') {
    throw new Error("Road segment records cannot be labelled 'live' without a live external provider.");
  }
  if (isDemo && cleaned !== 'demo') {
    throw new Error("Demo road segments must be labelled with source 'demo'.");
  }
  return rawSource.trim();
}

/**
 * Validate and normalize an incoming create/update payload for CRUD endpoints.
 */
function validateRoadSegmentPayload(body, idFromParams = null, existingRecord = null) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Invalid road segment payload: JSON object expected.');
  }

  const rawId = idFromParams !== null && idFromParams !== undefined ? idFromParams : body.segment_id;
  const segmentId = typeof rawId === 'string' ? rawId.trim() : '';
  if (!segmentId) {
    throw new Error('segment_id is required.');
  }

  const fromZone = normalizeZone(body.from_zone);
  const toZone = normalizeZone(body.to_zone);
  if (!fromZone || !toZone) {
    throw new Error('Both from_zone and to_zone are required and must be non-empty strings.');
  }

  const trafficScore = validateScore(body.traffic_score, 'traffic_score');
  const roadConditionScore = validateScore(body.road_condition_score, 'road_condition_score');

  const scenario = normalizeScenario(
    body.scenario !== undefined ? body.scenario : existingRecord?.scenario,
    { defaultValue: 'baseline' }
  );
  const direction = normalizeDirection(
    body.direction !== undefined ? body.direction : existingRecord?.direction,
    { defaultValue: 'bidirectional' }
  );
  const status = normalizeStatus(
    body.status !== undefined ? body.status : existingRecord?.status,
    { defaultValue: 'active' }
  );

  const effectiveFrom = parseEffectiveDate(
    body.effective_from !== undefined ? body.effective_from : existingRecord?.effective_from,
    'effective_from'
  );
  const effectiveTo = parseEffectiveDate(
    body.effective_to !== undefined ? body.effective_to : existingRecord?.effective_to,
    'effective_to'
  );
  validateEffectiveRange(effectiveFrom, effectiveTo);

  const isDemo = body.is_demo !== undefined
    ? (body.is_demo === true || body.is_demo === 1 || body.is_demo === '1' ? 1 : 0)
    : (existingRecord ? (existingRecord.is_demo ? 1 : 0) : 0);

  const source = resolveSource(body.source, Boolean(isDemo), existingRecord);
  const name = body.name !== undefined ? normalizeOptionalText(body.name) : (existingRecord?.name ?? null);
  const notes = body.notes !== undefined ? normalizeOptionalText(body.notes) : (existingRecord?.notes ?? null);

  return {
    segment_id: segmentId,
    name,
    from_zone: fromZone,
    to_zone: toZone,
    direction,
    scenario,
    traffic_score: trafficScore,
    road_condition_score: roadConditionScore,
    status,
    effective_from: effectiveFrom,
    effective_to: effectiveTo,
    source,
    notes,
    is_demo: isDemo,
  };
}

/**
 * Safely validate an arbitrary stored or input road segment record without throwing.
 * Returns { valid: true, record } or { valid: false, errors }.
 */
function validateStoredRoadSegment(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { valid: false, errors: ['Record is not an object.'] };
  }

  try {
    const segmentId = typeof record.segment_id === 'string' ? record.segment_id.trim() : '';
    if (!segmentId) throw new Error('segment_id is missing.');

    const fromZone = normalizeZone(record.from_zone);
    const toZone = normalizeZone(record.to_zone);
    if (!fromZone || !toZone) throw new Error('from_zone or to_zone is missing.');

    const trafficScore = validateScore(record.traffic_score, 'traffic_score');
    const roadConditionScore = validateScore(record.road_condition_score, 'road_condition_score');
    const scenario = normalizeScenario(record.scenario, { required: true });
    const direction = normalizeDirection(record.direction);
    const status = normalizeStatus(record.status);
    const effectiveFrom = parseEffectiveDate(record.effective_from, 'effective_from');
    const effectiveTo = parseEffectiveDate(record.effective_to, 'effective_to');
    validateEffectiveRange(effectiveFrom, effectiveTo);

    const isDemo = record.is_demo === true || record.is_demo === 1 || record.is_demo === '1' ? 1 : 0;
    const rawSource = typeof record.source === 'string' && record.source.trim()
      ? record.source.trim()
      : (isDemo ? 'demo' : 'manual');
    if (rawSource.toLowerCase() === 'live') {
      throw new Error("Stored record cannot label demo/manual data as 'live'.");
    }

    return {
      valid: true,
      record: {
        segment_id: segmentId,
        name: typeof record.name === 'string' && record.name.trim() ? record.name.trim() : null,
        from_zone: fromZone,
        to_zone: toZone,
        direction,
        scenario,
        traffic_score: trafficScore,
        road_condition_score: roadConditionScore,
        status,
        effective_from: effectiveFrom,
        effective_to: effectiveTo,
        source: rawSource,
        notes: typeof record.notes === 'string' && record.notes.trim() ? record.notes.trim() : null,
        is_demo: isDemo,
        created_at: record.created_at || null,
        updated_at: record.updated_at || null,
      },
    };
  } catch (err) {
    return { valid: false, errors: [err.message] };
  }
}

function isEffectiveAt(record, effectiveAtMs) {
  if (effectiveAtMs === null || effectiveAtMs === undefined) return true;
  if (record.effective_from && Date.parse(record.effective_from) > effectiveAtMs) {
    return false;
  }
  if (record.effective_to && Date.parse(record.effective_to) < effectiveAtMs) {
    return false;
  }
  return true;
}

/**
 * Normalize query parameters for GET /api/road-segments.
 */
function normalizeQueryFilters(query = {}) {
  const filters = {};

  if (typeof query.search === 'string' && query.search.trim()) {
    filters.search = query.search.trim();
  }
  if (query.scenario !== undefined && query.scenario !== '' && query.scenario !== 'all') {
    filters.scenario = normalizeScenario(query.scenario, { required: true });
  }
  if (query.status !== undefined && query.status !== '' && query.status !== 'all') {
    filters.status = normalizeStatus(query.status);
  }
  if (query.direction !== undefined && query.direction !== '' && query.direction !== 'all') {
    filters.direction = normalizeDirection(query.direction);
  }
  if (query.from_zone !== undefined && query.from_zone !== '') {
    const norm = normalizeZone(query.from_zone);
    if (!norm) throw new Error('from_zone filter must be a non-empty string.');
    filters.from_zone = norm;
  }
  if (query.to_zone !== undefined && query.to_zone !== '') {
    const norm = normalizeZone(query.to_zone);
    if (!norm) throw new Error('to_zone filter must be a non-empty string.');
    filters.to_zone = norm;
  }
  if (query.zone !== undefined && query.zone !== '') {
    const norm = normalizeZone(query.zone);
    if (!norm) throw new Error('zone filter must be a non-empty string.');
    filters.zone = norm;
  }
  if (query.effective_at !== undefined && query.effective_at !== '') {
    filters.effective_at = parseEffectiveDate(query.effective_at, 'effective_at');
  }
  if (query.is_demo !== undefined && query.is_demo !== '') {
    filters.is_demo = query.is_demo;
  }
  if (query.limit !== undefined) filters.limit = query.limit;
  if (query.offset !== undefined) filters.offset = query.offset;

  return filters;
}

/**
 * Filter an array of road segments safely, skipping any invalid/corrupt records.
 */
function filterRoadSegments(segments, options = {}) {
  if (!Array.isArray(segments)) {
    return { records: [], total: 0, excluded_invalid_count: 0 };
  }

  const scenarioFilter = options.scenario && options.scenario !== 'all'
    ? normalizeScenario(options.scenario, { required: true })
    : null;
  const statusFilter = options.status && options.status !== 'all'
    ? normalizeStatus(options.status)
    : null;
  const statusesFilter = Array.isArray(options.statuses) && options.statuses.length > 0
    ? new Set(options.statuses.map((s) => normalizeStatus(s)))
    : null;
  const directionFilter = options.direction && options.direction !== 'all'
    ? normalizeDirection(options.direction)
    : null;
  const fromZoneFilter = options.from_zone ? zoneKey(options.from_zone) : null;
  const toZoneFilter = options.to_zone ? zoneKey(options.to_zone) : null;
  const zoneFilter = options.zone ? zoneKey(options.zone) : null;
  const effectiveAtIso = options.effective_at !== undefined
    ? parseEffectiveDate(options.effective_at, 'effective_at')
    : (options.effectiveAt !== undefined ? parseEffectiveDate(options.effectiveAt, 'effectiveAt') : null);
  const effectiveAtMs = effectiveAtIso ? Date.parse(effectiveAtIso) : null;

  const hasDemoFilter = options.is_demo !== undefined && options.is_demo !== '';
  const demoTarget = (options.is_demo === true || options.is_demo === 'true' || Number(options.is_demo) === 1) ? 1 : 0;

  const records = [];
  let excludedInvalidCount = 0;

  for (const raw of segments) {
    const checked = validateStoredRoadSegment(raw);
    if (!checked.valid) {
      excludedInvalidCount += 1;
      continue;
    }
    const rec = checked.record;

    if (scenarioFilter && rec.scenario !== scenarioFilter) continue;
    if (statusFilter && rec.status !== statusFilter) continue;
    if (statusesFilter && !statusesFilter.has(rec.status)) continue;
    if (directionFilter && rec.direction !== directionFilter) continue;
    if (fromZoneFilter && rec.from_zone.toLowerCase() !== fromZoneFilter) continue;
    if (toZoneFilter && rec.to_zone.toLowerCase() !== toZoneFilter) continue;
    if (zoneFilter && rec.from_zone.toLowerCase() !== zoneFilter && rec.to_zone.toLowerCase() !== zoneFilter) continue;
    if (hasDemoFilter && rec.is_demo !== demoTarget) continue;
    if (!isEffectiveAt(rec, effectiveAtMs)) continue;

    records.push(rec);
  }

  return {
    records,
    total: records.length,
    excluded_invalid_count: excludedInvalidCount,
  };
}

function isDirectedOnly(direction) {
  return direction === 'one_way' || direction === 'directed';
}

function expandSegmentEdges(seg) {
  const baseEdge = {
    segment_id: seg.segment_id,
    traffic_score: seg.traffic_score,
    road_condition_score: seg.road_condition_score,
    scenario: seg.scenario,
    direction: seg.direction,
    status: seg.status,
    source: seg.source,
    is_demo: Boolean(seg.is_demo),
  };

  const list = [{
    ...baseEdge,
    from_zone: seg.from_zone,
    to_zone: seg.to_zone,
  }];

  if (!isDirectedOnly(seg.direction) && seg.from_zone.toLowerCase() !== seg.to_zone.toLowerCase()) {
    list.push({
      ...baseEdge,
      from_zone: seg.to_zone,
      to_zone: seg.from_zone,
    });
  }

  return list;
}

function edgeKey(fromZone, toZone) {
  return `${fromZone.toLowerCase()}->${toZone.toLowerCase()}`;
}

function compareSegmentsForResolution(a, b) {
  const demoDiff = (a.is_demo ? 1 : 0) - (b.is_demo ? 1 : 0);
  if (demoDiff !== 0) return demoDiff;

  const rankA = STATUS_RESOLUTION_PRIORITY[a.status] ?? 99;
  const rankB = STATUS_RESOLUTION_PRIORITY[b.status] ?? 99;
  if (rankA !== rankB) return rankA - rankB;

  const updatedA = a.updated_at ? Date.parse(a.updated_at) : Number.NaN;
  const updatedB = b.updated_at ? Date.parse(b.updated_at) : Number.NaN;
  if (Number.isFinite(updatedA) && Number.isFinite(updatedB) && updatedA !== updatedB) {
    return updatedB - updatedA;
  }

  return a.segment_id.localeCompare(b.segment_id);
}

function resolveScenarioEdges(segments, options = {}) {
  const scenario = normalizeScenario(options.scenario, { defaultValue: 'baseline' });
  const effectiveAtIso = options.effective_at !== undefined
    ? parseEffectiveDate(options.effective_at, 'effective_at')
    : (options.effectiveAt !== undefined ? parseEffectiveDate(options.effectiveAt, 'effectiveAt') : null);
  const statuses = Array.isArray(options.statuses) ? options.statuses : null;
  const statusFilter = statuses
    ? null
    : (options.includeInactive ? null : (options.status !== undefined ? options.status : 'active'));
  const fallbackToBaseline = Boolean(options.fallbackToBaseline || options.fallback_to_baseline);

  const primary = filterRoadSegments(segments, {
    scenario,
    status: statusFilter,
    statuses,
    effectiveAt: effectiveAtIso,
  });

  const primarySorted = [...primary.records].sort(compareSegmentsForResolution);
  const selectedSegments = [];
  let excludedInvalidCount = primary.excluded_invalid_count;
  const edges = [];
  const coveredEdges = new Set();

  for (const seg of primarySorted) {
    let usedPrimary = false;
    for (const edge of expandSegmentEdges(seg)) {
      const key = edgeKey(edge.from_zone, edge.to_zone);
      if (!coveredEdges.has(key)) {
        coveredEdges.add(key);
        edges.push(edge);
        usedPrimary = true;
      }
    }
    if (usedPrimary) {
      selectedSegments.push(seg);
    }
  }

  if (fallbackToBaseline && scenario !== 'baseline') {
    const baseline = filterRoadSegments(segments, {
      scenario: 'baseline',
      status: statusFilter,
      statuses,
      effectiveAt: effectiveAtIso,
    });
    excludedInvalidCount = Math.max(excludedInvalidCount, baseline.excluded_invalid_count);

    const baselineSorted = [...baseline.records].sort(compareSegmentsForResolution);
    for (const baseRec of baselineSorted) {
      let usedBase = false;
      for (const edge of expandSegmentEdges(baseRec)) {
        const key = edgeKey(edge.from_zone, edge.to_zone);
        if (!coveredEdges.has(key)) {
          coveredEdges.add(key);
          edges.push(edge);
          usedBase = true;
        }
      }
      if (usedBase) {
        selectedSegments.push(baseRec);
      }
    }
  }

  selectedSegments.sort((a, b) => a.segment_id.localeCompare(b.segment_id));

  const coveredZones = new Set();
  for (const edge of edges) {
    coveredZones.add(edge.from_zone.toLowerCase());
    coveredZones.add(edge.to_zone.toLowerCase());
  }

  const demoCount = selectedSegments.filter((s) => s.is_demo === 1).length;
  let source = null;
  if (selectedSegments.length > 0) {
    if (demoCount === selectedSegments.length) source = 'demo';
    else if (demoCount === 0) source = 'manual';
    else source = 'mixed';
  }
  const sources = Array.from(new Set(selectedSegments.map((s) => s.source).filter(Boolean))).sort();

  return {
    scenario,
    effectiveAtIso,
    fallbackToBaseline,
    selectedSegments,
    edges,
    coveredZones,
    excludedInvalidCount,
    demoCount,
    source,
    sources,
  };
}

/**
 * Construct a normalized, scenario-filtered road segment payload suitable for
 * inspection endpoints and downstream route-cost integration (Task 4B).
 * Invalid records and missing delivery zones are handled safely without
 * inventing fallback scores.
 */
function buildRoadSegmentPayload(segments, options = {}) {
  const {
    scenario,
    effectiveAtIso,
    fallbackToBaseline,
    selectedSegments,
    edges,
    coveredZones,
    excludedInvalidCount,
    demoCount,
    source,
  } = resolveScenarioEdges(segments, options);

  const payload = {
    scenario,
    effective_at: effectiveAtIso,
    fallback_to_baseline: fallbackToBaseline,
    source,
    has_demo_data: demoCount > 0,
    all_demo: selectedSegments.length > 0 && demoCount === selectedSegments.length,
    segment_count: selectedSegments.length,
    edge_count: edges.length,
    excluded_invalid_count: excludedInvalidCount,
    segments: selectedSegments.map((s) => ({
      ...s,
      is_demo: Boolean(s.is_demo),
    })),
    edges,
  };

  if (Array.isArray(options.deliveries)) {
    const deliveryZones = {};
    const missingZoneDeliveries = [];
    const unmatchedZonesSet = new Set();

    for (const delivery of options.deliveries) {
      if (!delivery || typeof delivery !== 'object') continue;
      const id = delivery.delivery_id !== undefined && delivery.delivery_id !== null
        ? String(delivery.delivery_id)
        : null;
      const normalized = normalizeZone(delivery.zone);
      if (id !== null) {
        deliveryZones[id] = normalized;
      }
      if (!normalized) {
        if (id !== null) missingZoneDeliveries.push(id);
      } else if (!coveredZones.has(normalized.toLowerCase())) {
        unmatchedZonesSet.add(normalized);
      }
    }

    payload.delivery_zones = deliveryZones;
    payload.missing_zone_deliveries = missingZoneDeliveries;
    payload.unmatched_zones = Array.from(unmatchedZonesSet).sort();
  }

  return payload;
}

function createEmptySquareMatrix(size, fillValue = null) {
  return Array.from({ length: size }, () => Array(size).fill(fillValue));
}

function parseCsvLine(line) {
  const cells = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

/**
 * Load and validate deliveries from the shared default CSV dataset so Node.js
 * road-profile node ordering matches vrp_solver.py's load_data/create_locations.
 * Returns { ok: true, deliveries, reason: null } or { ok: false, deliveries: null, reason }.
 */
function loadDefaultCsvDeliveries(csvPath = DEFAULT_DELIVERIES_CSV_PATH) {
  try {
    if (!csvPath || !fs.existsSync(csvPath)) {
      return {
        ok: false,
        deliveries: null,
        reason: 'Default CSV deliveries file could not be found for node alignment.',
      };
    }

    const content = fs.readFileSync(csvPath, 'utf8');
    const lines = content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (lines.length < 2) {
      return {
        ok: false,
        deliveries: null,
        reason: 'Default CSV deliveries file is empty or missing data rows.',
      };
    }

    const headers = parseCsvLine(lines[0]);
    const required = ['delivery_id', 'latitude', 'longitude', 'weight'];
    for (const col of required) {
      if (!headers.includes(col)) {
        return {
          ok: false,
          deliveries: null,
          reason: `Default CSV deliveries file is missing required column '${col}'.`,
        };
      }
    }

    const deliveries = [];
    for (let i = 1; i < lines.length; i += 1) {
      const cells = parseCsvLine(lines[i]);
      if (cells.length !== headers.length) {
        return {
          ok: false,
          deliveries: null,
          reason: `Malformed row at line ${i + 1} in default CSV deliveries file.`,
        };
      }

      const row = {};
      for (let c = 0; c < headers.length; c += 1) {
        row[headers[c]] = cells[c];
      }

      const deliveryId = row.delivery_id ? String(row.delivery_id).trim() : '';
      const latitude = Number(row.latitude);
      const longitude = Number(row.longitude);
      const weight = Number(row.weight);

      if (
        !deliveryId ||
        !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
        !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
        !Number.isFinite(weight) || weight <= 0
      ) {
        return {
          ok: false,
          deliveries: null,
          reason: `Invalid delivery values at line ${i + 1} in default CSV deliveries file.`,
        };
      }

      const rawZone = row.zone || row.location || null;
      deliveries.push({
        delivery_id: deliveryId,
        location: row.location || null,
        zone: normalizeZone(rawZone),
        latitude,
        longitude,
        weight,
        priority: row.priority || 'Medium',
      });
    }

    return { ok: true, deliveries, reason: null };
  } catch (err) {
    return {
      ok: false,
      deliveries: null,
      reason: `Failed to read default CSV deliveries: ${err.message}`,
    };
  }
}

/**
 * Construct the node-order-aligned road-profile payload forwarded to Python.
 * Node order strictly matches roadMatrixService.buildOrderedNodes and
 * vrp_solver.create_locations: DEPOT first, followed by deliveries in payload order.
 * If exact node alignment cannot be guaranteed, returns aligned: false with empty
 * matrices and an explicit alignment_reason rather than misleading matrices.
 */
function buildOptimizationRoadProfilePayload(segments, options = {}) {
  const fallbackOption = options.fallbackToBaseline !== undefined
    ? Boolean(options.fallbackToBaseline)
    : (options.fallback_to_baseline !== undefined ? Boolean(options.fallback_to_baseline) : true);

  const {
    scenario,
    effectiveAtIso,
    fallbackToBaseline,
    selectedSegments,
    edges,
    coveredZones,
    excludedInvalidCount,
    demoCount,
    source,
    sources,
  } = resolveScenarioEdges(segments, {
    ...options,
    statuses: Array.isArray(options.statuses) ? options.statuses : OPERATIONAL_STATUSES,
    fallbackToBaseline: fallbackOption,
  });

  const segmentStatusCounts = {
    active: selectedSegments.filter((s) => s.status === 'active').length,
    maintenance: selectedSegments.filter((s) => s.status === 'maintenance').length,
    closed: selectedSegments.filter((s) => s.status === 'closed').length,
  };

  const depotZone = normalizeZone(options.depot && options.depot.zone) || 'DEPOT';
  const nodeSource = options.nodeSource || options.node_source || null;
  let alignmentReason = options.alignmentError || options.alignment_error || null;

  const nodeIds = ['DEPOT'];
  const nodeZones = [depotZone];
  const deliveryZones = {};
  const missingZoneDeliveries = [];

  if (!alignmentReason && options.deliveries !== undefined && !Array.isArray(options.deliveries)) {
    alignmentReason = 'Deliveries input is not an array; exact node alignment cannot be guaranteed.';
  }

  const deliveries = Array.isArray(options.deliveries) ? options.deliveries : [];
  if (!alignmentReason) {
    for (const delivery of deliveries) {
      if (!delivery || typeof delivery !== 'object') {
        alignmentReason = 'One or more delivery entries are invalid; exact node alignment cannot be guaranteed.';
        break;
      }
      const id = delivery.delivery_id !== undefined && delivery.delivery_id !== null
        ? String(delivery.delivery_id).trim()
        : '';
      if (!id) {
        alignmentReason = 'One or more deliveries are missing delivery_id; exact node alignment cannot be guaranteed.';
        break;
      }
      const normalized = normalizeZone(delivery.zone !== undefined && delivery.zone !== null && String(delivery.zone).trim() !== ''
        ? delivery.zone
        : null);
      nodeIds.push(id);
      nodeZones.push(normalized);
      deliveryZones[id] = normalized;
      if (!normalized) {
        missingZoneDeliveries.push(id);
      }
    }
  }

  if (alignmentReason) {
    return {
      scenario,
      effective_at: effectiveAtIso,
      fallback_to_baseline: fallbackToBaseline,
      aligned: false,
      alignment_reason: alignmentReason,
      node_source: nodeSource,
      source,
      sources,
      has_demo_data: demoCount > 0,
      all_demo: selectedSegments.length > 0 && demoCount === selectedSegments.length,
      status_policy: ROAD_STATUS_POLICY,
      node_ids: [],
      depot_zone: depotZone,
      node_zones: [],
      delivery_zones: {},
      traffic_scores: [],
      road_condition_scores: [],
      directions: [],
      road_statuses: [],
      edge_policies: [],
      edge_scenarios: [],
      edge_sources: [],
      segment_ids: [],
      stats: {
        segment_count: selectedSegments.length,
        edge_count: edges.length,
        excluded_invalid_count: excludedInvalidCount,
        node_count: 0,
        total_pairs: 0,
        matched_pairs: 0,
        unmatched_pairs: 0,
        coverage_pct: 0,
        matched_zone_pair_count: 0,
        unmatched_zone_pair_count: 0,
        unmatched_zone_pairs: [],
        status_counts: { active_pairs: 0, maintenance_pairs: 0, closed_pairs: 0 },
        segment_status_counts: segmentStatusCounts,
      },
      missing_zone_deliveries: [],
      missing_zone_count: 0,
      unmatched_zones: [],
    };
  }

  const edgeMap = new Map();
  for (const edge of edges) {
    edgeMap.set(edgeKey(edge.from_zone, edge.to_zone), edge);
  }

  const n = nodeIds.length;
  const trafficScores = createEmptySquareMatrix(n, null);
  const roadConditionScores = createEmptySquareMatrix(n, null);
  const directions = createEmptySquareMatrix(n, null);
  const roadStatuses = createEmptySquareMatrix(n, null);
  const edgePolicies = createEmptySquareMatrix(n, null);
  const edgeScenarios = createEmptySquareMatrix(n, null);
  const edgeSources = createEmptySquareMatrix(n, null);
  const segmentIds = createEmptySquareMatrix(n, null);

  let matchedPairs = 0;
  let unmatchedPairs = 0;
  const pairStatusCounts = { active_pairs: 0, maintenance_pairs: 0, closed_pairs: 0 };
  const matchedZonePairsSet = new Set();
  const unmatchedZonePairsMap = new Map();

  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < n; j += 1) {
      if (i === j) continue;
      const fromZone = nodeZones[i];
      const toZone = nodeZones[j];
      const edge = fromZone && toZone ? edgeMap.get(edgeKey(fromZone, toZone)) : null;

      if (edge) {
        const policyEntry = ROAD_STATUS_POLICY[edge.status] || ROAD_STATUS_POLICY.active;
        trafficScores[i][j] = edge.traffic_score;
        roadConditionScores[i][j] = edge.road_condition_score;
        directions[i][j] = edge.direction;
        roadStatuses[i][j] = edge.status;
        edgePolicies[i][j] = policyEntry.policy;
        edgeScenarios[i][j] = edge.scenario;
        edgeSources[i][j] = edge.source;
        segmentIds[i][j] = edge.segment_id;
        matchedPairs += 1;
        matchedZonePairsSet.add(edgeKey(fromZone, toZone));
        if (edge.status === 'maintenance') pairStatusCounts.maintenance_pairs += 1;
        else if (edge.status === 'closed') pairStatusCounts.closed_pairs += 1;
        else pairStatusCounts.active_pairs += 1;
      } else {
        unmatchedPairs += 1;
        if (fromZone && toZone) {
          const uKey = edgeKey(fromZone, toZone);
          if (!unmatchedZonePairsMap.has(uKey)) {
            unmatchedZonePairsMap.set(uKey, { from_zone: fromZone, to_zone: toZone });
          }
        }
      }
    }
  }

  const unmatchedZonesSet = new Set();
  for (const zone of nodeZones) {
    if (zone && !coveredZones.has(zone.toLowerCase())) {
      unmatchedZonesSet.add(zone);
    }
  }

  const totalPairs = matchedPairs + unmatchedPairs;
  const coveragePct = totalPairs > 0 ? Number(((matchedPairs / totalPairs) * 100).toFixed(2)) : 0;
  const unmatchedZonePairs = Array.from(unmatchedZonePairsMap.values()).sort(
    (a, b) => a.from_zone.localeCompare(b.from_zone) || a.to_zone.localeCompare(b.to_zone)
  );

  return {
    scenario,
    effective_at: effectiveAtIso,
    fallback_to_baseline: fallbackToBaseline,
    aligned: true,
    alignment_reason: null,
    node_source: nodeSource,
    source,
    sources,
    has_demo_data: demoCount > 0,
    all_demo: selectedSegments.length > 0 && demoCount === selectedSegments.length,
    status_policy: ROAD_STATUS_POLICY,
    node_ids: nodeIds,
    depot_zone: depotZone,
    node_zones: nodeZones,
    delivery_zones: deliveryZones,
    traffic_scores: trafficScores,
    road_condition_scores: roadConditionScores,
    directions,
    road_statuses: roadStatuses,
    edge_policies: edgePolicies,
    edge_scenarios: edgeScenarios,
    edge_sources: edgeSources,
    segment_ids: segmentIds,
    stats: {
      segment_count: selectedSegments.length,
      edge_count: edges.length,
      excluded_invalid_count: excludedInvalidCount,
      node_count: n,
      total_pairs: totalPairs,
      matched_pairs: matchedPairs,
      unmatched_pairs: unmatchedPairs,
      coverage_pct: coveragePct,
      matched_zone_pair_count: matchedZonePairsSet.size,
      unmatched_zone_pair_count: unmatchedZonePairs.length,
      unmatched_zone_pairs: unmatchedZonePairs,
      status_counts: pairStatusCounts,
      segment_status_counts: segmentStatusCounts,
    },
    missing_zone_deliveries: missingZoneDeliveries,
    missing_zone_count: missingZoneDeliveries.length,
    unmatched_zones: Array.from(unmatchedZonesSet).sort(),
  };
}

/**
 * Compact, matrix-free summary of a road-profile payload for HTTP responses
 * and SQLite optimization history persistence.
 */
function summarizeRoadProfile(roadProfile) {
  if (!roadProfile || typeof roadProfile !== 'object') return null;
  const stats = roadProfile.stats || {};
  return {
    scenario: roadProfile.scenario,
    aligned: roadProfile.aligned !== false,
    alignment_reason: roadProfile.alignment_reason ?? null,
    node_source: roadProfile.node_source ?? null,
    source: roadProfile.source ?? null,
    sources: Array.isArray(roadProfile.sources) ? roadProfile.sources : [],
    has_demo_data: Boolean(roadProfile.has_demo_data),
    all_demo: Boolean(roadProfile.all_demo),
    effective_at: roadProfile.effective_at ?? null,
    fallback_to_baseline: Boolean(roadProfile.fallback_to_baseline),
    status_policy: roadProfile.status_policy || ROAD_STATUS_POLICY,
    depot_zone: roadProfile.depot_zone || 'DEPOT',
    segment_count: stats.segment_count ?? 0,
    edge_count: stats.edge_count ?? 0,
    excluded_invalid_count: stats.excluded_invalid_count ?? 0,
    node_count: stats.node_count ?? 0,
    total_pairs: stats.total_pairs ?? 0,
    matched_pairs: stats.matched_pairs ?? 0,
    unmatched_pairs: stats.unmatched_pairs ?? 0,
    coverage_pct: stats.coverage_pct ?? 0,
    matched_zone_pair_count: stats.matched_zone_pair_count ?? 0,
    unmatched_zone_pair_count: stats.unmatched_zone_pair_count ?? 0,
    status_counts: stats.status_counts || { active_pairs: 0, maintenance_pairs: 0, closed_pairs: 0 },
    segment_status_counts: stats.segment_status_counts || { active: 0, maintenance: 0, closed: 0 },
    missing_zone_count: roadProfile.missing_zone_count ?? 0,
    missing_zone_deliveries: Array.isArray(roadProfile.missing_zone_deliveries)
      ? roadProfile.missing_zone_deliveries
      : [],
    unmatched_zones: Array.isArray(roadProfile.unmatched_zones)
      ? roadProfile.unmatched_zones
      : [],
  };
}

function getDemoRoadSegments() {
  return demoRoadSegments().map((seg) => ({
    ...seg,
    from_zone: normalizeZone(seg.from_zone),
    to_zone: normalizeZone(seg.to_zone),
    source: 'demo',
    is_demo: 1,
  }));
}

module.exports = {
  SUPPORTED_SCENARIOS,
  SUPPORTED_DIRECTIONS,
  SUPPORTED_STATUSES,
  OPERATIONAL_STATUSES,
  ROAD_STATUS_POLICY,
  DEFAULT_DELIVERIES_CSV_PATH,
  SCORE_MIN,
  SCORE_MAX,
  normalizeZone,
  zoneKey,
  validateScore,
  normalizeScenario,
  normalizeDirection,
  normalizeStatus,
  parseEffectiveDate,
  validateEffectiveRange,
  validateRoadSegmentPayload,
  validateStoredRoadSegment,
  normalizeQueryFilters,
  filterRoadSegments,
  buildRoadSegmentPayload,
  buildOptimizationRoadProfilePayload,
  summarizeRoadProfile,
  loadDefaultCsvDeliveries,
  getDemoRoadSegments,
};
