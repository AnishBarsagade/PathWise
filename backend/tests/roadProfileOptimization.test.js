const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const config = require('../src/config/env');
const db = require('../src/services/dbService');
const roadSegmentService = require('../src/services/roadSegmentService');
const roadMatrixService = require('../src/services/roadMatrixService');
const realtimeService = require('../src/services/realtimeService');
const pythonOptimizerService = require('../src/services/pythonOptimizerService');

describe('Task 4B — Connect Road Profiles to the Optimization Pipeline', () => {
  const adminToken = jwt.sign({ id: 1, role: 'admin' }, config.JWT_SECRET, { expiresIn: '1h' });
  const adminAuth = { Authorization: `Bearer ${adminToken}` };

  const createdSegmentIds = [];

  const sampleVehicles = [
    { vehicle_id: 'V101', capacity: 500, fuel_cost: 9.0 },
    { vehicle_id: 'V102', capacity: 400, fuel_cost: 8.5 },
  ];

  const sampleDeliveries = [
    {
      delivery_id: 'D303',
      latitude: 21.1465,
      longitude: 79.0880,
      weight: 50,
      priority: 'High',
      zone: 'sitabuldi',
    },
    {
      delivery_id: 'D101',
      latitude: 21.1390,
      longitude: 79.0600,
      weight: 60,
      priority: 'Medium',
      zone: '  dharampeth ',
    },
    {
      delivery_id: 'D202',
      latitude: 21.1540,
      longitude: 79.1130,
      weight: 40,
      priority: 'Low',
      zone: 'Itwari',
    },
  ];

  function createSegment(overrides) {
    const validated = roadSegmentService.validateRoadSegmentPayload({
      name: 'Test Segment',
      direction: 'bidirectional',
      scenario: 'baseline',
      traffic_score: 2.0,
      road_condition_score: 2.0,
      status: 'active',
      source: 'manual',
      is_demo: 0,
      ...overrides,
    });
    createdSegmentIds.push(validated.segment_id);
    return db.saveRoadSegment(validated);
  }

  beforeEach(() => {
    db.clearHistory();
  });

  afterEach(() => {
    while (createdSegmentIds.length) {
      const id = createdSegmentIds.pop();
      db.deleteRoadSegment(id);
    }
    jest.restoreAllMocks();
  });

  it('uses temporary DATABASE_PATH isolation rather than data/pathwise.db', () => {
    const realDbPath = path.resolve(__dirname, '../../data/pathwise.db');
    expect(path.resolve(db.dbPath)).not.toBe(realDbPath);
  });

  describe('Scenario selection and validation', () => {
    it('defaults to baseline scenario when no scenario is supplied on optimize and compare', async () => {
      createSegment({
        segment_id: 'T4B-BASE-DEPOT-SITA',
        from_zone: 'DEPOT',
        to_zone: 'Sitabuldi',
        scenario: 'baseline',
        traffic_score: 2.2,
        road_condition_score: 1.5,
      });

      const roadMatrixSpy = jest
        .spyOn(roadMatrixService, 'buildRoadMatrix')
        .mockResolvedValue({
          node_ids: ['DEPOT', 'D303', 'D101', 'D202'],
          source: null,
          reason: 'stubbed in test',
        });

      const runSpy = jest.spyOn(pythonOptimizerService, 'runOptimization');

      const optRes = await request(app)
        .post('/api/optimize')
        .set(adminAuth)
        .send({ deliveries: sampleDeliveries, vehicles: sampleVehicles });

      expect(optRes.status).toBe(200);
      expect(optRes.body.scenario).toBe('baseline');
      expect(optRes.body.road_profile).toBeDefined();
      expect(optRes.body.road_profile.scenario).toBe('baseline');
      expect(optRes.body.road_profile.source).toBe('manual');
      expect(runSpy).toHaveBeenCalledTimes(1);
      expect(runSpy.mock.calls[0][0].scenario).toBe('baseline');
      expect(runSpy.mock.calls[0][0].road_profiles.scenario).toBe('baseline');

      const cmpRes = await request(app)
        .post('/api/optimize/compare')
        .set(adminAuth)
        .send({ deliveries: sampleDeliveries, vehicles: sampleVehicles });

      expect(cmpRes.status).toBe(200);
      expect(cmpRes.body.scenario).toBe('baseline');
      expect(cmpRes.body.road_profile.scenario).toBe('baseline');
      expect(roadMatrixSpy).toHaveBeenCalledTimes(2);
    }, 30000);

    it.each(roadSegmentService.SUPPORTED_SCENARIOS)(
      'supports scenario "%s" on both /api/optimize and /api/optimize/compare',
      async (scenario) => {
        createSegment({
          segment_id: `T4B-SCEN-${scenario.toUpperCase()}`,
          from_zone: 'DEPOT',
          to_zone: 'Sitabuldi',
          scenario,
          traffic_score: 3.7,
          road_condition_score: 2.9,
          status: scenario === 'roadworks' ? 'maintenance' : 'active',
        });

        jest.spyOn(roadMatrixService, 'buildRoadMatrix').mockResolvedValue({
          node_ids: ['DEPOT', 'D303', 'D101', 'D202'],
          source: null,
          reason: 'stubbed in test',
        });
        const runSpy = jest.spyOn(pythonOptimizerService, 'runOptimization').mockResolvedValue({
          routes: [{ vehicle_id: 'V101', route: ['DEPOT', 'D303', 'D101', 'D202', 'DEPOT'], load: 150, capacity: 500, cost: 10 }],
          total_cost: 10,
          total_load: 150,
          distance_based: { total_cost: 12, total_distance_km: 8 },
          multifactor: { total_cost: 10, total_distance_km: 8 },
          comparison: { distance_based_km: 8, multifactor_km: 8, cost_improvement_pct: 16.67, summary: 'ok' },
        });

        const optRes = await request(app)
          .post('/api/optimize')
          .set(adminAuth)
          .send({ scenario, deliveries: sampleDeliveries, vehicles: sampleVehicles });

        expect(optRes.status).toBe(200);
        expect(optRes.body.scenario).toBe(scenario);
        expect(optRes.body.road_profile.scenario).toBe(scenario);
        expect(runSpy.mock.calls[0][0].road_profiles.scenario).toBe(scenario);
        expect(runSpy.mock.calls[0][0].road_profiles.traffic_scores[0][1]).toBe(3.7);
        expect(runSpy.mock.calls[0][0].road_profiles.road_statuses[0][1]).toBe(
          scenario === 'roadworks' ? 'maintenance' : 'active'
        );

        const cmpRes = await request(app)
          .post('/api/optimize/compare')
          .set(adminAuth)
          .send({ scenario, deliveries: sampleDeliveries, vehicles: sampleVehicles });

        expect(cmpRes.status).toBe(200);
        expect(cmpRes.body.scenario).toBe(scenario);
        expect(cmpRes.body.road_profile.scenario).toBe(scenario);
        expect(runSpy.mock.calls[1][0].road_profiles.scenario).toBe(scenario);
      }
    );

    it.each([
      ['unsupported string', 'cyclone'],
      ['all keyword', 'all'],
      ['numeric value', 42],
      ['boolean value', true],
      ['array value', ['baseline']],
    ])('rejects invalid scenario (%s) with 400 on optimize and compare', async (_label, badScenario) => {
      const runSpy = jest.spyOn(pythonOptimizerService, 'runOptimization');

      const optRes = await request(app)
        .post('/api/optimize')
        .set(adminAuth)
        .send({ scenario: badScenario, deliveries: sampleDeliveries, vehicles: sampleVehicles });

      expect(optRes.status).toBe(400);
      expect(optRes.body.error).toBe('Invalid scenario');

      const cmpRes = await request(app)
        .post('/api/optimize/compare')
        .set(adminAuth)
        .send({ scenario: badScenario, deliveries: sampleDeliveries, vehicles: sampleVehicles });

      expect(cmpRes.status).toBe(400);
      expect(cmpRes.body.error).toBe('Invalid scenario');
      expect(runSpy).not.toHaveBeenCalled();
    });
  });

  describe('Zone mapping, node order, direction handling, and missing/unmatched zones', () => {
    it('preserves exact DEPOT + deliveries node order and maps depot/delivery zones accurately', () => {
      const segments = [
        {
          segment_id: 'S-DEPOT-SITA',
          from_zone: 'DEPOT',
          to_zone: 'Sitabuldi',
          direction: 'bidirectional',
          scenario: 'baseline',
          traffic_score: 2.4,
          road_condition_score: 1.5,
          status: 'active',
          source: 'demo',
          is_demo: 1,
        },
        {
          segment_id: 'S-SITA-DHAR',
          from_zone: 'Sitabuldi',
          to_zone: 'Dharampeth',
          direction: 'bidirectional',
          scenario: 'weekday_peak',
          traffic_score: 4.4,
          road_condition_score: 1.8,
          status: 'active',
          source: 'demo',
          is_demo: 1,
        },
      ];

      const payload = roadSegmentService.buildOptimizationRoadProfilePayload(segments, {
        scenario: 'weekday_peak',
        depot: { latitude: 21.145, longitude: 79.088 },
        deliveries: sampleDeliveries,
      });

      // Exact payload order: DEPOT, D303, D101, D202 (never sorted alphabetically)
      expect(payload.node_ids).toEqual(['DEPOT', 'D303', 'D101', 'D202']);
      expect(payload.depot_zone).toBe('DEPOT');
      expect(payload.node_zones).toEqual(['DEPOT', 'Sitabuldi', 'Dharampeth', 'Itwari']);
      expect(payload.delivery_zones).toEqual({
        D303: 'Sitabuldi',
        D101: 'Dharampeth',
        D202: 'Itwari',
      });

      // Index 0 (DEPOT) <-> Index 1 (D303 / Sitabuldi) uses baseline fallback
      expect(payload.traffic_scores[0][1]).toBe(2.4);
      expect(payload.traffic_scores[1][0]).toBe(2.4);
      expect(payload.edge_scenarios[0][1]).toBe('baseline');

      // Index 1 (Sitabuldi) <-> Index 2 (Dharampeth) uses weekday_peak override
      expect(payload.traffic_scores[1][2]).toBe(4.4);
      expect(payload.road_condition_scores[1][2]).toBe(1.8);
      expect(payload.directions[1][2]).toBe('bidirectional');
      expect(payload.road_statuses[1][2]).toBe('active');
      expect(payload.edge_scenarios[1][2]).toBe('weekday_peak');
      expect(payload.edge_sources[1][2]).toBe('demo');

      // Explicit depot zone override is normalized and mapped
      const customDepotPayload = roadSegmentService.buildOptimizationRoadProfilePayload(segments, {
        scenario: 'weekday_peak',
        depot: { latitude: 21.145, longitude: 79.088, zone: '  sitabuldi ' },
        deliveries: [sampleDeliveries[1]],
      });
      expect(customDepotPayload.depot_zone).toBe('Sitabuldi');
      expect(customDepotPayload.node_zones).toEqual(['Sitabuldi', 'Dharampeth']);
      expect(customDepotPayload.traffic_scores[0][1]).toBe(4.4);
    });

    it('enforces one_way/directed vs bidirectional directionality and preserves closed/maintenance statuses while excluding inactive', () => {
      const segments = [
        {
          segment_id: 'ONEWAY-SITA-ITW',
          from_zone: 'Sitabuldi',
          to_zone: 'Itwari',
          direction: 'one_way',
          scenario: 'roadworks',
          traffic_score: 4.7,
          road_condition_score: 3.9,
          status: 'closed',
          source: 'manual',
          is_demo: 0,
        },
        {
          segment_id: 'DIR-DHAR-SITA',
          from_zone: 'Dharampeth',
          to_zone: 'Sitabuldi',
          direction: 'directed',
          scenario: 'roadworks',
          traffic_score: 3.5,
          road_condition_score: 2.8,
          status: 'maintenance',
          source: 'manual',
          is_demo: 0,
        },
        {
          segment_id: 'INACTIVE-DEPOT-SITA',
          from_zone: 'DEPOT',
          to_zone: 'Sitabuldi',
          direction: 'bidirectional',
          scenario: 'roadworks',
          traffic_score: 5.0,
          road_condition_score: 5.0,
          status: 'inactive',
          source: 'manual',
          is_demo: 0,
        },
      ];

      const payload = roadSegmentService.buildOptimizationRoadProfilePayload(segments, {
        scenario: 'roadworks',
        deliveries: sampleDeliveries, // DEPOT, D303 (Sitabuldi), D101 (Dharampeth), D202 (Itwari)
      });

      // Sitabuldi (idx 1) -> Itwari (idx 3) is one_way closed
      expect(payload.traffic_scores[1][3]).toBe(4.7);
      expect(payload.road_condition_scores[1][3]).toBe(3.9);
      expect(payload.directions[1][3]).toBe('one_way');
      expect(payload.road_statuses[1][3]).toBe('closed');

      // Reverse Itwari (idx 3) -> Sitabuldi (idx 1) must NOT match
      expect(payload.traffic_scores[3][1]).toBeNull();
      expect(payload.directions[3][1]).toBeNull();
      expect(payload.road_statuses[3][1]).toBeNull();

      // Dharampeth (idx 2) -> Sitabuldi (idx 1) is directed maintenance; reverse is null
      expect(payload.traffic_scores[2][1]).toBe(3.5);
      expect(payload.directions[2][1]).toBe('directed');
      expect(payload.road_statuses[2][1]).toBe('maintenance');
      expect(payload.traffic_scores[1][2]).toBeNull();

      // Inactive segment DEPOT <-> Sitabuldi must be excluded
      expect(payload.traffic_scores[0][1]).toBeNull();
      expect(payload.traffic_scores[1][0]).toBeNull();
      expect(payload.stats.segment_count).toBe(2);
    });

    it('reports missing-zone deliveries and matched/unmatched zone-pair statistics without inventing scores', () => {
      const segments = [
        {
          segment_id: 'S-DEPOT-SITA',
          from_zone: 'DEPOT',
          to_zone: 'Sitabuldi',
          direction: 'bidirectional',
          scenario: 'baseline',
          traffic_score: 2.5,
          road_condition_score: 1.5,
          status: 'active',
          source: 'demo',
          is_demo: 1,
        },
      ];

      const deliveriesWithGaps = [
        { delivery_id: 'D1', latitude: 21.1465, longitude: 79.088, weight: 20, zone: 'Sitabuldi' },
        { delivery_id: 'D2', latitude: 21.178, longitude: 79.105, weight: 20, zone: 'Mankapur' },
        { delivery_id: 'D3', latitude: 21.15, longitude: 79.09, weight: 20, zone: '' },
        { delivery_id: 'D4', latitude: 21.16, longitude: 79.08, weight: 20 },
      ];

      const payload = roadSegmentService.buildOptimizationRoadProfilePayload(segments, {
        scenario: 'baseline',
        deliveries: deliveriesWithGaps,
      });

      expect(payload.node_ids).toEqual(['DEPOT', 'D1', 'D2', 'D3', 'D4']);
      expect(payload.node_zones).toEqual(['DEPOT', 'Sitabuldi', 'Mankapur', null, null]);
      expect(payload.missing_zone_deliveries).toEqual(['D3', 'D4']);
      expect(payload.missing_zone_count).toBe(2);
      expect(payload.unmatched_zones).toEqual(['Mankapur']);

      // 5 nodes -> 5 * 4 = 20 directed off-diagonal pairs; only DEPOT<->D1 (2 pairs) match
      expect(payload.stats.total_pairs).toBe(20);
      expect(payload.stats.matched_pairs).toBe(2);
      expect(payload.stats.unmatched_pairs).toBe(18);
      expect(payload.stats.coverage_pct).toBe(10);
      expect(payload.stats.matched_zone_pair_count).toBe(2);
      expect(payload.stats.unmatched_zone_pairs).toEqual([
        { from_zone: 'DEPOT', to_zone: 'Mankapur' },
        { from_zone: 'Mankapur', to_zone: 'DEPOT' },
        { from_zone: 'Mankapur', to_zone: 'Sitabuldi' },
        { from_zone: 'Sitabuldi', to_zone: 'Mankapur' },
      ]);
      expect(payload.traffic_scores[0][2]).toBeNull();
      expect(payload.traffic_scores[0][3]).toBeNull();
    });
  });

  describe('Security, provenance, persistence, and Task 2/3 preservation', () => {
    it('ignores client-supplied road matrices, road profiles, scores, and environment overrides', async () => {
      createSegment({
        segment_id: 'T4B-DB-MONSOON',
        from_zone: 'DEPOT',
        to_zone: 'Sitabuldi',
        scenario: 'monsoon',
        traffic_score: 3.9,
        road_condition_score: 4.2,
        status: 'active',
        source: 'manual',
        is_demo: 0,
      });

      const fakeOsrmMatrix = {
        node_ids: ['DEPOT', 'D303', 'D101', 'D202'],
        source: 'osrm',
        distances_km: [
          [0, 1.1, 2.2, 3.3],
          [1.1, 0, 1.5, 2.5],
          [2.2, 1.5, 0, 2.0],
          [3.3, 2.5, 2.0, 0],
        ],
        durations_min: [
          [0, 3, 6, 9],
          [3, 0, 4, 7],
          [6, 4, 0, 5],
          [9, 7, 5, 0],
        ],
      };

      jest.spyOn(roadMatrixService, 'buildRoadMatrix').mockResolvedValue(fakeOsrmMatrix);
      jest.spyOn(realtimeService, 'getRealtimeData').mockResolvedValue({
        status: 'success',
        source: 'live',
        timestamp: '2026-12-10T10:00:00.000Z',
        weather: { score: 1.5, condition: 'Partly cloudy', source: 'Open-Meteo' },
        traffic: { score: 3.0, status: 'Moderate', source: 'fallback' },
      });

      const runSpy = jest.spyOn(pythonOptimizerService, 'runOptimization');

      const forgedClientPayload = {
        scenario: 'monsoon',
        deliveries: sampleDeliveries,
        vehicles: sampleVehicles,
        road_matrix: {
          source: 'osrm',
          node_ids: ['SPOOF'],
          distances_km: [[999]],
          durations_min: [[999]],
        },
        road_profiles: {
          scenario: 'baseline',
          source: 'live',
          traffic_scores: [[5, 5, 5, 5]],
        },
        road_condition_scores: [[5, 5, 5, 5]],
        traffic_scores: [[5, 5, 5, 5]],
        road_conditions: { spoofed: true },
        environment: { weather: { scope: 'global', score: 5.0, source: 'Open-Meteo' } },
      };

      const res = await request(app)
        .post('/api/optimize')
        .set(adminAuth)
        .send(forgedClientPayload);

      expect(res.status).toBe(200);
      expect(runSpy).toHaveBeenCalledTimes(1);

      const forwarded = runSpy.mock.calls[0][0];
      // Client-supplied matrices/scores/environment must be completely ignored
      expect(forwarded.road_matrix).toEqual(fakeOsrmMatrix);
      expect(forwarded.environment.weather.score).toBe(1.5);
      expect(forwarded.road_profiles.scenario).toBe('monsoon');
      expect(forwarded.road_profiles.source).toBe('manual');
      expect(forwarded.road_profiles.source).not.toBe('live');
      expect(forwarded.road_profiles.node_ids).toEqual(['DEPOT', 'D303', 'D101', 'D202']);
      expect(forwarded.road_profiles.traffic_scores[0][1]).toBe(3.9);
      expect(forwarded.road_profiles.road_condition_scores[0][1]).toBe(4.2);
      expect(forwarded.road_condition_scores).toBeUndefined();
      expect(forwarded.traffic_scores).toBeUndefined();
      expect(forwarded.road_conditions).toBeUndefined();

      // Existing OSRM and weather metadata reporting remain unchanged
      expect(res.body.travel_matrix_source).toBe('osrm');
      expect(res.body.weather).toEqual({
        role: 'metadata',
        available: true,
        applied: false,
        included_in_cost: false,
        score: 1.5,
        source: 'Open-Meteo',
        scope: 'global',
        reason: null,
      });
      expect(res.body.factors_excluded).toContain('weather');

      // Persisted history stores scenario & summary without large matrices
      const savedRun = db.getOptimizationRunById(res.body.run_id);
      expect(savedRun).not.toBeNull();
      expect(savedRun.input_config.scenario).toBe('monsoon');
      expect(savedRun.input_config.road_profile).toBeDefined();
      expect(savedRun.input_config.road_profile.source).toBe('manual');
      expect(savedRun.input_config.road_profiles).toBeUndefined();
      expect(savedRun.input_config.road_matrix).toBeUndefined();
      expect(savedRun.result.scenario).toBe('monsoon');
      expect(savedRun.result.road_profile.traffic_scores).toBeUndefined();
    }, 30000);

    it('ignores client-supplied road matrices on /api/optimize/compare and uses DB road profiles', async () => {
      createSegment({
        segment_id: 'T4B-CMP-WKND',
        from_zone: 'DEPOT',
        to_zone: 'Sitabuldi',
        scenario: 'weekend',
        traffic_score: 1.7,
        road_condition_score: 1.6,
        status: 'active',
        source: 'manual',
        is_demo: 0,
      });

      jest.spyOn(roadMatrixService, 'buildRoadMatrix').mockResolvedValue({
        node_ids: ['DEPOT', 'D303', 'D101', 'D202'],
        source: null,
        reason: 'stubbed in test',
      });

      const runSpy = jest.spyOn(pythonOptimizerService, 'runOptimization');

      const res = await request(app)
        .post('/api/optimize/compare')
        .set(adminAuth)
        .send({
          scenario: 'weekend',
          deliveries: sampleDeliveries,
          vehicles: sampleVehicles,
          road_profiles: { scenario: 'roadworks', traffic_scores: [[5, 5, 5, 5]] },
          road_matrix: { source: 'osrm', node_ids: ['FAKE'], distances_km: [[1]], durations_min: [[1]] },
          traffic_scores: [[5, 5, 5, 5]],
        });

      expect(res.status).toBe(200);
      expect(res.body.scenario).toBe('weekend');
      expect(res.body.road_profile.scenario).toBe('weekend');
      expect(res.body.road_profile.source).toBe('manual');
      expect(runSpy).toHaveBeenCalledTimes(1);
      const forwarded = runSpy.mock.calls[0][0];
      expect(forwarded.road_profiles.scenario).toBe('weekend');
      expect(forwarded.road_profiles.traffic_scores[0][1]).toBe(1.7);
      expect(forwarded.road_matrix.node_ids).toEqual(['DEPOT', 'D303', 'D101', 'D202']);
      expect(forwarded.traffic_scores).toBeUndefined();
    }, 35000);

    it('forwards road_profiles via JSON stdin in pythonOptimizerService and preserves node_ids order with OSRM road_matrix', async () => {
      const seedRes = await request(app).post('/api/road-segments/demo/seed').set(adminAuth);
      expect(seedRes.status).toBe(200);

      jest.spyOn(roadMatrixService, 'buildRoadMatrix').mockResolvedValue({
        node_ids: ['DEPOT', 'D303', 'D101', 'D202'],
        source: null,
        reason: 'offline in test',
      });

      const runSpy = jest.spyOn(pythonOptimizerService, 'runOptimization');

      const res = await request(app)
        .post('/api/optimize/compare')
        .set(adminAuth)
        .send({
          scenario: 'weekday_peak',
          deliveries: sampleDeliveries,
          vehicles: sampleVehicles,
        });

      expect(res.status).toBe(200);
      expect(res.body.scenario).toBe('weekday_peak');
      expect(res.body.road_profile.scenario).toBe('weekday_peak');
      expect(res.body.road_profile.source).toBe('demo');
      expect(res.body.road_profile.has_demo_data).toBe(true);
      expect(res.body.weather.role).toBe('metadata');
      expect(res.body.weather.included_in_cost).toBe(false);
      expect(res.body.distance_based).toBeDefined();
      expect(res.body.multifactor).toBeDefined();

      const forwarded = runSpy.mock.calls[0][0];
      expect(forwarded.road_profiles.node_ids).toEqual(forwarded.road_matrix.node_ids);
      expect(forwarded.road_profiles.node_ids).toEqual(['DEPOT', 'D303', 'D101', 'D202']);
      // Sitabuldi (idx 1) -> Dharampeth (idx 2) has weekday_peak override SEG-PEAK-01 (4.4)
      expect(forwarded.road_profiles.traffic_scores[1][2]).toBe(4.4);
      expect(forwarded.road_profiles.edge_scenarios[1][2]).toBe('weekday_peak');
      // DEPOT (idx 0) -> Sitabuldi (idx 1) inherits baseline SEG-BASE-01 (2.4)
      expect(forwarded.road_profiles.traffic_scores[0][1]).toBe(2.4);
      expect(forwarded.road_profiles.edge_scenarios[0][1]).toBe('baseline');
      // Sitabuldi (idx 1) -> Itwari (idx 3) is one_way SEG-PEAK-02 (4.7)
      expect(forwarded.road_profiles.traffic_scores[1][3]).toBe(4.7);
      expect(forwarded.road_profiles.directions[1][3]).toBe('one_way');
      // Itwari (idx 3) -> Sitabuldi (idx 1) has no segment (one_way only)
      expect(forwarded.road_profiles.traffic_scores[3][1]).toBeNull();
    }, 35000);
  });

  describe('Task 4B.1 — default_csv alignment, status policy, fallback, and duplicate resolution', () => {
    it('aligns default_csv node_ids, ordering, and zones identically between Node.js and Python', async () => {
      jest.spyOn(db, 'getOptimizationInputFromDatabase').mockReturnValue({ deliveries: [], vehicles: [] });
      await request(app).post('/api/road-segments/demo/seed').set(adminAuth);

      const runSpy = jest.spyOn(pythonOptimizerService, 'runOptimization');

      const res = await request(app)
        .post('/api/optimize')
        .set(adminAuth)
        .send({ scenario: 'monsoon' });

      expect(res.status).toBe(200);
      expect(res.body.input_source).toBe('default_csv');
      expect(res.body.deliveries_considered).toBeUndefined();
      expect(res.body.scenario).toBe('monsoon');
      expect(res.body.road_profile.aligned).toBe(true);
      expect(res.body.road_profile.node_source).toBe('default_csv');
      expect(res.body.road_profile.node_count).toBe(13);

      const forwarded = runSpy.mock.calls[0][0];
      expect(forwarded.deliveries).toBeUndefined();
      expect(forwarded.road_profiles.aligned).toBe(true);
      expect(forwarded.road_profiles.alignment_reason).toBeNull();
      expect(forwarded.road_profiles.traffic_scores).toHaveLength(13);
      expect(forwarded.road_profiles.traffic_scores[0]).toHaveLength(13);

      // Verify exact node order matches Python's create_locations(*load_data())
      const pythonIdsJson = execFileSync(
        config.PYTHON_PATH,
        ['-c', 'import json; from algorithms.vrp.vrp_solver import load_data, create_locations; d, _ = load_data(); print(json.dumps([loc["id"] for loc in create_locations(d)]))'],
        { cwd: config.PROJECT_ROOT, encoding: 'utf8' }
      ).trim();
      const pythonNodeIds = JSON.parse(pythonIdsJson);

      expect(forwarded.road_profiles.node_ids).toEqual(pythonNodeIds);
      expect(forwarded.road_profiles.node_zones).toEqual([
        'DEPOT',
        'Nagpur Central',
        'Dharampeth',
        'Sadar',
        'Manish Nagar',
        'Trimurti Nagar',
        'Pratap Nagar',
        'Wardha Road',
        'Itwari',
        'Mahal',
        'Jaripatka',
        'Ajni',
        'Medical Square',
      ]);
      // Zones not present in Nagpur road_segments (e.g. Nagpur Central, Mahal, Jaripatka) remain explicitly unmatched
      expect(forwarded.road_profiles.unmatched_zones).toEqual(['Jaripatka', 'Mahal', 'Nagpur Central']);

      // Verify same default_csv alignment on /api/optimize/compare
      const cmpRes = await request(app)
        .post('/api/optimize/compare')
        .set(adminAuth)
        .send({ scenario: 'monsoon' });
      expect(cmpRes.status).toBe(200);
      expect(cmpRes.body.road_profile.aligned).toBe(true);
      expect(cmpRes.body.road_profile.node_source).toBe('default_csv');
      expect(runSpy.mock.calls[1][0].road_profiles.node_ids).toEqual(pythonNodeIds);
    }, 35000);

    it('fails alignment safely with clear metadata when CSV data cannot be resolved', async () => {
      // Direct loader checks: missing file and malformed CSV
      const missingRes = roadSegmentService.loadDefaultCsvDeliveries('/nonexistent/path/deliveries.csv');
      expect(missingRes.ok).toBe(false);
      expect(missingRes.deliveries).toBeNull();
      expect(missingRes.reason).toMatch(/could not be found/i);

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-bad-csv-'));
      const badCsvPath = path.join(tmpDir, 'deliveries.csv');
      fs.writeFileSync(badCsvPath, 'delivery_id,latitude,longitude,weight\nD001,999,79.08,10\n', 'utf8');
      try {
        const badRes = roadSegmentService.loadDefaultCsvDeliveries(badCsvPath);
        expect(badRes.ok).toBe(false);
        expect(badRes.reason).toMatch(/Invalid delivery values/i);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }

      // Controller integration check when CSV resolution fails
      jest.spyOn(db, 'getOptimizationInputFromDatabase').mockReturnValue({ deliveries: [], vehicles: [] });
      jest.spyOn(roadSegmentService, 'loadDefaultCsvDeliveries').mockReturnValue({
        ok: false,
        deliveries: null,
        reason: 'Simulated CSV read failure',
      });
      const runSpy = jest.spyOn(pythonOptimizerService, 'runOptimization').mockResolvedValue({
        routes: [],
        total_cost: 0,
        total_load: 0,
      });

      const res = await request(app)
        .post('/api/optimize')
        .set(adminAuth)
        .send({});

      expect(res.status).toBe(200);
      expect(res.body.road_profile.aligned).toBe(false);
      expect(res.body.road_profile.alignment_reason).toBe('Simulated CSV read failure');
      expect(res.body.road_profile.node_count).toBe(0);

      const forwarded = runSpy.mock.calls[0][0];
      expect(forwarded.road_profiles.aligned).toBe(false);
      expect(forwarded.road_profiles.alignment_reason).toBe('Simulated CSV read failure');
      expect(forwarded.road_profiles.node_ids).toEqual([]);
      expect(forwarded.road_profiles.traffic_scores).toEqual([]);

      // Direct payload builder check when a delivery lacks delivery_id
      const missingIdPayload = roadSegmentService.buildOptimizationRoadProfilePayload([], {
        deliveries: [{ latitude: 21.14, longitude: 79.08, weight: 10, zone: 'Sitabuldi' }],
      });
      expect(missingIdPayload.aligned).toBe(false);
      expect(missingIdPayload.alignment_reason).toMatch(/missing delivery_id/i);
      expect(missingIdPayload.node_ids).toEqual([]);
      expect(missingIdPayload.traffic_scores).toEqual([]);
    });

    it('enforces explicit active, maintenance, closed, and inactive status semantics and prevents silent active fallback', () => {
      const segments = [
        // Baseline has active corridors
        {
          segment_id: 'BASE-DEPOT-SITA',
          from_zone: 'DEPOT',
          to_zone: 'Sitabuldi',
          direction: 'bidirectional',
          scenario: 'baseline',
          traffic_score: 2.0,
          road_condition_score: 1.5,
          status: 'active',
          source: 'demo',
          is_demo: 1,
        },
        {
          segment_id: 'BASE-SITA-DHAR',
          from_zone: 'Sitabuldi',
          to_zone: 'Dharampeth',
          direction: 'bidirectional',
          scenario: 'baseline',
          traffic_score: 2.2,
          road_condition_score: 1.8,
          status: 'active',
          source: 'demo',
          is_demo: 1,
        },
        {
          segment_id: 'BASE-DHAR-ITW',
          from_zone: 'Dharampeth',
          to_zone: 'Itwari',
          direction: 'bidirectional',
          scenario: 'baseline',
          traffic_score: 2.5,
          road_condition_score: 2.0,
          status: 'active',
          source: 'demo',
          is_demo: 1,
        },
        // Roadworks overrides Sitabuldi <-> Dharampeth as maintenance, Dharampeth <-> Itwari as closed,
        // and has an inactive DEPOT <-> Sitabuldi record which must be excluded so baseline applies
        {
          segment_id: 'WORK-SITA-DHAR-MAINT',
          from_zone: 'Sitabuldi',
          to_zone: 'Dharampeth',
          direction: 'bidirectional',
          scenario: 'roadworks',
          traffic_score: 4.1,
          road_condition_score: 3.7,
          status: 'maintenance',
          source: 'manual',
          is_demo: 0,
        },
        {
          segment_id: 'WORK-DHAR-ITW-CLOSED',
          from_zone: 'Dharampeth',
          to_zone: 'Itwari',
          direction: 'bidirectional',
          scenario: 'roadworks',
          traffic_score: 5.0,
          road_condition_score: 4.9,
          status: 'closed',
          source: 'manual',
          is_demo: 0,
        },
        {
          segment_id: 'WORK-DEPOT-SITA-INACTIVE',
          from_zone: 'DEPOT',
          to_zone: 'Sitabuldi',
          direction: 'bidirectional',
          scenario: 'roadworks',
          traffic_score: 4.9,
          road_condition_score: 4.9,
          status: 'inactive',
          source: 'manual',
          is_demo: 0,
        },
      ];

      const payload = roadSegmentService.buildOptimizationRoadProfilePayload(segments, {
        scenario: 'roadworks',
        fallbackToBaseline: true,
        deliveries: sampleDeliveries, // DEPOT (0), Sitabuldi (1), Dharampeth (2), Itwari (3)
      });

      expect(payload.status_policy.active.restricted).toBe(false);
      expect(payload.status_policy.maintenance.restricted).toBe(true);
      expect(payload.status_policy.maintenance.traversable).toBe(true);
      expect(payload.status_policy.maintenance.blocked).toBe(false);
      expect(payload.status_policy.maintenance.policy).toBe('restricted_maintenance');
      expect(payload.status_policy.closed.blocked).toBe(true);
      expect(payload.status_policy.closed.traversable).toBe(false);
      expect(payload.status_policy.inactive.policy).toBe('excluded');

      // Inactive roadworks record excluded -> DEPOT <-> Sitabuldi inherits baseline active
      expect(payload.road_statuses[0][1]).toBe('active');
      expect(payload.edge_policies[0][1]).toBe('normal');
      expect(payload.edge_scenarios[0][1]).toBe('baseline');

      // Maintenance overrides baseline active and is explicitly restricted_maintenance
      expect(payload.road_statuses[1][2]).toBe('maintenance');
      expect(payload.edge_policies[1][2]).toBe('restricted_maintenance');
      expect(payload.edge_scenarios[1][2]).toBe('roadworks');
      expect(payload.road_statuses[2][1]).toBe('maintenance');
      expect(payload.edge_policies[2][1]).toBe('restricted_maintenance');

      // Closed overrides baseline active and is explicitly blocked
      expect(payload.road_statuses[2][3]).toBe('closed');
      expect(payload.edge_policies[2][3]).toBe('blocked');
      expect(payload.edge_scenarios[2][3]).toBe('roadworks');

      // Status counts distinguish active vs maintenance vs closed pairs
      expect(payload.stats.status_counts).toEqual({
        active_pairs: 2,
        maintenance_pairs: 2,
        closed_pairs: 2,
      });
      expect(payload.stats.segment_status_counts).toEqual({
        active: 1,
        maintenance: 1,
        closed: 1,
      });
    });

    it('handles fallback_to_baseline=false and directional one_way overrides without leaking reverse baseline edges unless enabled', () => {
      const segments = [
        {
          segment_id: 'BASE-SITA-ITW-BI',
          from_zone: 'Sitabuldi',
          to_zone: 'Itwari',
          direction: 'bidirectional',
          scenario: 'baseline',
          traffic_score: 2.8,
          road_condition_score: 2.1,
          status: 'active',
          source: 'demo',
          is_demo: 1,
        },
        {
          segment_id: 'BASE-DEPOT-SITA',
          from_zone: 'DEPOT',
          to_zone: 'Sitabuldi',
          direction: 'bidirectional',
          scenario: 'baseline',
          traffic_score: 2.1,
          road_condition_score: 1.4,
          status: 'active',
          source: 'demo',
          is_demo: 1,
        },
        {
          segment_id: 'PEAK-SITA-ITW-ONE',
          from_zone: 'Sitabuldi',
          to_zone: 'Itwari',
          direction: 'one_way',
          scenario: 'weekday_peak',
          traffic_score: 4.8,
          road_condition_score: 2.5,
          status: 'active',
          source: 'manual',
          is_demo: 0,
        },
      ];

      // Without baseline fallback: only Sitabuldi -> Itwari matches; reverse Itwari -> Sitabuldi and DEPOT <-> Sitabuldi are null
      const noFallback = roadSegmentService.buildOptimizationRoadProfilePayload(segments, {
        scenario: 'weekday_peak',
        fallbackToBaseline: false,
        deliveries: sampleDeliveries,
      });
      expect(noFallback.traffic_scores[1][3]).toBe(4.8);
      expect(noFallback.directions[1][3]).toBe('one_way');
      expect(noFallback.traffic_scores[3][1]).toBeNull();
      expect(noFallback.traffic_scores[0][1]).toBeNull();

      // With baseline fallback: forward Sitabuldi -> Itwari uses weekday_peak one_way; unmatched reverse and DEPOT inherit baseline
      const withFallback = roadSegmentService.buildOptimizationRoadProfilePayload(segments, {
        scenario: 'weekday_peak',
        fallbackToBaseline: true,
        deliveries: sampleDeliveries,
      });
      expect(withFallback.traffic_scores[1][3]).toBe(4.8);
      expect(withFallback.edge_scenarios[1][3]).toBe('weekday_peak');
      expect(withFallback.traffic_scores[3][1]).toBe(2.8);
      expect(withFallback.edge_scenarios[3][1]).toBe('baseline');
      expect(withFallback.traffic_scores[0][1]).toBe(2.1);
      expect(withFallback.edge_scenarios[0][1]).toBe('baseline');
    });

    it('resolves duplicate zone-pair records deterministically regardless of input ordering', () => {
      const segDemoActive = {
        segment_id: 'A-DEMO-ACTIVE',
        from_zone: 'DEPOT',
        to_zone: 'Sitabuldi',
        direction: 'bidirectional',
        scenario: 'roadworks',
        traffic_score: 2.0,
        road_condition_score: 1.5,
        status: 'active',
        source: 'demo',
        is_demo: 1,
        updated_at: '2026-12-01T00:00:00.000Z',
      };
      const segManualActiveOld = {
        segment_id: 'Z-MANUAL-ACTIVE-OLD',
        from_zone: 'DEPOT',
        to_zone: 'Sitabuldi',
        direction: 'bidirectional',
        scenario: 'roadworks',
        traffic_score: 3.1,
        road_condition_score: 2.4,
        status: 'active',
        source: 'manual',
        is_demo: 0,
        updated_at: '2026-12-02T00:00:00.000Z',
      };
      const segManualMaintNew = {
        segment_id: 'M-MANUAL-MAINT-NEW',
        from_zone: 'DEPOT',
        to_zone: 'Sitabuldi',
        direction: 'bidirectional',
        scenario: 'roadworks',
        traffic_score: 4.3,
        road_condition_score: 3.8,
        status: 'maintenance',
        source: 'manual',
        is_demo: 0,
        updated_at: '2026-12-09T00:00:00.000Z',
      };

      const forwardOrder = roadSegmentService.buildOptimizationRoadProfilePayload(
        [segDemoActive, segManualActiveOld, segManualMaintNew],
        { scenario: 'roadworks', deliveries: [sampleDeliveries[0]] }
      );
      const reverseOrder = roadSegmentService.buildOptimizationRoadProfilePayload(
        [segManualMaintNew, segManualActiveOld, segDemoActive],
        { scenario: 'roadworks', deliveries: [sampleDeliveries[0]] }
      );

      // Manual + more restrictive status (maintenance) wins deterministically in both orders,
      // and unused duplicates are excluded from segment_count and source metadata.
      expect(forwardOrder.segment_ids[0][1]).toBe('M-MANUAL-MAINT-NEW');
      expect(reverseOrder.segment_ids[0][1]).toBe('M-MANUAL-MAINT-NEW');
      expect(forwardOrder.road_statuses[0][1]).toBe('maintenance');
      expect(forwardOrder.traffic_scores[0][1]).toBe(4.3);
      expect(forwardOrder.source).toBe('manual');
      expect(forwardOrder.has_demo_data).toBe(false);
      expect(forwardOrder.stats.segment_count).toBe(1);
    });
  });
});
