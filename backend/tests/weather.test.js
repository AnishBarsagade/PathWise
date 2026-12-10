const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const config = require('../src/config/env');
const realtimeService = require('../src/services/realtimeService');
const pythonOptimizerService = require('../src/services/pythonOptimizerService');
const roadMatrixService = require('../src/services/roadMatrixService');

describe('Weather payload integration', () => {
  const LIVE_REALTIME = {
    status: 'success',
    source: 'live',
    cached: false,
    timestamp: '2026-12-08T09:15:00.000Z',
    weather: {
      score: 1.5,
      condition: 'Partly cloudy',
      temperature: 27.0,
      weather_code: 2,
      source: 'Open-Meteo',
    },
    traffic: { score: 3.0, status: 'Moderate', source: 'fallback' },
  };

  const FALLBACK_REALTIME = {
    status: 'success',
    source: 'fallback',
    cached: false,
    timestamp: '2026-12-08T09:15:00.000Z',
    weather: { ...realtimeService.FALLBACK_WEATHER },
    traffic: { ...realtimeService.DEMO_TRAFFIC },
  };

  describe('toEnvironmentPayload', () => {
    it('passes the live Open-Meteo score and source through unchanged', () => {
      const payload = realtimeService.toEnvironmentPayload(LIVE_REALTIME);

      expect(payload.weather).toEqual({
        scope: 'global',
        score: 1.5,
        source: 'Open-Meteo',
        condition: 'Partly cloudy',
      });
      expect(payload.timestamp).toBe('2026-12-08T09:15:00.000Z');
    });

    it('passes fallback weather through with its real source so Python can exclude it', () => {
      const payload = realtimeService.toEnvironmentPayload(FALLBACK_REALTIME);

      expect(payload.weather.source).toBe('fallback');
      expect(payload.weather.score).toBe(realtimeService.FALLBACK_WEATHER.score);
      expect(payload.weather.scope).toBe('global');
    });

    it('never invents a score or source when weather data is missing', () => {
      const payload = realtimeService.toEnvironmentPayload({
        source: 'fallback',
        timestamp: '2026-12-08T09:15:00.000Z',
      });

      expect(payload.weather).toEqual({ scope: 'global' });
      expect(payload.weather).not.toHaveProperty('score');
      expect(payload.weather).not.toHaveProperty('source');
      expect(payload.timestamp).toBe('2026-12-08T09:15:00.000Z');
    });

    it('omits empty optional fields instead of filling them with defaults', () => {
      const payload = realtimeService.toEnvironmentPayload({});
      expect(payload).toEqual({ weather: { scope: 'global' } });
    });
  });

  describe('optimization response reporting', () => {
    const adminToken = jwt.sign({ id: 1, role: 'admin' }, config.JWT_SECRET, { expiresIn: '1h' });
    const auth = { Authorization: `Bearer ${adminToken}` };

    it('reports weather as metadata and never as an effective cost factor', async () => {
      const res = await request(app).post('/api/optimize').set(auth).send({});
      expect(res.status).toBe(200);

      const body = res.body;
      expect(Array.isArray(body.factors_used)).toBe(true);
      expect(Array.isArray(body.factors_excluded)).toBe(true);

      // Global weather is metadata: it must never appear as a used cost factor.
      expect(body.factors_excluded).toContain('weather');
      expect(body.factors_used).not.toContain('weather');
      expect(body.ahp_weights_effective).not.toHaveProperty('weather');

      expect(body.weather).toBeDefined();
      expect(body.weather.role).toBe('metadata');
      expect(body.weather.scope).toBe('global');
      expect(body.weather.applied).toBe(false);
      expect(body.weather.included_in_cost).toBe(false);

      const effectiveSum = Object.values(body.ahp_weights_effective)
        .reduce((sum, value) => sum + Number(value), 0);
      expect(effectiveSum).toBeCloseTo(1, 4);
    }, 30000);

    it('forwards the actual live weather score and source to the Python optimizer', async () => {
      const realtimeSpy = jest
        .spyOn(realtimeService, 'getRealtimeData')
        .mockResolvedValue(LIVE_REALTIME);
      const roadMatrixSpy = jest
        .spyOn(roadMatrixService, 'buildRoadMatrix')
        .mockResolvedValue({ source: null, node_ids: [], reason: 'stubbed in test' });
      let captured = null;
      const optimizerSpy = jest
        .spyOn(pythonOptimizerService, 'runOptimization')
        .mockImplementation(async (inputData) => {
          captured = inputData;
          return { routes: [], total_cost: 0, total_load: 0 };
        });

      try {
        const res = await request(app).post('/api/optimize').set(auth).send({});
        expect(res.status).toBe(200);
        expect(realtimeSpy).toHaveBeenCalledTimes(1);
        expect(optimizerSpy).toHaveBeenCalledTimes(1);
      } finally {
        optimizerSpy.mockRestore();
        roadMatrixSpy.mockRestore();
        realtimeSpy.mockRestore();
      }

      // The controller must forward the provider's real score and source, not
      // a placeholder or a re-interpreted value.
      expect(captured).not.toBeNull();
      expect(captured.environment).toEqual({
        timestamp: LIVE_REALTIME.timestamp,
        weather: {
          scope: 'global',
          score: LIVE_REALTIME.weather.score,
          source: LIVE_REALTIME.weather.source,
          condition: LIVE_REALTIME.weather.condition,
        },
      });
      expect(captured.road_matrix).toBeDefined();
    }, 30000);

    it('forwards fallback weather unchanged so Python can exclude it', async () => {
      const realtimeSpy = jest
        .spyOn(realtimeService, 'getRealtimeData')
        .mockResolvedValue(FALLBACK_REALTIME);
      const roadMatrixSpy = jest
        .spyOn(roadMatrixService, 'buildRoadMatrix')
        .mockResolvedValue({ source: null, node_ids: [], reason: 'stubbed in test' });
      let captured = null;
      const optimizerSpy = jest
        .spyOn(pythonOptimizerService, 'runOptimization')
        .mockImplementation(async (inputData) => {
          captured = inputData;
          return { routes: [], total_cost: 0, total_load: 0 };
        });

      try {
        const res = await request(app).post('/api/optimize').set(auth).send({});
        expect(res.status).toBe(200);
      } finally {
        optimizerSpy.mockRestore();
        roadMatrixSpy.mockRestore();
        realtimeSpy.mockRestore();
      }

      expect(captured.environment.weather).toEqual({
        scope: 'global',
        score: realtimeService.FALLBACK_WEATHER.score,
        source: 'fallback',
        condition: realtimeService.FALLBACK_WEATHER.condition,
      });
    }, 30000);
  });

  describe('Open-Meteo observation completeness', () => {
    const ORIGINAL_FETCH = global.fetch;

    afterEach(() => {
      global.fetch = ORIGINAL_FETCH;
      realtimeService.clearCache();
    });

    function mockFetch(payload) {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => payload,
      });
    }

    it('uses a complete observation as live weather', async () => {
      mockFetch({
        current: {
          weather_code: 2,
          precipitation: 0,
          wind_speed_10m: 8,
          temperature_2m: 27,
          relative_humidity_2m: 55,
        },
      });

      const data = await realtimeService.getRealtimeData(true);
      expect(data.source).toBe('live');
      expect(data.weather.source).toBe('Open-Meteo');
      expect(data.weather.score).toBe(1.5);
      expect(data.weather.condition).toBe('Partly cloudy');
      expect(data.weather.weather_code).toBe(2);
    });

    it.each([
      ['missing weather_code', { precipitation: 0, wind_speed_10m: 8 }],
      ['non-integer weather_code', { weather_code: '2', precipitation: 0, wind_speed_10m: 8 }],
      ['missing precipitation', { weather_code: 2, wind_speed_10m: 8 }],
      ['non-numeric wind speed', { weather_code: 2, precipitation: 0, wind_speed_10m: '8' }],
      ['unsupported weather_code', { weather_code: 7, precipitation: 0, wind_speed_10m: 8 }],
    ])('excludes an observation with %s', async (_label, current) => {
      mockFetch({ current });

      const data = await realtimeService.getRealtimeData(true);
      expect(data.source).toBe('fallback');
      expect(data.weather.source).toBe('fallback');
      expect(data.weather.error_message).toMatch(/Open-Meteo observation/);
      // The fallback score is explicitly labelled 'fallback', never presented
      // as a live Open-Meteo observation.
      expect(data.weather.score).toBe(realtimeService.FALLBACK_WEATHER.score);
    });

    it('returns null instead of a default score for uninterpretable codes', () => {
      expect(realtimeService.interpretWeatherCode(undefined)).toBeNull();
      expect(realtimeService.interpretWeatherCode(null)).toBeNull();
      expect(realtimeService.interpretWeatherCode('2')).toBeNull();
      expect(realtimeService.interpretWeatherCode(7)).toBeNull();
      expect(realtimeService.interpretWeatherCode(Number.NaN)).toBeNull();
    });
  });
});
