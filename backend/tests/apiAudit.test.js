const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const config = require('../src/config/env');
const dbService = require('../src/services/dbService');

describe('Backend API Integration Audit', () => {
  const adminToken = jwt.sign({ id: 1, email: 'admin@pathwise.com', role: 'admin' }, config.JWT_SECRET, { expiresIn: '1h' });
  const adminAuth = { Authorization: `Bearer ${adminToken}` };

  const suffix = `audit_${Date.now()}`;
  const testVehicleId = `VA_${suffix}`;
  const testDeliveryId = `DA_${suffix}`;
  const createdRunIds = [];
  let testRiderUser = null;

  afterAll(() => {
    const database = dbService.getDb();
    for (const runId of createdRunIds) {
      database.prepare('DELETE FROM rerouting_events WHERE run_id = ?').run(runId);
      database.prepare('DELETE FROM optimization_runs WHERE run_id = ?').run(runId);
    }
    if (testRiderUser) {
      database.prepare('DELETE FROM rider_assignments WHERE user_id = ?').run(testRiderUser.id);
      database.prepare('DELETE FROM users WHERE id = ?').run(testRiderUser.id);
    }
    dbService.deleteDelivery(testDeliveryId);
    dbService.deleteVehicle(testVehicleId);
  });

  it('returns structured JSON 404 for unknown /api/* endpoints', async () => {
    const res = await request(app).get('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body).toEqual({
      error: 'Not Found',
      message: 'API endpoint GET /api/does-not-exist not found.',
    });
  });

  it('advertises PATCH in CORS preflight Access-Control-Allow-Methods', async () => {
    const res = await request(app)
      .options('/api/deliveries/D001/status')
      .set('Origin', 'http://localhost:5173')
      .set('Access-Control-Request-Method', 'PATCH');

    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-methods']).toContain('PATCH');
  });

  it('exposes root info, health, and normalized AHP weights', async () => {
    const rootRes = await request(app).get('/');
    expect(rootRes.status).toBe(200);
    expect(rootRes.body).toHaveProperty('endpoints');

    const ahpRes = await request(app).get('/api/ahp/weights');
    expect(ahpRes.status).toBe(200);
    const weights = Object.values(ahpRes.body.weights);
    expect(weights).toHaveLength(6);
    const total = weights.reduce((sum, w) => sum + w, 0);
    expect(total).toBeCloseTo(1.0, 3);
  });

  it('rejects null traffic_multipliers safely and validates A* detour payload', async () => {
    const missingRes = await request(app).post('/api/astar/detour').send({ start: 'DEPOT' });
    expect(missingRes.status).toBe(400);

    const nullMultRes = await request(app)
      .post('/api/astar/detour')
      .send({ start: 'DEPOT', goal: 'D006', traffic_multipliers: null });
    expect(nullMultRes.status).toBe(200);
    expect(nullMultRes.body).toHaveProperty('optimal_route');
  }, 15000);

  it('rejects partial database state in /api/optimize/compare cleanly with 400', async () => {
    const spy = jest.spyOn(dbService, 'getOptimizationInputFromDatabase').mockReturnValue({
      deliveries: [{ delivery_id: 'D_PARTIAL', latitude: 21.14, longitude: 79.08, weight: 10 }],
      vehicles: [],
    });

    const res = await request(app).post('/api/optimize/compare').set(adminAuth).send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Optimization input unavailable');
    spy.mockRestore();
  });

  it('enforces auth and role guards across protected CRUD, assignment, and optimization endpoints', async () => {
    // Unauthenticated mutations must return 401
    expect((await request(app).post('/api/deliveries').send({})).status).toBe(401);
    expect((await request(app).post('/api/vehicles').send({})).status).toBe(401);
    expect((await request(app).post('/api/optimize').send({})).status).toBe(401);
    expect((await request(app).post('/api/optimize/compare').send({})).status).toBe(401);
    expect((await request(app).get('/api/riders')).status).toBe(401);
    expect((await request(app).post('/api/rider/assignments').send({})).status).toBe(401);

    // Create a rider user via DB and verify rider cannot hit admin endpoints
    testRiderUser = dbService.createUser({
      name: 'Audit Rider',
      email: `audit_rider_${suffix}@test.com`,
      passwordHash: 'dummy',
      role: 'rider',
    });
    const riderToken = jwt.sign({ id: testRiderUser.id, email: testRiderUser.email, role: 'rider' }, config.JWT_SECRET, { expiresIn: '1h' });
    const riderAuth = { Authorization: `Bearer ${riderToken}` };

    expect((await request(app).get('/api/riders').set(riderAuth)).status).toBe(403);
    expect((await request(app).post('/api/vehicles').set(riderAuth).send({})).status).toBe(403);
    expect((await request(app).post('/api/deliveries').set(riderAuth).send({})).status).toBe(403);
    expect((await request(app).post('/api/optimize/compare').set(riderAuth).send({})).status).toBe(403);
  });

  it('prevents assigning a vehicle to an admin account and supports full logistics -> optimize -> reroute -> history flow', async () => {
    // 1. Create vehicle and delivery
    const vRes = await request(app).post('/api/vehicles').set(adminAuth).send({
      vehicle_id: testVehicleId,
      manufacturer: 'Tata',
      model: 'Ace EV',
      vehicle_class: 'mini-truck',
      configured_capacity_kg: 500,
      availability: 1,
      operational_status: 'available',
    });
    expect(vRes.status).toBe(201);

    const dRes = await request(app).post('/api/deliveries').set(adminAuth).send({
      delivery_id: testDeliveryId,
      recipient_name: 'Audit Customer',
      parcel_category: 'Electronics',
      weight: 50,
      priority: 'High',
      location: 'Sitabuldi, Nagpur',
      zone: 'Sitabuldi',
      latitude: 21.1458,
      longitude: 79.0882,
      status: 'pending',
    });
    expect(dRes.status).toBe(201);

    // 2. Reject assigning vehicle to admin (user id 1)
    const badAssign = await request(app)
      .post('/api/rider/assignments')
      .set(adminAuth)
      .send({ user_id: 1, vehicle_id: testVehicleId });
    expect(badAssign.status).toBe(400);
    expect(badAssign.body.message).toContain("cannot be assigned as a rider");

    // 3. Assign vehicle to rider, verify dashboard stats and rider assignments
    const assignRes = await request(app)
      .post('/api/rider/assignments')
      .set(adminAuth)
      .send({ user_id: testRiderUser.id, vehicle_id: testVehicleId });
    expect(assignRes.status).toBe(200);

    const riderToken = jwt.sign({ id: testRiderUser.id, email: testRiderUser.email, role: 'rider' }, config.JWT_SECRET, { expiresIn: '1h' });
    const myAssign = await request(app).get('/api/rider/assignments').set({ Authorization: `Bearer ${riderToken}` });
    expect(myAssign.status).toBe(200);
    expect(myAssign.body.vehicle.vehicle_id).toBe(testVehicleId);

    const statsRes = await request(app).get('/api/dashboard/stats');
    expect(statsRes.status).toBe(200);
    expect(statsRes.body.total_deliveries).toBeGreaterThanOrEqual(1);
    expect(statsRes.body.total_vehicles).toBeGreaterThanOrEqual(1);

    // 4. Optimize with custom payload, reroute, and verify clamped history limit
    const optRes = await request(app).post('/api/optimize').set(adminAuth).send({
      deliveries: [{ delivery_id: testDeliveryId, latitude: 21.1458, longitude: 79.0882, weight: 50, priority: 'High' }],
      vehicles: [{ vehicle_id: testVehicleId, capacity: 500, fuel_cost: 9.0 }],
    });
    expect(optRes.status).toBe(200);
    createdRunIds.push(optRes.body.run_id);

    const rerouteRes = await request(app).post('/api/reroute').set(adminAuth).send({
      run_id: optRes.body.run_id,
      vehicle_id: testVehicleId,
      incident_type: 'Traffic Congestion',
      incident_details: { location: testDeliveryId, severity: 'Medium' },
    });
    expect(rerouteRes.status).toBe(200);

    const historyRes = await request(app).get('/api/optimization/history?limit=-5');
    expect(historyRes.status).toBe(200);
    expect(Array.isArray(historyRes.body)).toBe(true);
    expect(historyRes.body.some((r) => r.run_id === optRes.body.run_id)).toBe(true);
  }, 30000);
});
