const {
  buildOrderedNodes,
  buildRoadMatrix,
  clearRoadMatrixCache,
  DEFAULT_DEPOT,
  fetchRoadMatrix,
  parseTableResponse,
} = require('../src/services/roadMatrixService');

describe('OSRM road matrix service', () => {
  const points = [
    [21.145, 79.088],
    [21.1458, 79.0882],
    [21.15, 79.09],
  ];

  const osrmBody = {
    code: 'Ok',
    distances: [[0, 1500, 2500], [1400, 0, 1100], [2600, 1200, 0]],
    durations: [[0, 300, 480], [270, 0, 210], [510, 228, 0]],
  };

  const jsonResponse = (body) => ({ ok: true, json: async () => body });

  beforeEach(() => {
    clearRoadMatrixCache();
  });

  describe('parseTableResponse', () => {
    it('converts OSRM metres/seconds into kilometres/minutes', () => {
      const parsed = parseTableResponse(osrmBody, 3);
      expect(parsed.distances_km).toEqual([
        [0, 1.5, 2.5],
        [1.4, 0, 1.1],
        [2.6, 1.2, 0],
      ]);
      expect(parsed.durations_min).toEqual([
        [0, 5, 8],
        [4.5, 0, 3.5],
        [8.5, 3.8, 0],
      ]);
    });

    it('rejects non-Ok, wrongly sized, null and negative payloads', () => {
      expect(parseTableResponse({ code: 'NoRoute' }, 3)).toBeNull();
      expect(parseTableResponse(null, 3)).toBeNull();
      expect(parseTableResponse(osrmBody, 2)).toBeNull();

      const withNull = JSON.parse(JSON.stringify(osrmBody));
      withNull.durations[0][1] = null; // unreachable pair
      expect(parseTableResponse(withNull, 3)).toBeNull();

      const withNegative = JSON.parse(JSON.stringify(osrmBody));
      withNegative.distances[1][0] = -5;
      expect(parseTableResponse(withNegative, 3)).toBeNull();

      const ragged = JSON.parse(JSON.stringify(osrmBody));
      ragged.distances[0] = [0, 1];
      expect(parseTableResponse(ragged, 3)).toBeNull();
    });
  });

  describe('fetchRoadMatrix', () => {
    it('requests /table with longitude,latitude pairs and returns km/min matrices', async () => {
      const fetchMock = jest.fn().mockResolvedValue(jsonResponse(osrmBody));
      const result = await fetchRoadMatrix(points, fetchMock);

      expect(result.source).toBe('osrm');
      expect(result.cached).toBe(false);
      expect(result.distances_km[0][1]).toBe(1.5);
      expect(result.durations_min[0][1]).toBe(5);
      expect(result.fetched_at).toBeDefined();

      const url = fetchMock.mock.calls[0][0];
      expect(url).toContain('/table/v1/driving/79.088,21.145;79.0882,21.1458;79.09,21.15');
      expect(url).toContain('annotations=duration,distance');
    });

    it('serves repeat requests from cache without calling OSRM again', async () => {
      const fetchMock = jest.fn().mockResolvedValue(jsonResponse(osrmBody));

      const first = await fetchRoadMatrix(points, fetchMock);
      const second = await fetchRoadMatrix(points, fetchMock);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(first.cached).toBe(false);
      expect(second.cached).toBe(true);
      expect(second.source).toBe('osrm');
      expect(second.distances_km).toEqual(first.distances_km);
    });

    it('falls back with a reason when OSRM returns an error status', async () => {
      const fetchMock = jest.fn().mockResolvedValue({ ok: false, status: 429 });
      const result = await fetchRoadMatrix(points, fetchMock);
      expect(result.source).toBeNull();
      expect(result.reason).toContain('429');
    });

    it('falls back with a reason when the network fails', async () => {
      const fetchMock = jest.fn().mockRejectedValue(new Error('service unavailable'));
      const result = await fetchRoadMatrix(points, fetchMock);
      expect(result.source).toBeNull();
      expect(result.reason).toContain('service unavailable');
    });

    it('does not call OSRM for invalid coordinates', async () => {
      const fetchMock = jest.fn();
      const result = await fetchRoadMatrix([[91, 79], [21, 79]], fetchMock);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.source).toBeNull();
      expect(result.reason).toContain('Invalid or insufficient');
    });
  });

  describe('buildRoadMatrix', () => {
    const inputData = {
      deliveries: [
        { delivery_id: 'D001', latitude: 21.1458, longitude: 79.0882 },
        { delivery_id: 'D002', latitude: 21.15, longitude: 79.09 },
      ],
    };

    it('orders nodes DEPOT-first and echoes them with the matrix', async () => {
      const fetchMock = jest.fn().mockResolvedValue(jsonResponse({
        code: 'Ok',
        distances: [[0, 1000, 2000], [900, 0, 1500], [1900, 1400, 0]],
        durations: [[0, 240, 420], [210, 0, 300], [400, 270, 0]],
      }));

      const nodes = buildOrderedNodes(inputData);
      expect(nodes.node_ids).toEqual(['DEPOT', 'D001', 'D002']);
      expect(nodes.coordinates[0]).toEqual([DEFAULT_DEPOT.latitude, DEFAULT_DEPOT.longitude]);

      const matrix = await buildRoadMatrix(inputData, fetchMock);
      expect(matrix.source).toBe('osrm');
      expect(matrix.node_ids).toEqual(['DEPOT', 'D001', 'D002']);
      expect(matrix.distances_km[0][1]).toBe(1);
      expect(matrix.durations_min[1][2]).toBe(5);
    });

    it('uses an explicit depot when provided', () => {
      const nodes = buildOrderedNodes({ ...inputData, depot: { latitude: 21.2, longitude: 79.1 } });
      expect(nodes.coordinates[0]).toEqual([21.2, 79.1]);
    });

    it('returns an explicit failure instead of guessing when a stop coordinate is missing', async () => {
      const fetchMock = jest.fn();
      const broken = {
        deliveries: [{ delivery_id: 'D001', latitude: 21.1458 }, { delivery_id: 'D002', longitude: 79.09 }],
      };

      const nodes = buildOrderedNodes(broken);
      expect(nodes).toBeNull();

      const matrix = await buildRoadMatrix(broken, fetchMock);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(matrix.source).toBeNull();
      expect(matrix.reason).toContain('coordinates');
    });

    it('propagates the OSRM fallback reason on failure', async () => {
      const fetchMock = jest.fn().mockRejectedValue(new Error('timeout reached'));
      const matrix = await buildRoadMatrix(inputData, fetchMock);
      expect(matrix.source).toBeNull();
      expect(matrix.node_ids).toEqual(['DEPOT', 'D001', 'D002']);
      expect(matrix.reason).toContain('timeout reached');
    });
  });
});
