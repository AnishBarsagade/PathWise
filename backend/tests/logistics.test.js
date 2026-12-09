const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const db = require('../src/services/dbService');
const config = require('../src/config/env');

describe('Persistent logistics data APIs', () => {
  const suffix = `${Date.now()}`;
  const vehicleId = `VT${suffix}`;
  const deliveryId = `DT${suffix}`;
  const token = jwt.sign({ id: 1, role: 'admin' }, config.JWT_SECRET, { expiresIn: '5m' });
  const auth = { Authorization: `Bearer ${token}` };

  const createdUsers = [];

  afterAll(() => {
    const database = db.getDb();
    for (const userId of createdUsers) {
      database.prepare('DELETE FROM rider_assignments WHERE user_id = ?').run(userId);
      database.prepare('DELETE FROM users WHERE id = ?').run(userId);
    }
    db.deleteDelivery(deliveryId);
    db.deleteVehicle(vehicleId);
  });

  it('persists a delivery with optional and saved vehicle assignments', async () => {
    const vehicle = { vehicle_id: vehicleId, manufacturer: 'Test', model: 'Cargo', variant: 'Demo', vehicle_class: 'mini-truck', fuel_type: 'Diesel', registration_identifier: `SYN-TEST-${suffix}`, configured_capacity_kg: 100, availability: 1, operational_status: 'available' };
    expect((await request(app).post('/api/vehicles').set(auth).send(vehicle)).status).toBe(201);
    const delivery = { delivery_id: deliveryId, recipient_name: 'Synthetic Test Recipient', parcel_category: 'Documents and envelopes', weight: 2, priority: 'High', location: 'Synthetic test point, Nagpur', zone: 'Sitabuldi', latitude: 21.146, longitude: 79.088, status: 'pending', assigned_vehicle_id: '' };
    const created = await request(app).post('/api/deliveries').set(auth).send(delivery);
    expect(created.status).toBe(201);
    expect(created.body.assigned_vehicle_id).toBeNull();
    expect(created.body.latitude).toBeCloseTo(21.146);

    const updated = await request(app).put(`/api/deliveries/${deliveryId}`).set(auth).send({ ...delivery, weight: 3, assigned_vehicle_id: vehicleId });
    expect(updated.status).toBe(200);
    expect(updated.body.assigned_vehicle_id).toBe(vehicleId);
    expect(db.getDelivery(deliveryId).weight).toBe(3);

    const invalid = await request(app).put(`/api/deliveries/${deliveryId}`).set(auth).send({ ...delivery, assigned_vehicle_id: 'V_MISSING' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.message).toContain('Assigned vehicle does not exist');
  });

  it('updates delivery status via PATCH /api/deliveries/:id/status for admin and assigned rider', async () => {
    // 1. Admin can update status to in_progress
    const adminUpdate = await request(app)
      .patch(`/api/deliveries/${deliveryId}/status`)
      .set(auth)
      .send({ status: 'in_progress' });
    expect(adminUpdate.status).toBe(200);
    expect(adminUpdate.body.delivery.status).toBe('in_progress');

    // 2. Setup a rider assigned to vehicleId
    const riderUser = db.createUser({
      name: 'Status Test Rider',
      email: `rider_${suffix}@pathwise.com`,
      passwordHash: 'dummy',
      role: 'rider',
    });
    createdUsers.push(riderUser.id);
    db.assignRiderToVehicle(riderUser.id, vehicleId);

    const riderToken = jwt.sign({ id: riderUser.id, role: 'rider' }, config.JWT_SECRET, { expiresIn: '5m' });
    const riderAuth = { Authorization: `Bearer ${riderToken}` };

    // Assigned rider can complete delivery
    const riderUpdate = await request(app)
      .patch(`/api/deliveries/${deliveryId}/status`)
      .set(riderAuth)
      .send({ status: 'completed' });
    expect(riderUpdate.status).toBe(200);
    expect(riderUpdate.body.delivery.status).toBe('completed');

    // 3. Unassigned rider gets 403 Forbidden
    const otherRider = db.createUser({
      name: 'Other Rider',
      email: `other_${suffix}@pathwise.com`,
      passwordHash: 'dummy',
      role: 'rider',
    });
    createdUsers.push(otherRider.id);
    const otherToken = jwt.sign({ id: otherRider.id, role: 'rider' }, config.JWT_SECRET, { expiresIn: '5m' });
    const otherForbidden = await request(app)
      .patch(`/api/deliveries/${deliveryId}/status`)
      .set({ Authorization: `Bearer ${otherToken}` })
      .send({ status: 'pending' });
    expect(otherForbidden.status).toBe(403);

    // 4. Invalid status returns 400
    const invalidStatus = await request(app)
      .patch(`/api/deliveries/${deliveryId}/status`)
      .set(auth)
      .send({ status: 'unknown_status' });
    expect(invalidStatus.status).toBe(400);

    // 5. Admin can list riders
    const ridersRes = await request(app).get('/api/riders').set(auth);
    expect(ridersRes.status).toBe(200);
    expect(Array.isArray(ridersRes.body)).toBe(true);
    expect(ridersRes.body.some((r) => r.id === riderUser.id)).toBe(true);
  });
});
