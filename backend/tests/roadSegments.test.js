const path = require('path');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const config = require('../src/config/env');
const db = require('../src/services/dbService');
const roadSegmentService = require('../src/services/roadSegmentService');

describe('Task 4A — Road Segment Data Management', () => {
  const adminToken = jwt.sign({ id: 1, role: 'admin' }, config.JWT_SECRET, { expiresIn: '15m' });
  const riderToken = jwt.sign({ id: 2, role: 'rider' }, config.JWT_SECRET, { expiresIn: '15m' });
  const adminAuth = { Authorization: `Bearer ${adminToken}` };
  const riderAuth = { Authorization: `Bearer ${riderToken}` };

  const createdIds = [];

  afterAll(() => {
    for (const id of createdIds) {
      db.deleteRoadSegment(id);
    }
  });

  describe('Database isolation, schema, and index', () => {
    it('uses temporary DATABASE_PATH isolation rather than data/pathwise.db', () => {
      const realDbPath = path.resolve(__dirname, '../../data/pathwise.db');
      expect(path.resolve(db.dbPath)).not.toBe(realDbPath);
    });

    it('creates the road_segments table and idx_road_segments_filters index', () => {
      const database = db.getDb();
      const columns = database.prepare('PRAGMA table_info(road_segments)').all().map((c) => c.name);
      expect(columns).toEqual(
        expect.arrayContaining([
          'segment_id',
          'name',
          'from_zone',
          'to_zone',
          'direction',
          'scenario',
          'traffic_score',
          'road_condition_score',
          'status',
          'effective_from',
          'effective_to',
          'source',
          'notes',
          'is_demo',
          'created_at',
          'updated_at',
        ])
      );

      const indexes = database.prepare("PRAGMA index_list('road_segments')").all().map((i) => i.name);
      expect(indexes).toContain('idx_road_segments_filters');
    });
  });

  describe('Zone normalization, record safety, and payload construction', () => {
    it('normalizes known Nagpur zones and handles missing/invalid zones safely', () => {
      expect(roadSegmentService.normalizeZone('  sitabuldi  ')).toBe('Sitabuldi');
      expect(roadSegmentService.normalizeZone('hingna_midc')).toBe('Hingna MIDC');
      expect(roadSegmentService.normalizeZone('civil   lines')).toBe('Civil Lines');
      expect(roadSegmentService.normalizeZone('mihan')).toBe('MIHAN');
      expect(roadSegmentService.normalizeZone('depot')).toBe('DEPOT');
      expect(roadSegmentService.normalizeZone('  Custom   Sector  ')).toBe('Custom Sector');

      expect(roadSegmentService.normalizeZone(null)).toBeNull();
      expect(roadSegmentService.normalizeZone(undefined)).toBeNull();
      expect(roadSegmentService.normalizeZone('')).toBeNull();
      expect(roadSegmentService.normalizeZone('   ')).toBeNull();
      expect(roadSegmentService.normalizeZone(123)).toBeNull();
    });

    it('skips invalid stored records safely and tracks missing delivery zones in payload construction', () => {
      const records = [
        {
          segment_id: 'VALID-BI',
          from_zone: 'sitabuldi',
          to_zone: 'dharampeth',
          direction: 'bidirectional',
          scenario: 'baseline',
          traffic_score: 2.5,
          road_condition_score: 1.5,
          status: 'active',
          source: 'manual',
          is_demo: 0,
        },
        {
          segment_id: 'VALID-ONE',
          from_zone: 'Sitabuldi',
          to_zone: 'Itwari',
          direction: 'one_way',
          scenario: 'weekday_peak',
          traffic_score: 4.5,
          road_condition_score: 2.0,
          status: 'active',
          source: 'demo',
          is_demo: 1,
        },
        // Corrupt/invalid records that must be safely skipped
        {
          segment_id: 'BAD-SCORE',
          from_zone: 'Sadar',
          to_zone: 'Ajni',
          scenario: 'baseline',
          traffic_score: 9.9,
          road_condition_score: 2.0,
          status: 'active',
        },
        {
          segment_id: 'MISSING-ZONE',
          from_zone: '   ',
          to_zone: 'Ajni',
          scenario: 'baseline',
          traffic_score: 2.0,
          road_condition_score: 2.0,
          status: 'active',
        },
        {
          segment_id: 'BAD-DATES',
          from_zone: 'Sadar',
          to_zone: 'Ajni',
          scenario: 'baseline',
          traffic_score: 2.0,
          road_condition_score: 2.0,
          effective_from: '2026-12-31T00:00:00.000Z',
          effective_to: '2026-01-01T00:00:00.000Z',
          status: 'active',
        },
      ];

      const deliveries = [
        { delivery_id: 'D1', zone: 'sitabuldi' },
        { delivery_id: 'D2', zone: '' },
        { delivery_id: 'D3', zone: null },
        { delivery_id: 'D4', zone: 'Mankapur' },
      ];

      const payload = roadSegmentService.buildRoadSegmentPayload(records, {
        scenario: 'weekday_peak',
        fallbackToBaseline: true,
        deliveries,
      });

      expect(payload.scenario).toBe('weekday_peak');
      expect(payload.excluded_invalid_count).toBe(3);
      expect(payload.segment_count).toBe(2);
      // 1 directed edge (Sitabuldi -> Itwari) + 2 bidirectional edges (Sitabuldi <-> Dharampeth)
      expect(payload.edge_count).toBe(3);
      expect(payload.edges.filter((e) => e.from_zone === 'Itwari' && e.to_zone === 'Sitabuldi')).toHaveLength(0);
      expect(payload.source).toBe('mixed');
      expect(payload.source).not.toBe('live');
      expect(payload.missing_zone_deliveries).toEqual(['D2', 'D3']);
      expect(payload.unmatched_zones).toEqual(['Mankapur']);
      expect(payload.delivery_zones.D1).toBe('Sitabuldi');
    });

    it('deduplicates baseline edges when overridden by a scenario', () => {
      const records = [
        {
          segment_id: 'BASE-1',
          from_zone: 'Sitabuldi',
          to_zone: 'Dharampeth',
          direction: 'bidirectional',
          scenario: 'baseline',
          traffic_score: 2.0,
          road_condition_score: 1.5,
          status: 'active',
          source: 'demo',
          is_demo: 1,
        },
        {
          segment_id: 'PEAK-1',
          from_zone: 'Dharampeth',
          to_zone: 'Sitabuldi',
          direction: 'bidirectional',
          scenario: 'weekday_peak',
          traffic_score: 4.5,
          road_condition_score: 1.5,
          status: 'active',
          source: 'demo',
          is_demo: 1,
        },
      ];

      const payload = roadSegmentService.buildRoadSegmentPayload(records, {
        scenario: 'weekday_peak',
        fallbackToBaseline: true,
      });

      expect(payload.segment_count).toBe(1);
      expect(payload.edge_count).toBe(2);
      expect(payload.edges.every((e) => e.segment_id === 'PEAK-1' && e.traffic_score === 4.5)).toBe(true);
    });
  });

  describe('Admin authorization enforcement', () => {
    const sample = {
      segment_id: 'SEG-AUTH-01',
      from_zone: 'Sitabuldi',
      to_zone: 'Sadar',
      scenario: 'baseline',
      traffic_score: 2.5,
      road_condition_score: 2.0,
    };

    it('rejects unauthenticated requests on write and seed endpoints with 401', async () => {
      expect((await request(app).post('/api/road-segments').send(sample)).status).toBe(401);
      expect((await request(app).put('/api/road-segments/SEG-AUTH-01').send(sample)).status).toBe(401);
      expect((await request(app).delete('/api/road-segments/SEG-AUTH-01')).status).toBe(401);
      expect((await request(app).post('/api/road-segments/demo/seed')).status).toBe(401);
    });

    it('rejects rider requests on write and seed endpoints with 403 Forbidden', async () => {
      expect((await request(app).post('/api/road-segments').set(riderAuth).send(sample)).status).toBe(403);
      expect((await request(app).put('/api/road-segments/SEG-AUTH-01').set(riderAuth).send(sample)).status).toBe(403);
      expect((await request(app).delete('/api/road-segments/SEG-AUTH-01').set(riderAuth)).status).toBe(403);
      expect((await request(app).post('/api/road-segments/demo/seed').set(riderAuth)).status).toBe(403);
    });
  });

  describe('Validation rules via API', () => {
    const baseSegment = {
      segment_id: 'SEG-VAL-BASE',
      from_zone: 'Sitabuldi',
      to_zone: 'Dharampeth',
      direction: 'bidirectional',
      scenario: 'baseline',
      traffic_score: 3,
      road_condition_score: 2,
      status: 'active',
    };

    it.each([
      ['traffic_score below 1', { traffic_score: 0.9 }],
      ['traffic_score above 5', { traffic_score: 5.1 }],
      ['traffic_score NaN/non-numeric', { traffic_score: 'fast' }],
      ['traffic_score boolean', { traffic_score: true }],
      ['road_condition_score below 1', { road_condition_score: 0 }],
      ['road_condition_score above 5', { road_condition_score: 6 }],
      ['road_condition_score empty', { road_condition_score: '' }],
      ['missing from_zone', { from_zone: '' }],
      ['missing to_zone', { to_zone: null }],
      ['missing segment_id', { segment_id: '   ' }],
      ['unsupported scenario', { scenario: 'cyclone' }],
      ['unsupported direction', { direction: 'diagonal' }],
      ['unsupported status', { status: 'unknown' }],
      ['invalid effective_from', { effective_from: 'not-a-date' }],
      ['effective_from after effective_to', {
        effective_from: '2026-10-15T00:00:00Z',
        effective_to: '2026-10-01T00:00:00Z',
      }],
      ['source labelled live', { source: 'live' }],
    ])('rejects %s with 400 Validation Error', async (_label, patch) => {
      const res = await request(app)
        .post('/api/road-segments')
        .set(adminAuth)
        .send({ ...baseSegment, segment_id: `SEG-BAD-${Date.now()}`, ...patch });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Validation Error');
    });

    it('rejects Infinity scores in service validation', () => {
      expect(() => roadSegmentService.validateScore(Infinity, 'traffic_score')).toThrow(/finite number/);
      expect(() => roadSegmentService.validateScore(-Infinity, 'traffic_score')).toThrow(/finite number/);
      expect(roadSegmentService.validateScore(1, 'traffic_score')).toBe(1);
      expect(roadSegmentService.validateScore(5, 'traffic_score')).toBe(5);
    });
  });

  describe('CRUD lifecycle and scenario filtering', () => {
    it('supports full create, read, update, delete lifecycle with zone normalization', async () => {
      const id = `SEG-CRUD-${Date.now()}`;
      createdIds.push(id);

      const createRes = await request(app)
        .post('/api/road-segments')
        .set(adminAuth)
        .send({
          segment_id: id,
          name: 'Hingna Industrial Link',
          from_zone: '  trimurti_nagar ',
          to_zone: 'hingna midc',
          direction: 'one_way',
          scenario: 'monsoon',
          traffic_score: 3.6,
          road_condition_score: 4.4,
          status: 'active',
          effective_from: '2026-06-01T00:00:00Z',
          effective_to: '2026-09-30T23:59:59Z',
        });

      expect(createRes.status).toBe(201);
      expect(createRes.body.segment_id).toBe(id);
      expect(createRes.body.from_zone).toBe('Trimurti Nagar');
      expect(createRes.body.to_zone).toBe('Hingna MIDC');
      expect(createRes.body.direction).toBe('one_way');
      expect(createRes.body.scenario).toBe('monsoon');
      expect(createRes.body.source).toBe('manual');
      expect(createRes.body.is_demo).toBe(0);

      // Duplicate ID returns 409 Conflict
      const dupRes = await request(app)
        .post('/api/road-segments')
        .set(adminAuth)
        .send({
          segment_id: id,
          from_zone: 'Trimurti Nagar',
          to_zone: 'Hingna MIDC',
          traffic_score: 2,
          road_condition_score: 2,
        });
      expect(dupRes.status).toBe(409);

      // Get by ID
      const getRes = await request(app).get(`/api/road-segments/${id}`);
      expect(getRes.status).toBe(200);
      expect(getRes.body.traffic_score).toBe(3.6);

      // Update
      const updateRes = await request(app)
        .put(`/api/road-segments/${id}`)
        .set(adminAuth)
        .send({
          from_zone: 'trimurti nagar',
          to_zone: 'Hingna MIDC',
          direction: 'bidirectional',
          scenario: 'roadworks',
          traffic_score: 4.8,
          road_condition_score: 4.9,
          status: 'closed',
          effective_from: '2026-10-01T00:00:00Z',
          effective_to: '2026-11-30T23:59:59Z',
        });
      expect(updateRes.status).toBe(200);
      expect(updateRes.body.scenario).toBe('roadworks');
      expect(updateRes.body.status).toBe('closed');
      expect(updateRes.body.direction).toBe('bidirectional');
      expect(updateRes.body.traffic_score).toBe(4.8);

      // Delete
      const delRes = await request(app).delete(`/api/road-segments/${id}`).set(adminAuth);
      expect(delRes.status).toBe(204);

      const missingRes = await request(app).get(`/api/road-segments/${id}`);
      expect(missingRes.status).toBe(404);
    });

    it('seeds labelled demo data across all 5 scenarios without ever labelling it live', async () => {
      const seedRes = await request(app).post('/api/road-segments/demo/seed').set(adminAuth);
      expect(seedRes.status).toBe(200);
      expect(seedRes.body.created).toBeGreaterThan(0);
      expect(seedRes.body.source).toBe('demo');
      expect(seedRes.body.is_demo).toBe(true);
      expect(seedRes.body.scenarios).toEqual(
        ['baseline', 'weekday_peak', 'weekend', 'monsoon', 'roadworks']
      );

      // Re-seeding is idempotent
      const reseedRes = await request(app).post('/api/road-segments/demo/seed').set(adminAuth);
      expect(reseedRes.status).toBe(200);
      expect(reseedRes.body.created).toBe(0);
      expect(reseedRes.body.skipped).toBe(seedRes.body.created);

      // Verify all seeded records are labelled demo and never live
      const allRes = await request(app).get('/api/road-segments?is_demo=1&limit=200');
      expect(allRes.status).toBe(200);
      expect(allRes.body.total).toBe(seedRes.body.created);
      for (const row of allRes.body.records) {
        expect(row.is_demo).toBe(1);
        expect(row.source).toBe('demo');
        expect(row.source).not.toBe('live');
        expect(row.traffic_score).toBeGreaterThanOrEqual(1);
        expect(row.traffic_score).toBeLessThanOrEqual(5);
        expect(row.road_condition_score).toBeGreaterThanOrEqual(1);
        expect(row.road_condition_score).toBeLessThanOrEqual(5);
      }

      // Filter each of the 5 scenarios
      for (const scenario of ['baseline', 'weekday_peak', 'weekend', 'monsoon', 'roadworks']) {
        const res = await request(app).get(`/api/road-segments?scenario=${scenario}`);
        expect(res.status).toBe(200);
        expect(res.body.records.length).toBeGreaterThan(0);
        expect(res.body.records.every((r) => r.scenario === scenario)).toBe(true);
      }

      // Effective-date filtering: July 2026 hits monsoon, excludes Oct-Dec roadworks
      const monsoonActive = await request(app)
        .get('/api/road-segments?scenario=monsoon&effective_at=2026-07-15T12:00:00Z');
      expect(monsoonActive.status).toBe(200);
      expect(monsoonActive.body.records.length).toBeGreaterThan(0);

      const monsoonOffSeason = await request(app)
        .get('/api/road-segments?scenario=monsoon&effective_at=2026-12-01T12:00:00Z');
      expect(monsoonOffSeason.status).toBe(200);
      expect(monsoonOffSeason.body.records.length).toBe(0);

      // Zone filtering (case-insensitive)
      const zoneRes = await request(app).get('/api/road-segments?zone=sitabuldi');
      expect(zoneRes.status).toBe(200);
      expect(zoneRes.body.records.length).toBeGreaterThan(0);
      expect(
        zoneRes.body.records.every((r) => r.from_zone === 'Sitabuldi' || r.to_zone === 'Sitabuldi')
      ).toBe(true);

      // Payload endpoint with fallback_to_baseline
      const payloadRes = await request(app)
        .get('/api/road-segments/payload?scenario=weekday_peak&fallback_to_baseline=true');
      expect(payloadRes.status).toBe(200);
      expect(payloadRes.body.scenario).toBe('weekday_peak');
      expect(payloadRes.body.source).toBe('demo');
      expect(payloadRes.body.has_demo_data).toBe(true);
      expect(payloadRes.body.edge_count).toBeGreaterThan(payloadRes.body.segment_count);

      // Invalid scenario query returns 400
      const badScenarioQuery = await request(app).get('/api/road-segments?scenario=unknown_mode');
      expect(badScenarioQuery.status).toBe(400);
    });
  });
});
