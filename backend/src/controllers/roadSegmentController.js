const db = require('../services/dbService');
const roadSegmentService = require('../services/roadSegmentService');

function wrap(fn) {
  return (req, res) => {
    try {
      fn(req, res);
    } catch (e) {
      if (e.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || e.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        return res.status(409).json({
          error: 'Conflict',
          message: 'A record with this identifier already exists.',
        });
      }
      return res.status(400).json({
        error: 'Validation Error',
        message: e.message,
      });
    }
  };
}

exports.listRoadSegments = wrap((req, res) => {
  const filters = roadSegmentService.normalizeQueryFilters(req.query);
  res.json(db.listRoadSegments(filters));
});

exports.getRoadSegmentPayload = wrap((req, res) => {
  const scenario = roadSegmentService.normalizeScenario(req.query.scenario, { defaultValue: 'baseline' });
  const effectiveAt = req.query.effective_at
    ? roadSegmentService.parseEffectiveDate(req.query.effective_at, 'effective_at')
    : null;
  const includeInactive = req.query.include_inactive === 'true' || req.query.include_inactive === '1';
  const fallbackToBaseline = req.query.fallback_to_baseline === 'true' || req.query.fallback_to_baseline === '1';
  const status = req.query.status && req.query.status !== 'all'
    ? roadSegmentService.normalizeStatus(req.query.status)
    : (req.query.status === 'all' ? null : 'active');

  const { records } = db.listRoadSegments({ limit: 500 });
  const payload = roadSegmentService.buildRoadSegmentPayload(records, {
    scenario,
    effectiveAt,
    includeInactive,
    fallbackToBaseline,
    status,
  });

  res.json(payload);
});

exports.getRoadSegment = wrap((req, res) => {
  const item = db.getRoadSegment(req.params.id);
  if (!item) {
    return res.status(404).json({
      error: 'Not Found',
      message: 'Road segment not found.',
    });
  }
  res.json(item);
});

exports.createRoadSegment = wrap((req, res) => {
  const validated = roadSegmentService.validateRoadSegmentPayload(req.body);
  const created = db.saveRoadSegment(validated);
  res.status(201).json(created);
});

exports.updateRoadSegment = wrap((req, res) => {
  const existing = db.getRoadSegment(req.params.id);
  if (!existing) {
    return res.status(404).json({
      error: 'Not Found',
      message: 'Road segment not found.',
    });
  }
  const validated = roadSegmentService.validateRoadSegmentPayload(req.body, req.params.id, existing);
  const updated = db.saveRoadSegment(validated, true);
  res.json(updated);
});

exports.deleteRoadSegment = wrap((req, res) => {
  const deleted = db.deleteRoadSegment(req.params.id);
  if (!deleted) {
    return res.status(404).json({
      error: 'Not Found',
      message: 'Road segment not found.',
    });
  }
  res.status(204).end();
});

exports.seedDemoRoadSegments = wrap((req, res) => {
  const demoRecords = roadSegmentService.getDemoRoadSegments();
  const result = db.seedDemoRoadSegments(demoRecords);
  res.status(200).json({
    ...result,
    source: 'demo',
    is_demo: true,
    scenarios: roadSegmentService.SUPPORTED_SCENARIOS,
    message: 'Synthetic Nagpur road segment demonstration records loaded without overwriting existing data (labelled demo, never live).',
  });
});
