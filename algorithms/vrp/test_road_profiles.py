"""Focused tests for Task 4C road-profile traffic / road-condition integration."""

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
    from algorithms.cost_function.cost_function import FACTOR_KEYS, get_ahp_weights_dict
    from algorithms.vrp.vrp_solver import (
        CLOSED_EDGE_COST,
        FALLBACK_ROAD_CONDITION_SCORE,
        FALLBACK_TRAFFIC_SCORE,
        MAINTENANCE_PENALTY_RATE,
        apply_road_status_policy,
        build_effective_weights,
        compare_optimization,
        create_factor_matrices,
        create_locations,
        create_multifactor_cost_matrix,
        optimize_routes,
        resolve_road_profiles,
    )
except ImportError:
    try:
        from cost_function.cost_function import FACTOR_KEYS, get_ahp_weights_dict
        from vrp.vrp_solver import (
            CLOSED_EDGE_COST,
            FALLBACK_ROAD_CONDITION_SCORE,
            FALLBACK_TRAFFIC_SCORE,
            MAINTENANCE_PENALTY_RATE,
            apply_road_status_policy,
            build_effective_weights,
            compare_optimization,
            create_factor_matrices,
            create_locations,
            create_multifactor_cost_matrix,
            optimize_routes,
            resolve_road_profiles,
        )
    except ImportError:
        from PathWise.algorithms.cost_function.cost_function import (
            FACTOR_KEYS,
            get_ahp_weights_dict,
        )
        from PathWise.algorithms.vrp.vrp_solver import (
            CLOSED_EDGE_COST,
            FALLBACK_ROAD_CONDITION_SCORE,
            FALLBACK_TRAFFIC_SCORE,
            MAINTENANCE_PENALTY_RATE,
            apply_road_status_policy,
            build_effective_weights,
            compare_optimization,
            create_factor_matrices,
            create_locations,
            create_multifactor_cost_matrix,
            optimize_routes,
            resolve_road_profiles,
        )


DELIVERIES = [
    {"delivery_id": "D1", "latitude": 21.1458, "longitude": 79.0882, "weight": 50, "priority": "High"},
    {"delivery_id": "D2", "latitude": 21.1500, "longitude": 79.0900, "weight": 70, "priority": "Medium"},
]
VEHICLES = [{"vehicle_id": "V1", "capacity": 200, "fuel_cost": 8.0}]
NODE_IDS = ["DEPOT", "D1", "D2"]
N = len(NODE_IDS)

# Node order: DEPOT, D1, D2
OSRM_DISTANCES = [[0.0, 10.0, 10.0], [10.0, 0.0, 10.0], [10.0, 10.0, 0.0]]
OSRM_DURATIONS = [[0.0, 20.0, 20.0], [20.0, 0.0, 20.0], [20.0, 20.0, 0.0]]
OSRM_MATRIX = {
    "source": "osrm",
    "node_ids": NODE_IDS,
    "distances_km": OSRM_DISTANCES,
    "durations_min": OSRM_DURATIONS,
}

# Asymmetric network used to prove closed-edge avoidance.
CLOSED_DISTANCES = [[0, 1, 10], [10, 0, 1], [1, 10, 0]]
CLOSED_DURATIONS = [[0, 2, 20], [20, 0, 2], [2, 20, 0]]
CLOSED_MATRIX = {
    "source": "osrm",
    "node_ids": NODE_IDS,
    "distances_km": CLOSED_DISTANCES,
    "durations_min": CLOSED_DURATIONS,
}

WEIGHTS_TRAFFIC = {
    "distance": 0.0,
    "travel_time": 0.0,
    "traffic": 1.0,
    "fuel_cost": 0.0,
    "weather": 0.0,
    "road_condition": 0.0,
}
WEIGHTS_CONDITION = {
    "distance": 0.0,
    "travel_time": 0.0,
    "traffic": 0.0,
    "fuel_cost": 0.0,
    "weather": 0.0,
    "road_condition": 1.0,
}


def empty_grid(value=None):
    return [[value for _ in range(N)] for _ in range(N)]


def make_profile(
    traffic=None,
    condition=None,
    node_ids=None,
    aligned=True,
    scenario="baseline",
    source="manual",
    directions=None,
    statuses=None,
    policies=None,
    alignment_reason=None,
):
    payload = {
        "aligned": aligned,
        "scenario": scenario,
        "source": source,
        "node_ids": NODE_IDS if node_ids is None else node_ids,
        "traffic_scores": empty_grid() if traffic is None else traffic,
        "road_condition_scores": empty_grid() if condition is None else condition,
    }
    if directions is not None:
        payload["directions"] = directions
    if statuses is not None:
        payload["road_statuses"] = statuses
    if policies is not None:
        payload["edge_policies"] = policies
    if alignment_reason is not None:
        payload["alignment_reason"] = alignment_reason
    return payload


def make_locations():
    return create_locations(pd.DataFrame(DELIVERIES))


def make_vehicles():
    return pd.DataFrame(VEHICLES)


def route_has_leg(route, start, end):
    return any(
        a == start and b == end for a, b in zip(route, route[1:])
    )


class TestResolveRoadProfiles(unittest.TestCase):
    def test_valid_aligned_profile_applies_scores_and_counts(self):
        traffic = [[None, 4.0, 2.0], [1.0, None, 5.0], [2.0, 3.0, None]]
        condition = [[None, 3.0, 1.0], [2.0, None, 4.0], [3.0, 2.0, None]]
        resolved = resolve_road_profiles(
            make_profile(traffic=traffic, condition=condition), NODE_IDS
        )

        self.assertTrue(resolved["applied"])
        self.assertEqual(resolved["source"], "road_profiles")
        self.assertEqual(resolved["scenario"], "baseline")
        self.assertEqual(resolved["profile_source"], "manual")
        self.assertTrue(resolved["aligned"])
        self.assertEqual(resolved["matched_edges"], 6)
        self.assertEqual(resolved["unmatched_edges"], 0)
        self.assertEqual(resolved["fallback_edges"], 0)
        self.assertEqual(resolved["active_edges"], 6)
        self.assertEqual(resolved["traffic"][0][1], 4.0)
        self.assertEqual(resolved["road_condition"][2][0], 3.0)

    def test_missing_profile_uses_documented_fallback(self):
        resolved = resolve_road_profiles(None, NODE_IDS)
        self.assertFalse(resolved["applied"])
        self.assertEqual(resolved["source"], "fallback_constants")
        self.assertIn("No road profiles", resolved["reason"])
        self.assertEqual(resolved["fallback_edges"], N * (N - 1))
        self.assertIsNone(resolved["traffic"])
        self.assertIsNone(resolved["road_condition"])

    def test_misaligned_profile_is_never_applied(self):
        resolved = resolve_road_profiles(
            make_profile(aligned=False, alignment_reason="CSV read failed"), NODE_IDS
        )
        self.assertFalse(resolved["applied"])
        self.assertEqual(resolved["reason"], "CSV read failed")
        self.assertEqual(resolved["invalid"]["aligned"], False)
        self.assertEqual(resolved["matched_edges"], 0)

    def test_node_order_mismatch_is_rejected(self):
        resolved = resolve_road_profiles(
            make_profile(node_ids=["D2", "D1", "DEPOT"]), NODE_IDS
        )
        self.assertFalse(resolved["applied"])
        self.assertIn("node order", resolved["reason"])
        self.assertIn("node_ids", resolved["invalid"])

    def test_wrong_matrix_dimensions_are_rejected(self):
        resolved = resolve_road_profiles(
            make_profile(
                traffic=[[0.0, 1.0], [1.0, 0.0]],
                condition=empty_grid(1.0),
            ),
            NODE_IDS,
        )
        self.assertFalse(resolved["applied"])
        self.assertIn("traffic_scores", resolved["reason"])
        self.assertIn("3x3", resolved["reason"])
        self.assertEqual(resolved["fallback_edges"], N * (N - 1))

    def test_invalid_scores_are_rejected(self):
        invalid_values = [0.0, 6.0, -1.0, math.nan, math.inf, "3", True]
        for value in invalid_values:
            with self.subTest(value=value):
                traffic = empty_grid(None)
                traffic[0][1] = value
                resolved = resolve_road_profiles(
                    make_profile(traffic=traffic, condition=empty_grid(1.0)),
                    NODE_IDS,
                )
                self.assertFalse(resolved["applied"])
                self.assertIn("traffic_scores", resolved["reason"])
                self.assertIn("invalid score", resolved["reason"])

    def test_null_cells_are_unmatched_not_invalid(self):
        traffic = empty_grid(None)
        condition = empty_grid(None)
        traffic[0][1] = 5.0
        condition[0][1] = 4.0
        resolved = resolve_road_profiles(
            make_profile(traffic=traffic, condition=condition), NODE_IDS
        )
        self.assertTrue(resolved["applied"])
        self.assertEqual(resolved["matched_edges"], 1)
        self.assertEqual(resolved["unmatched_edges"], N * (N - 1) - 1)
        self.assertEqual(resolved["fallback_edges"], N * (N - 1) - 1)
        # Matched cell applied, all unmatched cells use deterministic fallbacks.
        self.assertEqual(resolved["traffic"][0][1], 5.0)
        self.assertEqual(resolved["traffic"][1][0], FALLBACK_TRAFFIC_SCORE)
        self.assertEqual(
            resolved["road_condition"][1][0], FALLBACK_ROAD_CONDITION_SCORE
        )

    def test_one_way_direction_does_not_create_reverse_match(self):
        traffic = empty_grid(None)
        condition = empty_grid(None)
        directions = empty_grid(None)
        traffic[0][1] = 5.0
        condition[0][1] = 4.5
        directions[0][1] = "one_way"

        resolved = resolve_road_profiles(
            make_profile(
                traffic=traffic,
                condition=condition,
                directions=directions,
            ),
            NODE_IDS,
        )

        self.assertTrue(resolved["applied"])
        self.assertEqual(resolved["traffic"][0][1], 5.0)
        self.assertEqual(resolved["road_condition"][0][1], 4.5)
        # Reverse direction was never supplied and must not be mirrored.
        self.assertEqual(resolved["traffic"][1][0], FALLBACK_TRAFFIC_SCORE)
        self.assertEqual(
            resolved["road_condition"][1][0], FALLBACK_ROAD_CONDITION_SCORE
        )
        self.assertEqual(resolved["directions"][1][0], None)
        self.assertEqual(resolved["matched_edges"], 1)

    def test_inactive_edge_is_excluded_and_does_not_override_baseline(self):
        traffic = empty_grid(1.0)
        condition = empty_grid(1.0)
        statuses = empty_grid("active")
        traffic[0][1] = 5.0
        condition[0][1] = 5.0
        statuses[0][1] = "inactive"

        resolved = resolve_road_profiles(
            make_profile(
                traffic=traffic,
                condition=condition,
                statuses=statuses,
            ),
            NODE_IDS,
        )

        self.assertTrue(resolved["applied"])
        self.assertEqual(resolved["inactive_edges"], 1)
        self.assertEqual(resolved["traffic"][0][1], FALLBACK_TRAFFIC_SCORE)
        self.assertEqual(
            resolved["road_condition"][0][1], FALLBACK_ROAD_CONDITION_SCORE
        )
        self.assertEqual(resolved["statuses"][0][1], "active")
        self.assertEqual(resolved["active_edges"], N * (N - 1) - 1)

    def test_unsupported_status_is_rejected(self):
        statuses = empty_grid("active")
        statuses[0][1] = "flooded"
        resolved = resolve_road_profiles(
            make_profile(statuses=statuses), NODE_IDS
        )
        self.assertFalse(resolved["applied"])
        self.assertIn("unsupported", resolved["reason"])


class TestFactorMatrixApplication(unittest.TestCase):
    def setUp(self):
        self.locations = make_locations()
        self.vehicles = make_vehicles()

    def test_traffic_scores_affect_traffic_matrix_and_edge_cost(self):
        low = empty_grid(1.0)
        high = empty_grid(1.0)
        high[0][1] = 5.0
        condition = empty_grid(1.0)

        low_fm, _, _ = create_factor_matrices(
            self.locations,
            self.vehicles,
            road_profiles=make_profile(traffic=low, condition=condition),
        )
        high_fm, _, _ = create_factor_matrices(
            self.locations,
            self.vehicles,
            road_profiles=make_profile(traffic=high, condition=condition),
        )

        self.assertEqual(low_fm["traffic"][0][1], 1.0)
        self.assertEqual(high_fm["traffic"][0][1], 5.0)

        low_cost = create_multifactor_cost_matrix(low_fm, weights=WEIGHTS_TRAFFIC)
        high_cost = create_multifactor_cost_matrix(high_fm, weights=WEIGHTS_TRAFFIC)
        self.assertGreater(high_cost[0][1], low_cost[0][1])

    def test_road_condition_scores_affect_condition_matrix_and_edge_cost(self):
        low = empty_grid(1.0)
        high = empty_grid(1.0)
        high[0][1] = 5.0
        traffic = empty_grid(1.0)

        low_fm, _, _ = create_factor_matrices(
            self.locations,
            self.vehicles,
            road_profiles=make_profile(traffic=traffic, condition=low),
        )
        high_fm, _, _ = create_factor_matrices(
            self.locations,
            self.vehicles,
            road_profiles=make_profile(traffic=traffic, condition=high),
        )

        self.assertEqual(low_fm["road_condition"][0][1], 1.0)
        self.assertEqual(high_fm["road_condition"][0][1], 5.0)

        low_cost = create_multifactor_cost_matrix(low_fm, weights=WEIGHTS_CONDITION)
        high_cost = create_multifactor_cost_matrix(high_fm, weights=WEIGHTS_CONDITION)
        self.assertGreater(high_cost[0][1], low_cost[0][1])

    def test_osrm_distance_and_travel_time_are_preserved(self):
        traffic = empty_grid(5.0)
        condition = empty_grid(5.0)
        fm, source, reason = create_factor_matrices(
            self.locations,
            self.vehicles,
            road_matrix=OSRM_MATRIX,
            road_profiles=make_profile(traffic=traffic, condition=condition),
        )

        self.assertEqual(source, "osrm")
        self.assertIsNone(reason)
        self.assertEqual(fm["distance"], OSRM_DISTANCES)
        self.assertEqual(fm["travel_time"], OSRM_DURATIONS)
        # Traffic/condition only replace their own matrices.
        self.assertEqual(fm["traffic"][0][1], 5.0)
        self.assertEqual(fm["road_condition"][0][1], 5.0)
        self.assertAlmostEqual(fm["fuel_cost"][0][1], 10.0 * 8.0, places=6)
        for row in fm["weather"]:
            for value in row:
                self.assertEqual(value, 0.0)

    def test_effective_ahp_weights_remain_normalised(self):
        weights, used, excluded = build_effective_weights("multifactor")
        self.assertEqual(excluded, ["weather"])
        self.assertIn("traffic", used)
        self.assertIn("road_condition", used)
        self.assertAlmostEqual(sum(weights[key] for key in used), 1.0, places=6)
        self.assertEqual(weights["weather"], 0.0)
        raw = get_ahp_weights_dict()
        self.assertAlmostEqual(
            weights["traffic"] / weights["distance"],
            raw["traffic"] / raw["distance"],
            places=6,
        )


class TestStatusPolicy(unittest.TestCase):
    def test_maintenance_edge_gets_explicit_penalty(self):
        traffic = empty_grid(1.0)
        condition = empty_grid(1.0)
        statuses = empty_grid("active")
        statuses[0][1] = "maintenance"
        resolved = resolve_road_profiles(
            make_profile(traffic=traffic, condition=condition, statuses=statuses),
            NODE_IDS,
        )
        cost_matrix = [[0, 10000, 10000], [10000, 0, 10000], [10000, 10000, 0]]
        apply_road_status_policy(cost_matrix, resolved)

        expected_penalty = int(round(10000 * MAINTENANCE_PENALTY_RATE))
        self.assertEqual(cost_matrix[0][1], 10000 + expected_penalty)
        self.assertEqual(cost_matrix[1][0], 10000)
        self.assertGreater(cost_matrix[0][1], cost_matrix[1][0])

    def test_closed_edge_gets_prohibitive_cost(self):
        traffic = empty_grid(1.0)
        condition = empty_grid(1.0)
        statuses = empty_grid("active")
        statuses[0][1] = "closed"
        resolved = resolve_road_profiles(
            make_profile(traffic=traffic, condition=condition, statuses=statuses),
            NODE_IDS,
        )
        cost_matrix = [[0, 1, 1], [1, 0, 1], [1, 1, 0]]
        apply_road_status_policy(cost_matrix, resolved)

        self.assertEqual(cost_matrix[0][1], CLOSED_EDGE_COST)
        self.assertEqual(cost_matrix[1][0], 1)

    def test_no_profile_is_a_noop(self):
        cost_matrix = [[0, 5, 6], [7, 0, 8], [9, 10, 0]]
        original = [row[:] for row in cost_matrix]
        apply_road_status_policy(cost_matrix, resolve_road_profiles(None, NODE_IDS))
        self.assertEqual(cost_matrix, original)


class TestOptimizationIntegration(unittest.TestCase):
    def test_variable_traffic_scores_change_route_selection(self):
        condition = empty_grid(1.0)
        congested_forward = empty_grid(1.0)
        congested_reverse = empty_grid(1.0)
        for (i, j) in [(0, 1), (1, 2), (2, 0)]:
            congested_forward[i][j] = 5.0
            congested_reverse[j][i] = 5.0

        forward_result = optimize_routes(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            road_matrix=OSRM_MATRIX,
            road_profiles=make_profile(
                traffic=congested_forward, condition=condition
            ),
        )
        reverse_result = optimize_routes(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            road_matrix=OSRM_MATRIX,
            road_profiles=make_profile(
                traffic=congested_reverse, condition=condition
            ),
        )

        forward_route = forward_result["routes"][0]["route"]
        reverse_route = reverse_result["routes"][0]["route"]
        self.assertNotEqual(forward_route, reverse_route)
        # Congested-forward profile pushes the solver onto the reverse route.
        self.assertTrue(route_has_leg(forward_route, "DEPOT", "D2"))
        self.assertFalse(route_has_leg(forward_route, "DEPOT", "D1"))
        # Congested-reverse profile pushes it back onto the forward route.
        self.assertTrue(route_has_leg(reverse_route, "DEPOT", "D1"))
        self.assertFalse(route_has_leg(reverse_route, "DEPOT", "D2"))

    def test_variable_road_condition_scores_change_route_selection(self):
        traffic = empty_grid(1.0)
        poor_forward = empty_grid(1.0)
        poor_reverse = empty_grid(1.0)
        for (i, j) in [(0, 1), (1, 2), (2, 0)]:
            poor_forward[i][j] = 5.0
            poor_reverse[j][i] = 5.0

        forward_result = optimize_routes(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            road_matrix=OSRM_MATRIX,
            road_profiles=make_profile(
                traffic=traffic, condition=poor_forward
            ),
        )
        reverse_result = optimize_routes(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            road_matrix=OSRM_MATRIX,
            road_profiles=make_profile(
                traffic=traffic, condition=poor_reverse
            ),
        )

        self.assertNotEqual(
            forward_result["routes"][0]["route"],
            reverse_result["routes"][0]["route"],
        )
        self.assertFalse(
            route_has_leg(forward_result["routes"][0]["route"], "DEPOT", "D1")
        )
        self.assertFalse(
            route_has_leg(reverse_result["routes"][0]["route"], "DEPOT", "D2")
        )

    def test_closed_edge_is_avoided_when_alternative_exists(self):
        statuses = empty_grid("active")
        statuses[0][1] = "closed"
        profile = make_profile(statuses=statuses)

        baseline = optimize_routes(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            road_matrix=CLOSED_MATRIX,
        )
        closed = optimize_routes(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            road_matrix=CLOSED_MATRIX,
            road_profiles=profile,
        )

        self.assertTrue(
            route_has_leg(baseline["routes"][0]["route"], "DEPOT", "D1")
        )
        self.assertFalse(route_has_leg(closed["routes"][0]["route"], "DEPOT", "D1"))
        self.assertGreater(
            closed["total_distance_km"], baseline["total_distance_km"]
        )
        self.assertEqual(closed["road_profile_application"]["closed_edges"], 1)

    def test_maintenance_penalty_increases_cost_for_same_route(self):
        deliveries = [DELIVERIES[0]]
        vehicles = [VEHICLES[0]]
        two_node_ids = ["DEPOT", "D1"]
        active_statuses = [[None, "active"], ["active", None]]
        maintenance_statuses = [[None, "maintenance"], ["maintenance", None]]
        empty_two = [[None, None], [None, None]]

        active = optimize_routes(
            deliveries=deliveries,
            vehicles=vehicles,
            road_matrix={
                "source": "osrm",
                "node_ids": two_node_ids,
                "distances_km": [[0, 10], [10, 0]],
                "durations_min": [[0, 20], [20, 0]],
            },
            cost_mode="distance",
            road_profiles=make_profile(
                traffic=empty_two,
                condition=empty_two,
                node_ids=two_node_ids,
                statuses=active_statuses,
            ),
        )
        maintenance = optimize_routes(
            deliveries=deliveries,
            vehicles=vehicles,
            road_matrix={
                "source": "osrm",
                "node_ids": two_node_ids,
                "distances_km": [[0, 10], [10, 0]],
                "durations_min": [[0, 20], [20, 0]],
            },
            cost_mode="distance",
            road_profiles=make_profile(
                traffic=empty_two,
                condition=empty_two,
                node_ids=two_node_ids,
                statuses=maintenance_statuses,
            ),
        )

        self.assertEqual(
            active["routes"][0]["route"], maintenance["routes"][0]["route"]
        )
        self.assertGreater(maintenance["total_cost"], active["total_cost"])
        self.assertEqual(maintenance["road_profile_application"]["maintenance_edges"], 2)

    def test_missing_profile_reports_fallback_values(self):
        result = optimize_routes(deliveries=DELIVERIES, vehicles=VEHICLES)
        application = result["road_profile_application"]

        self.assertFalse(application["applied"])
        self.assertTrue(application["fallback_used"])
        self.assertIn("No road profiles", application["fallback_reason"])
        self.assertEqual(application["fallback_edges"], N * (N - 1))
        self.assertEqual(result["factor_matrix_sources"]["traffic"], "fallback_constants")
        self.assertEqual(
            result["factor_matrix_sources"]["road_condition"], "fallback_constants"
        )

        matrices, _, _ = create_factor_matrices(
            make_locations(), make_vehicles()
        )
        self.assertEqual(matrices["traffic"][0][1], FALLBACK_TRAFFIC_SCORE)
        self.assertEqual(
            matrices["road_condition"][0][1], FALLBACK_ROAD_CONDITION_SCORE
        )

    def test_invalid_profile_falls_back_safely_and_reports_detail(self):
        result = optimize_routes(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            road_profiles=make_profile(node_ids=["WRONG", "ORDER", "HERE"]),
        )
        application = result["road_profile_application"]

        self.assertFalse(application["applied"])
        self.assertIn("node order", application["fallback_reason"])
        self.assertIn("node_ids", application["invalid"])
        self.assertEqual(application["fallback_edges"], N * (N - 1))
        self.assertGreater(len(result["routes"]), 0)

    def test_distance_only_mode_ignores_traffic_and_condition_changes(self):
        low = empty_grid(1.0)
        high = empty_grid(5.0)

        low_result = optimize_routes(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            cost_mode="distance",
            road_matrix=OSRM_MATRIX,
            road_profiles=make_profile(traffic=low, condition=low),
        )
        high_result = optimize_routes(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            cost_mode="distance",
            road_matrix=OSRM_MATRIX,
            road_profiles=make_profile(traffic=high, condition=high),
        )

        self.assertEqual(low_result["factors_used"], ["distance"])
        self.assertEqual(list(low_result["ahp_weights_effective"]), ["distance"])
        self.assertEqual(low_result["total_cost"], high_result["total_cost"])
        self.assertEqual(
            [route["route"] for route in low_result["routes"]],
            [route["route"] for route in high_result["routes"]],
        )
        # OSRM distance remains exactly the source of the distance-only cost.
        self.assertAlmostEqual(
            low_result["total_cost"],
            round(low_result["total_distance_km"], 4),
            places=4,
        )

    def test_weather_remains_excluded_metadata_with_profiles(self):
        environment = {
            "weather": {
                "score": 1.5,
                "source": "Open-Meteo",
                "condition": "Partly cloudy",
                "scope": "global",
            }
        }
        profile = make_profile(
            traffic=empty_grid(4.0), condition=empty_grid(3.0)
        )
        with_weather = optimize_routes(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            road_matrix=OSRM_MATRIX,
            road_profiles=profile,
            environment=environment,
        )
        without_weather = optimize_routes(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            road_matrix=OSRM_MATRIX,
            road_profiles=profile,
        )

        self.assertEqual(with_weather["total_cost"], without_weather["total_cost"])
        self.assertEqual(
            [route["route"] for route in with_weather["routes"]],
            [route["route"] for route in without_weather["routes"]],
        )
        self.assertTrue(with_weather["weather"]["available"])
        self.assertFalse(with_weather["weather"]["applied"])
        self.assertFalse(with_weather["weather"]["included_in_cost"])
        self.assertNotIn("weather", with_weather["factors_used"])
        self.assertEqual(
            with_weather["factor_matrix_sources"]["weather"], "metadata_excluded"
        )

    def test_compare_mode_uses_same_profiles_and_status_semantics(self):
        statuses = empty_grid("active")
        statuses[0][1] = "closed"
        statuses[1][2] = "maintenance"
        profile = make_profile(
            traffic=empty_grid(2.0),
            condition=empty_grid(2.0),
            statuses=statuses,
        )

        result = compare_optimization(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            road_matrix=CLOSED_MATRIX,
            road_profiles=profile,
        )
        distance_based = result["distance_based"]
        multifactor = result["multifactor"]

        self.assertTrue(
            result["comparison"]["road_profile_statuses_consistent"]
        )
        for solution in (distance_based, multifactor):
            application = solution["road_profile_application"]
            self.assertTrue(application["applied"])
            self.assertEqual(application["closed_edges"], 1)
            self.assertEqual(application["maintenance_edges"], 1)
            self.assertEqual(
                solution["factor_matrix_sources"]["traffic"], "road_profiles"
            )
            self.assertEqual(
                solution["factor_matrix_sources"]["road_condition"], "road_profiles"
            )
            self.assertFalse(
                route_has_leg(solution["routes"][0]["route"], "DEPOT", "D1")
            )

        self.assertEqual(
            result["road_profile_application"], multifactor["road_profile_application"]
        )
        self.assertEqual(result["scenario"], "baseline")
        self.assertEqual(result["profile_source"], "manual")

    def test_osrm_distance_and_time_preserved_in_optimization(self):
        profile = make_profile(
            traffic=empty_grid(5.0), condition=empty_grid(5.0)
        )
        result = optimize_routes(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            road_matrix=OSRM_MATRIX,
            road_profiles=profile,
        )

        self.assertEqual(result["travel_matrix_source"], "osrm")
        self.assertEqual(
            result["factor_matrix_sources"]["distance"], "osrm"
        )
        self.assertEqual(
            result["factor_matrix_sources"]["travel_time"], "osrm"
        )
        for route in result["routes"]:
            expected = sum(
                OSRM_DISTANCES[NODE_IDS.index(a)][NODE_IDS.index(b)]
                for a, b in zip(route["route"], route["route"][1:])
            )
            self.assertAlmostEqual(route["distance_km"], round(expected, 3), places=3)


if __name__ == "__main__":
    unittest.main()
