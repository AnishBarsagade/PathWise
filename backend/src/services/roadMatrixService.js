/**
 * PathWise Road Matrix Service
 *
 * Fetches the OSRM /table distance and duration matrices for the depot plus
 * every delivery coordinate so the Python optimizer can build edge-specific
 * `distance` (km) and `travel_time` (minute) factors instead of relying on
 * haversine / fixed 30 km-h estimates.
 *
 * Reuses existing patterns:
 * - coordinate validation from routeGeometryService (2..100 valid lat/lon pairs)
 * - 7s abort timeout and graceful `{ source, reason }` fallback style
 * - 10-minute in-memory cache style from realtimeService
 *
 * The public OSRM demo server allows ~100 locations per /table request and is
 * rate limited, so results are cached per coordinate set and concurrent
 * requests for the same set are deduplicated.
 */

const { validateCoordinates } = require('./routeGeometryService');

const OSRM_TABLE_BASE_URL = 'https://router.project-osrm.org/table/v1/driving';
const TIMEOUT_MS = 7000;
const CACHE_TTL_MS = 10 * 60 * 1000; // matches realtimeService CACHE_TTL_MS

// Must match DEPOT in algorithms/vrp/vrp_solver.py (used when no depot supplied).
const DEFAULT_DEPOT = { latitude: 21.1450, longitude: 79.0880 };

const cache = new Map(); // key -> { expiresAt, value }
const inFlight = new Map(); // key -> Promise

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function toCoordinatePair(latitude, longitude) {
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return [lat, lon];
}

/**
 * Build the ordered node list (DEPOT first, then deliveries in payload order)
 * exactly like create_locations() does in the Python optimizer.
 * Returns { node_ids, coordinates } or null when any coordinate is missing.
 */
function buildOrderedNodes(inputData = {}) {
  const depot = inputData.depot || DEFAULT_DEPOT;
  const depotPair = toCoordinatePair(depot.latitude, depot.longitude);
  if (!depotPair) return null;

  const deliveries = Array.isArray(inputData.deliveries) ? inputData.deliveries : [];
  const nodeIds = ['DEPOT'];
  const coordinates = [depotPair];

  for (const delivery of deliveries) {
    const pair = delivery && toCoordinatePair(delivery.latitude, delivery.longitude);
    if (!pair || delivery.delivery_id === undefined || delivery.delivery_id === null) {
      return null;
    }
    nodeIds.push(String(delivery.delivery_id));
    coordinates.push(pair);
  }

  return { node_ids: nodeIds, coordinates };
}

function cacheKey(coordinates) {
  return coordinates.map(([lat, lon]) => `${Number(lat).toFixed(6)},${Number(lon).toFixed(6)}`).join(';');
}

/**
 * Validate and convert an OSRM /table response body into kilometre / minute
 * matrices. Returns { distances_km, durations_min } or null when the payload
 * is incomplete, malformed or contains unreachable (null) entries.
 */
function parseTableResponse(body, expectedSize) {
  if (!body || body.code !== 'Ok') return null;

  const { distances, durations } = body;
  if (!Array.isArray(distances) || !Array.isArray(durations)) return null;
  if (distances.length !== expectedSize || durations.length !== expectedSize) return null;

  const distancesKm = [];
  const durationsMin = [];

  for (let i = 0; i < expectedSize; i += 1) {
    const distanceRow = distances[i];
    const durationRow = durations[i];
    if (!Array.isArray(distanceRow) || !Array.isArray(durationRow)) return null;
    if (distanceRow.length !== expectedSize || durationRow.length !== expectedSize) return null;

    const kmRow = [];
    const minRow = [];
    for (let j = 0; j < expectedSize; j += 1) {
      const meters = distanceRow[j];
      const seconds = durationRow[j];
      if (!isFiniteNumber(meters) || !isFiniteNumber(seconds)) return null;
      if (meters < 0 || seconds < 0) return null;
      kmRow.push(meters / 1000);
      minRow.push(seconds / 60);
    }
    distancesKm.push(kmRow);
    durationsMin.push(minRow);
  }

  return { distances_km: distancesKm, durations_min: durationsMin };
}

async function requestTable(coordinates, fetchImpl) {
  // OSRM expects longitude,latitude pairs.
  const coordinatePath = coordinates.map(([lat, lon]) => `${Number(lon)},${Number(lat)}`).join(';');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetchImpl(
      `${OSRM_TABLE_BASE_URL}/${coordinatePath}?annotations=duration,distance`,
      { signal: controller.signal }
    );
    if (!response.ok) throw new Error(`OSRM returned HTTP ${response.status}`);

    const body = await response.json();
    const parsed = parseTableResponse(body, coordinates.length);
    if (!parsed) {
      throw new Error('OSRM returned an incomplete or invalid distance/duration matrix');
    }

    return {
      source: 'osrm',
      ...parsed,
      fetched_at: new Date().toISOString(),
      cached: false,
    };
  } catch (error) {
    return {
      source: null,
      reason: error.name === 'AbortError' ? 'Road matrix request timed out.' : error.message,
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fetch the OSRM distance/duration matrix for an ordered list of
 * [latitude, longitude] pairs. Always resolves with either
 * { source: 'osrm', distances_km, durations_min, ... } or { source: null, reason }.
 */
async function fetchRoadMatrix(coordinates, fetchImpl = fetch) {
  if (!validateCoordinates(coordinates)) {
    return { source: null, reason: 'Invalid or insufficient stop coordinates for an OSRM road matrix.' };
  }

  const key = cacheKey(coordinates);
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) {
    return { ...hit.value, cached: true };
  }

  if (inFlight.has(key)) return inFlight.get(key);

  const pending = requestTable(coordinates, fetchImpl)
    .then((result) => {
      if (result.source === 'osrm') {
        cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, value: result });
      }
      return result;
    })
    .finally(() => inFlight.delete(key));

  inFlight.set(key, pending);
  return pending;
}

/**
 * Convenience wrapper for the optimization pipeline: resolves ordered node ids
 * and coordinates from the optimizer input and returns a payload ready to be
 * attached as `road_matrix`. On any failure it returns { source: null, reason }
 * so the Python side can fall back to haversine without guessing values.
 */
async function buildRoadMatrix(inputData = {}, fetchImpl = fetch) {
  const nodes = buildOrderedNodes(inputData);
  if (!nodes) {
    return { source: null, reason: 'Depot or delivery coordinates are missing/invalid.' };
  }

  const matrix = await fetchRoadMatrix(nodes.coordinates, fetchImpl);
  return { node_ids: nodes.node_ids, ...matrix };
}

function clearRoadMatrixCache() {
  cache.clear();
  inFlight.clear();
}

module.exports = {
  buildRoadMatrix,
  buildOrderedNodes,
  clearRoadMatrixCache,
  DEFAULT_DEPOT,
  fetchRoadMatrix,
  parseTableResponse,
};
