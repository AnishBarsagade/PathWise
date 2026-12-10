// Deterministic, fictional PathWise demonstration records. Coordinates are
// zone-centred demo points, not verified customer addresses or road locations.
const zones = [
  ['Dighori', 21.1525, 79.1390], ['Nandanvan', 21.1340, 79.1215],
  ['Sitabuldi', 21.1465, 79.0880], ['Dharampeth', 21.1390, 79.0600],
  ['Sadar', 21.1605, 79.0800], ['Civil Lines', 21.1530, 79.0735],
  ['Manish Nagar', 21.1040, 79.0505], ['Wardha Road', 21.1070, 79.0610],
  ['Pratap Nagar', 21.1165, 79.0605], ['Hingna MIDC', 21.1160, 79.0040],
  ['MIHAN', 21.0920, 79.0450], ['Besa', 21.1020, 79.1010],
  ['Narendra Nagar', 21.1175, 79.0880], ['Trimurti Nagar', 21.1260, 79.0450],
  ['Mankapur', 21.1780, 79.1050], ['Itwari', 21.1540, 79.1130],
  ['Sakkardara', 21.1275, 79.1120], ['Medical Square', 21.1350, 79.1020],
  ['Lakadganj', 21.1450, 79.1230], ['Ajni', 21.1260, 79.0820],
];

const fleet = [
  ['Hero','Splendor Plus','XTEC','motorcycle','Petrol',20], ['Honda','Shine','125','motorcycle','Petrol',20],
  ['Bajaj','Pulsar','125','motorcycle','Petrol',18], ['TVS','Raider','125','motorcycle','Petrol',18],
  ['Hero','Splendor Plus','XTEC','motorcycle','Petrol',20], ['Honda','Shine','125','motorcycle','Petrol',20],
  ['Honda','Activa','6G','scooter','Petrol',15], ['TVS','Jupiter','125','scooter','Petrol',15],
  ['Suzuki','Access','125','scooter','Petrol',15], ['TVS','iQube','ST','electric two-wheeler','Electric',12],
  ['Tata','Ace Gold','Petrol','cargo three-wheeler','Petrol',500], ['Mahindra','Jeeto','Plus','cargo three-wheeler','Diesel',600],
  ['Tata','Intra','V10','mini-truck','Diesel',1000], ['Mahindra','Supro','Profit Truck','mini-truck','Diesel',900],
  ['Ashok Leyland','Dost','Strong','mini-truck','Diesel',1000], ['Tata','Yodha','1700','pickup','Diesel',1200],
  ['Mahindra','Bolero','Maxx Pik-Up','pickup','Diesel',1000], ['Tata','Yodha','1500','pickup','Diesel',1100],
  ['Mahindra','Bolero','Camper','pickup','Diesel',900], ['Ashok Leyland','Bada Dost','i2','light commercial vehicle','Diesel',1250],
];

const categories = [
  ['Documents and envelopes', 0.4], ['Clothing and apparel', 2.5], ['Grocery parcels', 7],
  ['Small electronics', 3], ['Books and educational supplies', 5], ['Pharmacy parcels', 1],
  ['Food and household items', 9], ['Small commercial packages', 18],
  ['Industrial components', 85], ['Larger business consignments', 230],
];
const names = ['Aarav Kulkarni','Diya Deshmukh','Rohan Patil','Isha Joshi','Vivaan Bhosale','Anaya Wagh','Arjun Gawande','Kavya Shinde','Reyansh Pawar','Meera Tiwari'];

function demoVehicles() {
  return fleet.map((v, i) => ({
    vehicle_id: `V${String(i + 1).padStart(3, '0')}`, manufacturer: v[0], model: v[1], variant: v[2],
    vehicle_class: v[3], fuel_type: v[4], registration_identifier: `SYN-MH31-PW-${String(i + 1).padStart(3, '0')}`,
    configured_capacity_kg: v[5], manufacturer_rated_payload_kg: null,
    availability: i !== 19 ? 1 : 0, operational_status: i !== 19 ? 'available' : 'maintenance', is_demo: 1,
  }));
}

function demoDeliveries() {
  return Array.from({ length: 100 }, (_, i) => {
    const [zone, lat, lon] = zones[i % zones.length];
    const [category, baseWeight] = categories[i % categories.length];
    const priority = i % 10 < 2 ? 'High' : i % 10 < 6 ? 'Medium' : 'Low';
    return {
      delivery_id: `D${String(i + 1).padStart(4, '0')}`, recipient_name: names[i % names.length], parcel_category: category,
      weight: Number((baseWeight + ((i * 7) % 5) * (baseWeight < 20 ? 0.2 : 4)).toFixed(1)), priority,
      location: `Synthetic demo location ${i + 1}, ${zone}, Nagpur`, zone,
      latitude: Number((lat + ((i % 5) - 2) * 0.0011).toFixed(6)), longitude: Number((lon + ((i % 7) - 3) * 0.0010).toFixed(6)),
      status: 'pending', is_demo: 1,
    };
  });
}

function demoRoadSegments() {
  const demoNotes = 'Synthetic demonstration road segment data for Nagpur corridor modeling (not live traffic feed).';
  const rows = [
    // Baseline (all-year representative Nagpur corridors)
    ['SEG-BASE-01', 'Central Hub - Sitabuldi Link', 'DEPOT', 'Sitabuldi', 'bidirectional', 'baseline', 2.4, 1.5, 'active', null, null],
    ['SEG-BASE-02', 'Sitabuldi - Dharampeth Corridor', 'Sitabuldi', 'Dharampeth', 'bidirectional', 'baseline', 2.5, 1.8, 'active', null, null],
    ['SEG-BASE-03', 'Sitabuldi - Sadar Arterial', 'Sitabuldi', 'Sadar', 'bidirectional', 'baseline', 2.6, 1.6, 'active', null, null],
    ['SEG-BASE-04', 'Sadar - Civil Lines Link', 'Sadar', 'Civil Lines', 'bidirectional', 'baseline', 2.0, 1.4, 'active', null, null],
    ['SEG-BASE-05', 'Civil Lines - Mankapur Road', 'Civil Lines', 'Mankapur', 'bidirectional', 'baseline', 2.2, 1.9, 'active', null, null],
    ['SEG-BASE-06', 'Sitabuldi - Itwari Market One-Way', 'Sitabuldi', 'Itwari', 'one_way', 'baseline', 3.2, 2.4, 'active', null, null],
    ['SEG-BASE-07', 'Itwari - Lakadganj Freight Link', 'Itwari', 'Lakadganj', 'bidirectional', 'baseline', 2.9, 2.3, 'active', null, null],
    ['SEG-BASE-08', 'Lakadganj - Dighori Bypass', 'Lakadganj', 'Dighori', 'bidirectional', 'baseline', 2.5, 2.2, 'active', null, null],
    ['SEG-BASE-09', 'Nandanvan - Sakkardara Link', 'Nandanvan', 'Sakkardara', 'bidirectional', 'baseline', 2.4, 2.0, 'active', null, null],
    ['SEG-BASE-10', 'Medical Square - Ajni Connector', 'Medical Square', 'Ajni', 'bidirectional', 'baseline', 2.3, 1.8, 'active', null, null],
    ['SEG-BASE-11', 'Ajni - Wardha Road Arterial', 'Ajni', 'Wardha Road', 'bidirectional', 'baseline', 2.6, 1.7, 'active', null, null],
    ['SEG-BASE-12', 'Wardha Road - Manish Nagar Link', 'Wardha Road', 'Manish Nagar', 'bidirectional', 'baseline', 2.5, 1.8, 'active', null, null],
    ['SEG-BASE-13', 'Manish Nagar - MIHAN Expressway', 'Manish Nagar', 'MIHAN', 'bidirectional', 'baseline', 1.9, 1.5, 'active', null, null],
    ['SEG-BASE-14', 'Pratap Nagar - Trimurti Nagar Link', 'Pratap Nagar', 'Trimurti Nagar', 'bidirectional', 'baseline', 2.2, 1.8, 'active', null, null],
    ['SEG-BASE-15', 'Trimurti Nagar - Hingna MIDC Road', 'Trimurti Nagar', 'Hingna MIDC', 'bidirectional', 'baseline', 2.7, 2.4, 'active', null, null],
    ['SEG-BASE-16', 'Narendra Nagar - Besa Link', 'Narendra Nagar', 'Besa', 'bidirectional', 'baseline', 2.3, 2.1, 'active', null, null],

    // Weekday peak
    ['SEG-PEAK-01', 'Sitabuldi - Dharampeth Peak Congestion', 'Sitabuldi', 'Dharampeth', 'bidirectional', 'weekday_peak', 4.4, 1.8, 'active', null, null],
    ['SEG-PEAK-02', 'Sitabuldi - Itwari Peak Market Crawl', 'Sitabuldi', 'Itwari', 'one_way', 'weekday_peak', 4.7, 2.4, 'active', null, null],
    ['SEG-PEAK-03', 'Ajni - Wardha Road Office Peak', 'Ajni', 'Wardha Road', 'bidirectional', 'weekday_peak', 4.3, 1.7, 'active', null, null],
    ['SEG-PEAK-04', 'Trimurti Nagar - Hingna MIDC Shift Peak', 'Trimurti Nagar', 'Hingna MIDC', 'bidirectional', 'weekday_peak', 4.2, 2.4, 'active', null, null],

    // Weekend
    ['SEG-WKND-01', 'Sitabuldi - Sadar Weekend Leisure Flow', 'Sitabuldi', 'Sadar', 'bidirectional', 'weekend', 2.1, 1.6, 'active', null, null],
    ['SEG-WKND-02', 'Civil Lines - Mankapur Weekend Corridor', 'Civil Lines', 'Mankapur', 'bidirectional', 'weekend', 1.6, 1.9, 'active', null, null],
    ['SEG-WKND-03', 'Wardha Road - Manish Nagar Weekend Flow', 'Wardha Road', 'Manish Nagar', 'bidirectional', 'weekend', 1.8, 1.8, 'active', null, null],

    // Monsoon (June–September seasonal window)
    ['SEG-MON-01', 'Trimurti Nagar - Hingna MIDC Monsoon Waterlogging', 'Trimurti Nagar', 'Hingna MIDC', 'bidirectional', 'monsoon', 3.8, 4.4, 'active', '2026-06-01T00:00:00.000Z', '2026-09-30T23:59:59.000Z'],
    ['SEG-MON-02', 'Lakadganj - Dighori Monsoon Surface Wear', 'Lakadganj', 'Dighori', 'bidirectional', 'monsoon', 3.5, 4.1, 'active', '2026-06-01T00:00:00.000Z', '2026-09-30T23:59:59.000Z'],
    ['SEG-MON-03', 'Narendra Nagar - Besa Monsoon Drainage Zone', 'Narendra Nagar', 'Besa', 'bidirectional', 'monsoon', 3.4, 3.9, 'active', '2026-06-01T00:00:00.000Z', '2026-09-30T23:59:59.000Z'],

    // Roadworks (scheduled construction / diversion windows)
    ['SEG-WORK-01', 'Medical Square - Ajni Flyover Roadworks', 'Medical Square', 'Ajni', 'one_way', 'roadworks', 4.6, 4.2, 'active', '2026-10-01T00:00:00.000Z', '2026-12-31T23:59:59.000Z'],
    ['SEG-WORK-02', 'Nandanvan - Sakkardara Utility Trenching', 'Nandanvan', 'Sakkardara', 'bidirectional', 'roadworks', 4.3, 4.5, 'active', '2026-10-01T00:00:00.000Z', '2026-12-31T23:59:59.000Z'],
    ['SEG-WORK-03', 'Pratap Nagar - Trimurti Nagar Lane Closure', 'Pratap Nagar', 'Trimurti Nagar', 'bidirectional', 'roadworks', 5.0, 4.8, 'closed', '2026-10-15T00:00:00.000Z', '2026-12-31T23:59:59.000Z'],
  ];

  return rows.map((r) => ({
    segment_id: r[0],
    name: r[1],
    from_zone: r[2],
    to_zone: r[3],
    direction: r[4],
    scenario: r[5],
    traffic_score: r[6],
    road_condition_score: r[7],
    status: r[8],
    effective_from: r[9],
    effective_to: r[10],
    source: 'demo',
    notes: demoNotes,
    is_demo: 1,
  }));
}

module.exports = { demoVehicles, demoDeliveries, demoRoadSegments, zones };
