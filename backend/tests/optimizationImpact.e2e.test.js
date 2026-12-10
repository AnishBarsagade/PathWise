/**
 * Task 4D — backend-to-Python end-to-end impact verification.
 *
 * These tests run the real Python optimizer through the real HTTP controller
 * against an isolated temporary SQLite database. Only the OSRM matrix builder
 * is stubbed, so the supplied distances/durations are deterministic while the
 * road-profile payload is still constructed by the backend from stored road
 * segments and consumed by vrp_solver.py.
 */

const jwt = require('jsonwebtoken');
const request = require('supertest');
const app = require('../src/app');
const config = require('../src/config/env');
const db = require('../src/services/dbService');
const roadSegmentService = require('../src/services/roadSegmentService');
const roadMatrixService = require('../src/services/roadMatrixService');

const DELIVERIES = [
  {
    delivery_id: 'D4101',
    latitude: 21.1465,
    longitude: 79.088,
    weight: 40,
    priority: 'High',
    zone: 'Sitabuldi',
  },
  {
    delivery_id: 'D4102',
    latitude: 21.139,
    longitude: 79.06,
    weight: 40,
    priority: 'Medium',
    zone: 'Dharampeth',
  },
];

const VEHICLES = [{ vehicle_id: 'V410', capacity: 500, fuel_cost: 8.0 }];

// DEPOT -> D1 -> D2 -> DEPOT is route A, DEPOT -> D2 -> D1 -> DEPOT is route B.
const NODE_IDS = ['DEPOT', 'D4101', 'D4102'];
const NODE_ZONES = {
  DEPOT: 'DEPOT',
  D4101: 'Sitabuldi',
  D4102: 'Dharampeth',
};
const ROUTE_A = [
  ['DEPOT', 'D4101'],
  ['D4101', 'D4102'],
  ['D4102', 'DEPOT'],
];
const ROUTE_B = [
  ['D4101', 'DEPOT'],
  ['DEPOT', 'D4102'],
  ['D4102', 'D4101'],
];

const ROAD_MATRIX = {
  source: 'osrm',
  node_ids: NODE_IDS,
  distances_km: [
    [0, 10, 10],
    [10, 0, 10],
    [10, 10, 0],
  ],
  durations_min: [
    [0, 20, 20],
    [20, 0, 20],
    [20, 20, 0],
  ],
};

describe('Task 4D — end-to-end impact verification', () => {
  const adminToken = jwt.sign({ id: 1, role: 'admin' }, config.JWT_SECRET, {
    expiresIn: '1h',
  });
  const adminAuth = { Authorization: `Bearer ${adminToken}` };
  const createdSegmentIds = [];

  function createSegment(overrides) {
    const validated = roadSegmentService.validateRoadSegmentPayload({
      name: 'Task 4D synthetic corridor',
      direction: 'one_way',
      scenario: 'baseline',
      traffic_score: 1.0,
      road_condition_score: 1.0,
      status: 'active',
      source: 'manual',
      is_demo: 0,
      ...overrides,
    });
    createdSegmentIds.push(validated.segment_id);
    return db.saveRoadSegment(validated);
  }

  function seedBaselineDirectionalProfile() {
    // Route A is cheap at baseline; route B is slightly more expensive.
    for (const [from, to] of ROUTE_A) {
      createSegment({
        segment_id: `T4D-BASE-A-${from}-${to}`,
        from_zone: NODE_ZONES[from],
        to_zone: NODE_ZONES[to],
        direction: 'one_way',
        scenario: 'baseline',
        traffic_score: 1.0,
        road_condition_score: 1.0,
        status: 'active',
      });
    }
    for (const [from, to] of ROUTE_B) {
      createSegment({
        segment_id: `T4D-BASE-B-${from}-${to}`,
        from_zone: NODE_ZONES[from],
        to_zone: NODE_ZONES[to],
        direction: 'one_way',
        scenario: 'baseline',
        traffic_score: 1.2,
        road_condition_score: 1.0,
        status: 'active',
      });
    }
  }

  function seedPeakCongestion() {
    for (const [from, to] of ROUTE_A) {
      createSegment({
        segment_id: `T4D-PEAK-A-${from}-${to}`,
        from_zone: NODE_ZONES[from],
        to_zone: NODE_ZONES[to],
        direction: 'one_way',
        scenario: 'weekday_peak',
        traffic_score: 5.0,
        road_condition_score: 1.0,
        status: 'active',
      });
    }
  }

  function seedRoadworks(status) {
    createSegment({
      segment_id: `T4D-WORK-${status}-DEPOT-D4101`,
      from_zone: 'DEPOT',
      to_zone: 'Sitabuldi',
      direction: 'one_way',
      scenario: 'roadworks',
      traffic_score: 1.0,
      road_condition_score: 1.0,
      status,
    });
  }

  function routeNames(result) {
    return result.routes.flatMap((route) => route.route);
  }

  beforeAll(() => {
    jest.spyOn(roadMatrixService, 'buildRoadMatrix').mockResolvedValue(ROAD_MATRIX);
  });

  beforeEach(() => {
    db.clearHistory();
    while (createdSegmentIds.length) {
      db.deleteRoadSegment(createdSegmentIds.pop());
    }
    seedBaselineDirectionalProfile();
  });

  afterAll(() => {
    while (createdSegmentIds.length) {
      db.deleteRoadSegment(createdSegmentIds.pop());
    }
    jest.restoreAllMocks();
  });

  it('uses temporary database isolation rather than data/pathwise.db', () => {
    const path = require('path');
    const realDbPath = path.resolve(__dirname, '../../data/pathwise.db');
    expect(path.resolve(db.dbPath)).not.toBe(realDbPath);
  });

  it.each(roadSegmentService.SUPPORTED_SCENARIOS)(
    'runs the "%s" scenario through the real Python solver with exact node alignment',
    async (scenario) => {
      const res = await request(app)
        .post('/api/optimize')
        .set(adminAuth)
        .send({ deliveries: DELIVERIES, vehicles: VEHICLES, scenario });

      expect(res.status).toBe(200);
      expect(res.body.scenario).toBe(scenario);
      expect(res.body.road_profile.scenario).toBe(scenario);
      expect(res.body.road_profile_application.scenario).toBe(scenario);
      expect(res.body.road_profile_application.aligned).toBe(true);
      expect(res.body.road_profile_application.invalid).toBeNull();
      expect(res.body.road_profile_application.matched_edges).toBe(6);
      expect(res.body.travel_matrix_source).toBe('osrm');
    },
    30000
  );

  it('applies a high-traffic scenario and changes the multifactor route end to end', async () => {
    const baseline = await request(app)
      .post('/api/optimize')
      .set(adminAuth)
      .send({ deliveries: DELIVERIES, vehicles: VEHICLES, scenario: 'baseline' });

    expect(baseline.status).toBe(200);
    expect(baseline.body.scenario).toBe('baseline');
    expect(baseline.body.road_profile.scenario).toBe('baseline');
    expect(baseline.body.road_profile_application.applied).toBe(true);
    expect(baseline.body.road_profile_application.invalid).toBeNull();
    expect(baseline.body.road_profile_application.matched_edges).toBe(6);
    expect(baseline.body.road_profile_application.fallback_edges).toBe(0);
    expect(routeNames(baseline.body)).toEqual([
      'DEPOT',
      'D4101',
      'D4102',
      'DEPOT',
    ]);

    seedPeakCongestion();

    const peak = await request(app)
      .post('/api/optimize')
      .set(adminAuth)
      .send({ deliveries: DELIVERIES, vehicles: VEHICLES, scenario: 'weekday_peak' });

    expect(peak.status).toBe(200);
    expect(peak.body.scenario).toBe('weekday_peak');
    expect(peak.body.road_profile.scenario).toBe('weekday_peak');
    expect(peak.body.road_profile_application.applied).toBe(true);
    expect(peak.body.road_profile_application.matched_edges).toBe(6);
    expect(peak.body.road_profile_application.fallback_edges).toBe(0);
    expect(routeNames(peak.body)).toEqual([
      'DEPOT',
      'D4102',
      'D4101',
      'DEPOT',
    ]);
    expect(peak.body.total_cost).toBeGreaterThan(baseline.body.total_cost);
    expect(peak.body.factor_matrix_sources.traffic).toBe('road_profiles');
    expect(peak.body.ahp_weights_effective.traffic).toBeGreaterThan(0);
    expect(peak.body.ahp_weights_effective).not.toHaveProperty('weather');
    expect(peak.body.weather).toMatchObject({
      role: 'metadata',
      applied: false,
      included_in_cost: false,
    });
  }, 30000);

  it('keeps distance-only compare mode independent of traffic but applies the same statuses', async () => {
    seedPeakCongestion();

    const res = await request(app)
      .post('/api/optimize/compare')
      .set(adminAuth)
      .send({ deliveries: DELIVERIES, vehicles: VEHICLES, scenario: 'weekday_peak' });

    expect(res.status).toBe(200);
    expect(res.body.scenario).toBe('weekday_peak');
    expect(res.body.road_profile.scenario).toBe('weekday_peak');
    expect(res.body.comparison.road_profile_statuses_consistent).toBe(true);
    expect(res.body.road_profile_application.matched_edges).toBe(6);
    expect(res.body.distance_based.road_profile_application.matched_edges).toBe(6);
    expect(res.body.multifactor.road_profile_application.matched_edges).toBe(6);
    expect(res.body.distance_based.factors_used).toEqual(['distance']);
    expect(Object.keys(res.body.distance_based.ahp_weights_effective)).toEqual([
      'distance',
    ]);
    expect(res.body.multifactor.ahp_weights_effective.traffic).toBeGreaterThan(0);
  }, 30000);

  it('avoids a closed corridor when an alternative exists', async () => {
    seedRoadworks('closed');

    const res = await request(app)
      .post('/api/optimize')
      .set(adminAuth)
      .send({ deliveries: DELIVERIES, vehicles: VEHICLES, scenario: 'roadworks' });

    expect(res.status).toBe(200);
    expect(res.body.scenario).toBe('roadworks');
    expect(res.body.road_profile_application.closed_edges).toBeGreaterThan(0);
    expect(routeNames(res.body)).toEqual(['DEPOT', 'D4102', 'D4101', 'DEPOT']);
  }, 30000);

  it('applies an explicit maintenance penalty end to end', async () => {
    seedRoadworks('maintenance');

    const res = await request(app)
      .post('/api/optimize')
      .set(adminAuth)
      .send({ deliveries: DELIVERIES, vehicles: VEHICLES, scenario: 'roadworks' });

    expect(res.status).toBe(200);
    expect(res.body.scenario).toBe('roadworks');
    expect(res.body.road_profile_application.maintenance_edges).toBeGreaterThan(0);
    expect(res.body.road_profile_application.maintenance_penalty_rate).toBe(0.25);
  }, 30000);
});
