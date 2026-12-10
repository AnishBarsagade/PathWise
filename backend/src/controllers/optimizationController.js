const pythonOptimizerService = require('../services/pythonOptimizerService');
const dbService = require('../services/dbService');
const realtimeService = require('../services/realtimeService');
const roadMatrixService = require('../services/roadMatrixService');
const roadSegmentService = require('../services/roadSegmentService');

const AHP_WEIGHTS = {
  distance: 0.3004,
  travel_time: 0.2691,
  traffic: 0.1706,
  fuel_cost: 0.1195,
  weather: 0.0744,
  road_condition: 0.0661,
};

/**
 * Fetch the realtime snapshot, degrading to the already-labelled fallback
 * payload when the weather provider is unreachable (no values are invented).
 */
async function fetchRealtimeSnapshot() {
  try {
    return await realtimeService.getRealtimeData();
  } catch (_) {
    return {
      source: 'fallback',
      timestamp: new Date().toISOString(),
      weather: realtimeService.FALLBACK_WEATHER,
      traffic: realtimeService.DEMO_TRAFFIC,
    };
  }
}

/**
 * Validate server-side scenario options from the request.
 * Defaults to 'baseline' when no scenario is supplied.
 */
function parseRoadProfileOptions(req) {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const rawScenario = body.scenario !== undefined ? body.scenario : req.query?.scenario;
  let scenario;
  try {
    scenario = roadSegmentService.normalizeScenario(rawScenario, { defaultValue: 'baseline' });
  } catch (err) {
    const error = new Error(err.message);
    error.statusCode = 400;
    error.error = 'Invalid scenario';
    throw error;
  }

  let effectiveAt = null;
  if (body.effective_at !== undefined && body.effective_at !== null && body.effective_at !== '') {
    try {
      effectiveAt = roadSegmentService.parseEffectiveDate(body.effective_at, 'effective_at');
    } catch (err) {
      const error = new Error(err.message);
      error.statusCode = 400;
      error.error = 'Invalid effective_at';
      throw error;
    }
  }

  const fallbackToBaseline =
    body.fallback_to_baseline === false || body.fallback_to_baseline === 'false' ? false : true;

  return { scenario, effectiveAt, fallbackToBaseline };
}

/**
 * Extract only allowed optimization input fields from req.body.
 * Any client-supplied road matrices, road profiles, traffic/road-condition
 * scores, or weather overrides are intentionally ignored so the backend
 * always constructs those payloads from its own database and services.
 */
function sanitizeOptimizationBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {};
  }
  const sanitized = {};
  const allowedKeys = [
    'deliveries',
    'vehicles',
    'depot',
    'priority_penalties',
    'priority_urgency_weight',
    'cost_mode',
  ];
  for (const key of allowedKeys) {
    if (body[key] !== undefined) {
      sanitized[key] = body[key];
    }
  }
  return sanitized;
}

/**
 * Resolve optimization inputs, realtime weather metadata, OSRM travel matrix,
 * and database-backed road-profile payload for both optimize and compare flows.
 */
async function prepareOptimizationContext(req, { requireBothIfDbPopulated = true, isCompare = false } = {}) {
  const profileOptions = parseRoadProfileOptions(req);
  let inputData = sanitizeOptimizationBody(req.body);

  // A no-payload run is data-driven once persistent logistics records exist.
  // Retain CSV defaults only for a clean database, preserving the established demo.
  const hasCustomInput = Array.isArray(inputData.deliveries) || Array.isArray(inputData.vehicles);
  if (!hasCustomInput) {
    const savedInput = dbService.getOptimizationInputFromDatabase();
    if (savedInput.deliveries.length || savedInput.vehicles.length) {
      if (requireBothIfDbPopulated && (!savedInput.deliveries.length || !savedInput.vehicles.length)) {
        const error = new Error('No eligible saved deliveries or no available vehicles exist for optimization.');
        error.statusCode = 400;
        error.error = 'Optimization input unavailable';
        throw error;
      }
      inputData = { ...inputData, ...savedInput, source: 'database' };
    }
  }

  if (isCompare) {
    inputData.compare = true;
  }

  // 1. Fetch current real-time environmental snapshot
  const realtimeData = await fetchRealtimeSnapshot();

  // 2. Attach the actual Open-Meteo observation as environmental metadata.
  //    Global weather describes the city-wide condition; it is not an
  //    edge-discriminating cost factor and never changes route selection.
  //    Fallback or incomplete observations are recorded as unavailable.
  inputData.environment = realtimeService.toEnvironmentPayload(realtimeData);

  // 3. Resolve OSRM road matrix (km / minutes) for depot + delivery stops.
  //    On any failure this resolves to { source: null, reason } and the
  //    Python optimizer falls back to its haversine / fixed-speed estimates.
  const roadMatrix = await roadMatrixService.buildRoadMatrix(inputData);
  inputData.road_matrix = roadMatrix;

  // 4. Resolve exact node deliveries (including default_csv when DB & request
  //    have no custom deliveries) and construct road-condition profiles from
  //    the SQLite road_segments table, preserving Python's DEPOT + deliveries order.
  const nodeSource = inputData.source === 'database'
    ? 'database'
    : (hasCustomInput ? 'request' : 'default_csv');
  let profileDeliveries = inputData.deliveries;
  let alignmentError = null;
  if (nodeSource === 'default_csv') {
    const csvResult = roadSegmentService.loadDefaultCsvDeliveries();
    if (csvResult.ok) {
      profileDeliveries = csvResult.deliveries;
    } else {
      profileDeliveries = [];
      alignmentError = csvResult.reason;
    }
  }

  const storedSegments = dbService.getAllRoadSegments();
  const roadProfiles = roadSegmentService.buildOptimizationRoadProfilePayload(storedSegments, {
    scenario: profileOptions.scenario,
    effectiveAt: profileOptions.effectiveAt,
    fallbackToBaseline: profileOptions.fallbackToBaseline,
    depot: inputData.depot,
    deliveries: profileDeliveries,
    nodeSource,
    alignmentError,
  });
  const roadProfileSummary = roadSegmentService.summarizeRoadProfile(roadProfiles);

  inputData.scenario = roadProfiles.scenario;
  inputData.road_profiles = roadProfiles;

  return {
    inputData,
    hasCustomInput,
    realtimeData,
    roadMatrix,
    roadProfiles,
    roadProfileSummary,
  };
}

async function optimizeRoutes(req, res, next) {
  try {
    const {
      inputData,
      hasCustomInput,
      realtimeData,
      roadMatrix,
      roadProfiles,
      roadProfileSummary,
    } = await prepareOptimizationContext(req, { requireBothIfDbPopulated: true, isCompare: false });

    // Execute Python multi-factor VRP solver
    const result = await pythonOptimizerService.runOptimization(inputData);
    if (!result.travel_matrix_source) {
      result.travel_matrix_source = roadMatrix && roadMatrix.source === 'osrm' ? 'osrm' : 'haversine_fallback';
    }
    if (!result.travel_matrix_reason && roadMatrix && roadMatrix.source !== 'osrm' && roadMatrix.reason) {
      result.travel_matrix_reason = roadMatrix.reason;
    }
    result.ahp_weights = AHP_WEIGHTS;
    result.delivery_records = Array.isArray(inputData.deliveries) ? inputData.deliveries : [];
    result.vehicle_records = Array.isArray(inputData.vehicles) ? inputData.vehicles : [];
    result.eligible_vehicle_ids = result.vehicle_records.map((vehicle) => vehicle.vehicle_id);
    result.eligible_vehicle_count = result.eligible_vehicle_ids.length;
    const considered = Array.isArray(inputData.deliveries) ? inputData.deliveries.map((d) => String(d.delivery_id)) : [];
    if (considered.length) {
      const served = new Set(result.routes.flatMap((route) => route.route.filter((stop) => stop !== 'DEPOT')));
      result.deliveries_considered = considered.length;
      result.unserved_delivery_ids = considered.filter((id) => !served.has(id));
      result.deliveries_unserved = result.unserved_delivery_ids.length;
    }
    result.scenario = roadProfiles.scenario;
    result.road_profile = roadProfileSummary;

    // Generate run ID and persist to SQLite (large road_matrix and road_profiles
    // matrices are excluded: only scenario and compact summary metadata are stored)
    const runId = `run_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const createdAt = new Date().toISOString();
    const {
      road_matrix: _roadMatrix,
      road_profiles: _roadProfiles,
      ...inputConfigForStorage
    } = inputData;
    inputConfigForStorage.scenario = roadProfiles.scenario;
    inputConfigForStorage.road_profile = roadProfileSummary;

    try {
      dbService.saveOptimizationRun({
        run_id: runId,
        created_at: createdAt,
        input_config: inputConfigForStorage,
        ahp_weights: AHP_WEIGHTS,
        realtime_source: realtimeData.source || 'fallback',
        realtime_timestamp: realtimeData.timestamp || createdAt,
        realtime_data: realtimeData,
        routes: result.routes,
        total_cost: result.total_cost,
        total_load: result.total_load,
        priority_summary: result.priority_summary || null,
        result_json: result,
      });
    } catch (dbErr) {
      console.error('[DB Persistence Warning]', dbErr.message);
    }

    // Attach run metadata without breaking existing response contract
    result.run_id = runId;
    result.created_at = createdAt;
    result.realtime = realtimeData;
    result.input_source = inputData.source || (hasCustomInput ? 'request' : 'default_csv');

    res.status(200).json(result);
  } catch (error) {
    next(error);
  }
}

async function compareOptimization(req, res, next) {
  try {
    const {
      inputData,
      roadMatrix,
      roadProfiles,
      roadProfileSummary,
    } = await prepareOptimizationContext(req, { requireBothIfDbPopulated: false, isCompare: true });

    const result = await pythonOptimizerService.runOptimization(inputData);
    if (!result.travel_matrix_source) {
      result.travel_matrix_source =
        roadMatrix && roadMatrix.source === 'osrm' ? 'osrm' : 'haversine_fallback';
    }
    if (!result.travel_matrix_reason && roadMatrix && roadMatrix.source !== 'osrm' && roadMatrix.reason) {
      result.travel_matrix_reason = roadMatrix.reason;
    }
    result.scenario = roadProfiles.scenario;
    result.road_profile = roadProfileSummary;

    res.status(200).json(result);
  } catch (error) {
    next(error);
  }
}

module.exports = {
  optimizeRoutes,
  compareOptimization,
  getAhpWeights: (req, res) => res.status(200).json({ weights: AHP_WEIGHTS }),
};
