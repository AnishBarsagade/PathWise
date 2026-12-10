"""Focused tests for OSRM road-matrix integration in the VRP factor matrices."""

import math
import sys
import unittest
from pathlib import Path

import pandas as pd

PROJECT_ROOT = Path(__file__).resolve().parents[2]
ALGORITHMS_DIR = Path(__file__).resolve().parents[1]
for p in [str(PROJECT_ROOT), str(ALGORITHMS_DIR)]:
    if p not in sys.path:
        sys.path.insert(0, p)

try:
    from algorithms.vrp.vrp_solver import (
        DEPOT,
        create_data_model,
        create_factor_matrices,
        create_locations,
        create_multifactor_cost_matrix,
        create_routing_model,
        format_solution,
        haversine_distance,
        optimize_routes,
        resolve_road_matrix,
    )
except ImportError:
    try:
        from vrp.vrp_solver import (
            DEPOT,
            create_data_model,
            create_factor_matrices,
            create_locations,
            create_multifactor_cost_matrix,
            create_routing_model,
            format_solution,
            haversine_distance,
            optimize_routes,
            resolve_road_matrix,
        )
    except ImportError:
        from PathWise.algorithms.vrp.vrp_solver import (
            DEPOT,
            create_data_model,
            create_factor_matrices,
            create_locations,
            create_multifactor_cost_matrix,
            create_routing_model,
            format_solution,
            haversine_distance,
            optimize_routes,
            resolve_road_matrix,
        )


DELIVERIES = [
    {"delivery_id": "D1", "latitude": 21.1458, "longitude": 79.0882, "weight": 50, "priority": "High"},
    {"delivery_id": "D2", "latitude": 21.1500, "longitude": 79.0900, "weight": 70, "priority": "Medium"},
]
VEHICLES = [{"vehicle_id": "V1", "capacity": 200, "fuel_cost": 8.0}]

# Node order: DEPOT, D1, D2
VALID_DISTANCES_KM = [[0.0, 1.5, 2.5], [1.4, 0.0, 1.1], [2.6, 1.2, 0.0]]
VALID_DURATIONS_MIN = [[0.0, 5.0, 8.0], [4.5, 0.0, 3.5], [8.5, 3.8, 0.0]]


def make_locations():
    return create_locations(pd.DataFrame(DELIVERIES))


def make_vehicles():
    return pd.DataFrame(VEHICLES)


def make_payload(node_ids=None, distances=None, durations=None, source="osrm", reason=None):
    payload = {"source": source}
    if reason is not None:
        payload["reason"] = reason
    if node_ids is not None:
        payload["node_ids"] = node_ids
    if distances is not None:
        payload["distances_km"] = distances
    if durations is not None:
        payload["durations_min"] = durations
    return payload


class TestResolveRoadMatrix(unittest.TestCase):
    def setUp(self):
        self.locations = make_locations()
        self.node_ids = [loc["id"] for loc in self.locations]

    def test_valid_payload_returns_osrm_matrices(self):
        payload = make_payload(self.node_ids, VALID_DISTANCES_KM, VALID_DURATIONS_MIN)
        distances, durations, source, reason = resolve_road_matrix(payload, self.node_ids)
        self.assertEqual(source, "osrm")
        self.assertIsNone(reason)
        self.assertEqual(distances, VALID_DISTANCES_KM)
        self.assertEqual(durations, VALID_DURATIONS_MIN)

    def test_missing_payload_falls_back(self):
        distances, durations, source, reason = resolve_road_matrix(None, self.node_ids)
        self.assertIsNone(distances)
        self.assertIsNone(durations)
        self.assertEqual(source, "haversine_fallback")
        self.assertIn("No road matrix provided", reason)

    def test_non_osrm_source_falls_back_with_reason(self):
        # Node.js sends { source: null, reason } when OSRM could not be reached.
        payload = make_payload(source=None, reason="Road matrix request timed out.")
        _, _, source, reason = resolve_road_matrix(payload, self.node_ids)
        self.assertEqual(source, "haversine_fallback")
        self.assertEqual(reason, "Road matrix request timed out.")

        _, _, source, reason = resolve_road_matrix({}, self.node_ids)
        self.assertEqual(source, "haversine_fallback")
        self.assertIn("not 'osrm'", reason)

    def test_mismatched_node_order_falls_back(self):
        payload = make_payload(
            ["D2", "D1", "DEPOT"], VALID_DISTANCES_KM, VALID_DURATIONS_MIN
        )
        _, _, source, reason = resolve_road_matrix(payload, self.node_ids)
        self.assertEqual(source, "haversine_fallback")
        self.assertIn("node order", reason)

    def test_missing_node_ids_falls_back(self):
        payload = make_payload(None, VALID_DISTANCES_KM, VALID_DURATIONS_MIN)
        _, _, source, reason = resolve_road_matrix(payload, self.node_ids)
        self.assertEqual(source, "haversine_fallback")
        self.assertIn("node order", reason)

    def test_malformed_or_invalid_entries_fall_back(self):
        cases = {
            "wrong shape": make_payload(
                self.node_ids, [[0.0, 1.0], [1.0, 0.0]], VALID_DURATIONS_MIN
            ),
            "negative distance": make_payload(
                self.node_ids, [[0.0, -1.0, 2.5], [1.4, 0.0, 1.1], [2.6, 1.2, 0.0]],
                VALID_DURATIONS_MIN,
            ),
            "nan duration": make_payload(
                self.node_ids, VALID_DISTANCES_KM,
                [[0.0, math.nan, 8.0], [4.5, 0.0, 3.5], [8.5, 3.8, 0.0]],
            ),
            "null entry": make_payload(
                self.node_ids, VALID_DISTANCES_KM,
                [[0.0, None, 8.0], [4.5, 0.0, 3.5], [8.5, 3.8, 0.0]],
            ),
            "missing durations": make_payload(self.node_ids, VALID_DISTANCES_KM, None),
        }
        for label, payload in cases.items():
            with self.subTest(case=label):
                _, _, source, reason = resolve_road_matrix(payload, self.node_ids)
                self.assertEqual(source, "haversine_fallback")
                self.assertTrue(reason)


class TestCreateFactorMatrices(unittest.TestCase):
    def setUp(self):
        self.locations = make_locations()
        self.vehicles = make_vehicles()
        self.node_ids = [loc["id"] for loc in self.locations]

    def test_osrm_values_used_for_distance_and_travel_time(self):
        payload = make_payload(self.node_ids, VALID_DISTANCES_KM, VALID_DURATIONS_MIN)
        matrices, source, reason = create_factor_matrices(
            self.locations, self.vehicles, road_matrix=payload
        )

        self.assertEqual(source, "osrm")
        self.assertIsNone(reason)
        # Exact OSRM road values, not haversine/fixed-speed estimates
        self.assertEqual(matrices["distance"][0][1], 1.5)
        self.assertEqual(matrices["travel_time"][0][1], 5.0)
        self.assertEqual(matrices["distance"][1][2], 1.1)
        self.assertEqual(matrices["travel_time"][2][0], 8.5)
        # Diagonal untouched
        self.assertEqual(matrices["distance"][1][1], 0.0)
        self.assertEqual(matrices["travel_time"][2][2], 0.0)
        # Fuel cost follows the real road distance
        self.assertAlmostEqual(matrices["fuel_cost"][0][1], 1.5 * 8.0, places=6)
        # Untouched demonstration factors stay constant; weather is 0.0 because
        # no live weather was supplied here (see test_weather.py).
        self.assertEqual(matrices["traffic"][0][1], 3.0)
        self.assertEqual(matrices["weather"][0][1], 0.0)
        self.assertEqual(matrices["road_condition"][0][1], 2.0)

    def test_haversine_fallback_when_no_matrix_supplied(self):
        matrices, source, reason = create_factor_matrices(self.locations, self.vehicles)

        self.assertEqual(source, "haversine_fallback")
        self.assertIn("No road matrix provided", reason)

        expected = haversine_distance(
            self.locations[0]["latitude"], self.locations[0]["longitude"],
            self.locations[1]["latitude"], self.locations[1]["longitude"],
        )
        self.assertAlmostEqual(matrices["distance"][0][1], expected, places=6)
        self.assertAlmostEqual(matrices["travel_time"][0][1], (expected / 30.0) * 60, places=6)

    def test_invalid_payload_falls_back_instead_of_crashing(self):
        payload = make_payload(["D1", "D2", "DEPOT"], VALID_DISTANCES_KM, VALID_DURATIONS_MIN)
        matrices, source, reason = create_factor_matrices(
            self.locations, self.vehicles, road_matrix=payload
        )
        self.assertEqual(source, "haversine_fallback")
        self.assertIn("node order", reason)
        # Fallback still produces complete, finite matrices
        self.assertEqual(len(matrices["distance"]), 3)
        for row in matrices["distance"]:
            for value in row:
                self.assertTrue(math.isfinite(value))


class TestOptimizeRoutesReporting(unittest.TestCase):
    def test_reports_osrm_source(self):
        payload = make_payload(
            ["DEPOT", "D1", "D2"], VALID_DISTANCES_KM, VALID_DURATIONS_MIN
        )
        result = optimize_routes(
            deliveries=DELIVERIES, vehicles=VEHICLES, road_matrix=payload
        )
        self.assertEqual(result["travel_matrix_source"], "osrm")
        self.assertNotIn("travel_matrix_reason", result)
        self.assertGreater(len(result["routes"]), 0)

    def test_reports_haversine_fallback_source(self):
        result = optimize_routes(deliveries=DELIVERIES, vehicles=VEHICLES)
        self.assertEqual(result["travel_matrix_source"], "haversine_fallback")
        self.assertIn("No road matrix provided", result["travel_matrix_reason"])
        self.assertGreater(len(result["routes"]), 0)

    def test_invalid_payload_still_solves_and_reports_fallback(self):
        payload = make_payload(["WRONG"], VALID_DISTANCES_KM, VALID_DURATIONS_MIN)
        result = optimize_routes(
            deliveries=DELIVERIES, vehicles=VEHICLES, road_matrix=payload
        )
        self.assertEqual(result["travel_matrix_source"], "haversine_fallback")
        self.assertGreater(len(result["routes"]), 0)


NODE_INDEX = {"DEPOT": 0, "D1": 1, "D2": 2}
COORDS = {
    "DEPOT": (DEPOT["latitude"], DEPOT["longitude"]),
    "D1": (DELIVERIES[0]["latitude"], DELIVERIES[0]["longitude"]),
    "D2": (DELIVERIES[1]["latitude"], DELIVERIES[1]["longitude"]),
}


def legs_from_grid(route_names, grid):
    """Sum a node-pair grid (km) along a route, rounded like the API reports."""
    total = sum(
        float(grid[NODE_INDEX[a]][NODE_INDEX[b]])
        for a, b in zip(route_names, route_names[1:])
    )
    return round(total, 3)


def legs_haversine(route_names):
    """Sum haversine legs along a route, rounded like the API reports."""
    total = 0.0
    for a, b in zip(route_names, route_names[1:]):
        lat1, lon1 = COORDS[a]
        lat2, lon2 = COORDS[b]
        total += haversine_distance(lat1, lon1, lat2, lon2)
    return round(total, 3)


def solve_small_model():
    """Solve the 2-delivery fixture once so format_solution can be unit-tested."""
    deliveries = pd.DataFrame(DELIVERIES)
    vehicles = pd.DataFrame(VEHICLES)
    locations = create_locations(deliveries)
    factor_matrices, _, _ = create_factor_matrices(locations, vehicles)
    cost_matrix = create_multifactor_cost_matrix(factor_matrices)
    data = create_data_model(cost_matrix, deliveries, vehicles)
    manager, routing, search_parameters = create_routing_model(data)
    solution = routing.SolveWithParameters(search_parameters)
    if solution is None:
        raise AssertionError("fixture model failed to solve")
    return manager, routing, solution, deliveries, vehicles


class TestDistanceReporting(unittest.TestCase):
    def assert_total_matches_routes(self, result):
        self.assertGreater(len(result["routes"]), 0)
        reported = round(sum(route["distance_km"] for route in result["routes"]), 3)
        self.assertAlmostEqual(result["total_distance_km"], reported, places=3)

    def test_osrm_matrix_used_for_reported_route_distances(self):
        payload = make_payload(["DEPOT", "D1", "D2"], VALID_DISTANCES_KM, VALID_DURATIONS_MIN)
        result = optimize_routes(deliveries=DELIVERIES, vehicles=VEHICLES, road_matrix=payload)

        self.assertEqual(result["travel_matrix_source"], "osrm")
        for route in result["routes"]:
            self.assertAlmostEqual(
                route["distance_km"],
                legs_from_grid(route["route"], VALID_DISTANCES_KM),
                places=3,
            )
        self.assert_total_matches_routes(result)

        # Fixture matrix values (km) are far from the real haversine distances,
        # so the reported total proves the OSRM grid was used.
        haversine_total = round(
            sum(legs_haversine(route["route"]) for route in result["routes"]), 3
        )
        self.assertNotAlmostEqual(result["total_distance_km"], haversine_total, places=3)

    def test_haversine_used_for_reported_route_distances_on_fallback(self):
        result = optimize_routes(deliveries=DELIVERIES, vehicles=VEHICLES)

        self.assertEqual(result["travel_matrix_source"], "haversine_fallback")
        for route in result["routes"]:
            self.assertAlmostEqual(
                route["distance_km"], legs_haversine(route["route"]), places=3
            )
        self.assert_total_matches_routes(result)

    def test_format_solution_prefers_the_supplied_distance_matrix(self):
        manager, routing, solution, deliveries, vehicles = solve_small_model()

        with_matrix = format_solution(
            manager, routing, solution, deliveries, vehicles,
            distance_matrix=VALID_DISTANCES_KM,
        )
        without_matrix = format_solution(
            manager, routing, solution, deliveries, vehicles
        )

        # Response structure and optimization outcome are unchanged
        self.assertEqual(set(with_matrix.keys()), set(without_matrix.keys()))
        self.assertEqual(
            [route["route"] for route in with_matrix["routes"]],
            [route["route"] for route in without_matrix["routes"]],
        )
        self.assertEqual(with_matrix["total_cost"], without_matrix["total_cost"])
        self.assertEqual(with_matrix["total_load"], without_matrix["total_load"])

        for route in with_matrix["routes"]:
            self.assertAlmostEqual(
                route["distance_km"],
                legs_from_grid(route["route"], VALID_DISTANCES_KM),
                places=3,
            )
        for route in without_matrix["routes"]:
            self.assertAlmostEqual(
                route["distance_km"], legs_haversine(route["route"]), places=3
            )

        self.assert_total_matches_routes(with_matrix)
        self.assert_total_matches_routes(without_matrix)
        self.assertNotAlmostEqual(
            with_matrix["total_distance_km"],
            without_matrix["total_distance_km"],
            places=3,
        )


if __name__ == "__main__":
    unittest.main()
