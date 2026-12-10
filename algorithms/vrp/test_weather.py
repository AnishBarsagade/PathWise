"""Focused tests for live Open-Meteo weather as environmental metadata."""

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
        build_effective_weights,
        compare_optimization,
        create_factor_matrices,
        create_locations,
        optimize_routes,
        resolve_weather,
    )
except ImportError:
    try:
        from cost_function.cost_function import FACTOR_KEYS, get_ahp_weights_dict
        from vrp.vrp_solver import (
            build_effective_weights,
            compare_optimization,
            create_factor_matrices,
            create_locations,
            optimize_routes,
            resolve_weather,
        )
    except ImportError:
        from PathWise.algorithms.cost_function.cost_function import (
            FACTOR_KEYS,
            get_ahp_weights_dict,
        )
        from PathWise.algorithms.vrp.vrp_solver import (
            build_effective_weights,
            compare_optimization,
            create_factor_matrices,
            create_locations,
            optimize_routes,
            resolve_weather,
        )


DELIVERIES = [
    {"delivery_id": "D1", "latitude": 21.1458, "longitude": 79.0882, "weight": 50, "priority": "High"},
    {"delivery_id": "D2", "latitude": 21.1500, "longitude": 79.0900, "weight": 70, "priority": "Medium"},
]
VEHICLES = [{"vehicle_id": "V1", "capacity": 200, "fuel_cost": 8.0}]

# Node payload shape produced by realtimeService.toEnvironmentPayload()
LIVE_ENVIRONMENT = {
    "timestamp": "2026-12-08T09:15:00.000Z",
    "weather": {
        "score": 1.5,
        "source": "Open-Meteo",
        "condition": "Partly cloudy",
        "scope": "global",
    },
}
FALLBACK_ENVIRONMENT = {
    "timestamp": "2026-12-08T09:15:00.000Z",
    "weather": {
        "score": 2.0,  # labelled fallback value: must NOT be treated as live
        "source": "fallback",
        "condition": "Fair (Fallback)",
        "scope": "global",
    },
}

COST_FACTORS = [key for key in FACTOR_KEYS if key != "weather"]


def make_locations():
    return create_locations(pd.DataFrame(DELIVERIES))


def make_vehicles():
    return pd.DataFrame(VEHICLES)


class TestResolveWeather(unittest.TestCase):
    def test_live_open_meteo_score_is_accepted_as_metadata(self):
        score, source, reason = resolve_weather(LIVE_ENVIRONMENT)
        self.assertEqual(score, 1.5)
        self.assertEqual(source, "Open-Meteo")
        self.assertIsNone(reason)

    def test_valid_integer_score_is_normalised_to_float(self):
        score, source, reason = resolve_weather(
            {"weather": {"score": 3, "source": "Open-Meteo", "scope": "global"}}
        )
        self.assertEqual(score, 3.0)
        self.assertEqual(source, "Open-Meteo")
        self.assertIsNone(reason)

    def test_fallback_weather_is_unavailable(self):
        score, source, reason = resolve_weather(FALLBACK_ENVIRONMENT)
        self.assertIsNone(score)
        self.assertEqual(source, "fallback")
        self.assertIn("not live", reason)

    def test_missing_payload_is_unavailable(self):
        score, source, reason = resolve_weather(None)
        self.assertIsNone(score)
        self.assertIsNone(source)
        self.assertIn("No environment payload", reason)

        score, source, reason = resolve_weather({})
        self.assertIsNone(score)
        self.assertIn("Weather payload missing", reason)

    def test_missing_or_invalid_scores_are_unavailable(self):
        cases = {
            "no score": {"weather": {"source": "Open-Meteo", "scope": "global"}},
            "null score": {"weather": {"score": None, "source": "Open-Meteo"}},
            "string score": {"weather": {"score": "1.5", "source": "Open-Meteo"}},
            "boolean score": {"weather": {"score": True, "source": "Open-Meteo"}},
            "nan score": {"weather": {"score": math.nan, "source": "Open-Meteo"}},
            "infinite score": {"weather": {"score": math.inf, "source": "Open-Meteo"}},
            "below range": {"weather": {"score": 0, "source": "Open-Meteo"}},
            "above range": {"weather": {"score": 99, "source": "Open-Meteo"}},
        }
        for label, environment in cases.items():
            with self.subTest(case=label):
                score, source, reason = resolve_weather(environment)
                self.assertIsNone(score)
                self.assertEqual(source, "Open-Meteo")
                self.assertTrue(reason)

    def test_non_global_scope_is_unavailable(self):
        score, source, reason = resolve_weather(
            {"weather": {"score": 1.5, "source": "Open-Meteo", "scope": "edge"}}
        )
        self.assertIsNone(score)
        self.assertIn("scope", reason)


class TestWeatherFactorMatrix(unittest.TestCase):
    def setUp(self):
        self.locations = make_locations()
        self.vehicles = make_vehicles()

    def test_weather_never_enters_edge_cost_matrices(self):
        matrices, _, _ = create_factor_matrices(self.locations, self.vehicles)
        for i, row in enumerate(matrices["weather"]):
            self.assertEqual(len(row), 3)
            for j, value in enumerate(row):
                self.assertEqual(value, 0.0, f"weather[{i}][{j}] must not contribute to cost")


class TestEffectiveWeights(unittest.TestCase):
    def test_multifactor_excludes_weather_from_effective_weights(self):
        weights, used, excluded = build_effective_weights("multifactor")
        self.assertEqual(excluded, ["weather"])
        self.assertEqual(used, COST_FACTORS)
        self.assertNotIn("weather", used)
        # Cost contract keeps all six keys; weather contributes nothing.
        self.assertEqual(weights["weather"], 0.0)
        self.assertAlmostEqual(sum(weights[k] for k in used), 1.0, places=6)
        # Relative proportions among the five cost factors are preserved.
        raw = get_ahp_weights_dict()
        ratio = raw["distance"] / raw["travel_time"]
        self.assertAlmostEqual(weights["distance"] / weights["travel_time"], ratio, places=6)
        # Raw AHP weights themselves are untouched.
        self.assertAlmostEqual(raw["weather"], 0.0744, places=4)

    def test_distance_mode_reports_distance_only(self):
        weights, used, excluded = build_effective_weights("distance")
        self.assertEqual(used, ["distance"])
        self.assertAlmostEqual(weights["distance"], 1.0, places=6)
        self.assertEqual(sorted(excluded), sorted(k for k in FACTOR_KEYS if k != "distance"))
        for key in FACTOR_KEYS:
            if key != "distance":
                self.assertEqual(weights[key], 0.0)


class TestOptimizeRoutesWeather(unittest.TestCase):
    def assert_metadata_reporting(self, result):
        self.assertEqual(result["factors_excluded"], ["weather"])
        self.assertEqual(result["factors_used"], COST_FACTORS)
        effective = result["ahp_weights_effective"]
        self.assertEqual(sorted(effective), sorted(COST_FACTORS))
        self.assertNotIn("weather", effective)
        self.assertAlmostEqual(sum(effective.values()), 1.0, places=6)
        self.assertEqual(result["weather"]["role"], "metadata")
        self.assertFalse(result["weather"]["applied"])
        self.assertFalse(result["weather"]["included_in_cost"])
        self.assertEqual(result["weather"]["scope"], "global")

    def test_live_weather_is_reported_as_metadata_only(self):
        result = optimize_routes(
            deliveries=DELIVERIES, vehicles=VEHICLES, environment=LIVE_ENVIRONMENT
        )
        self.assert_metadata_reporting(result)
        self.assertTrue(result["weather"]["available"])
        self.assertEqual(result["weather"]["score"], 1.5)
        self.assertEqual(result["weather"]["source"], "Open-Meteo")
        self.assertIsNone(result["weather"]["reason"])

    def test_fallback_weather_is_reported_unavailable(self):
        result = optimize_routes(
            deliveries=DELIVERIES, vehicles=VEHICLES, environment=FALLBACK_ENVIRONMENT
        )
        self.assert_metadata_reporting(result)
        self.assertFalse(result["weather"]["available"])
        self.assertIsNone(result["weather"]["score"])
        self.assertEqual(result["weather"]["source"], "fallback")
        self.assertIn("not live", result["weather"]["reason"])

    def test_missing_environment_is_reported_unavailable(self):
        result = optimize_routes(deliveries=DELIVERIES, vehicles=VEHICLES)
        self.assert_metadata_reporting(result)
        self.assertFalse(result["weather"]["available"])
        self.assertIn("No environment payload", result["weather"]["reason"])

    def test_invalid_score_is_reported_unavailable(self):
        environment = {"weather": {"score": 99, "source": "Open-Meteo", "scope": "global"}}
        result = optimize_routes(
            deliveries=DELIVERIES, vehicles=VEHICLES, environment=environment
        )
        self.assert_metadata_reporting(result)
        self.assertFalse(result["weather"]["available"])
        self.assertIn("1-5 range", result["weather"]["reason"])

    def test_weather_metadata_does_not_change_cost_or_route_selection(self):
        live = optimize_routes(
            deliveries=DELIVERIES, vehicles=VEHICLES, environment=LIVE_ENVIRONMENT
        )
        fallback = optimize_routes(
            deliveries=DELIVERIES, vehicles=VEHICLES, environment=FALLBACK_ENVIRONMENT
        )
        none = optimize_routes(deliveries=DELIVERIES, vehicles=VEHICLES)

        live_routes = [route["route"] for route in live["routes"]]
        for other in (fallback, none):
            self.assertEqual(live["total_cost"], other["total_cost"])
            self.assertEqual(live_routes, [route["route"] for route in other["routes"]])
            self.assertEqual(live["ahp_weights_effective"], other["ahp_weights_effective"])

    def test_weather_metadata_does_not_disturb_osrm_behaviour(self):
        road_matrix = {
            "source": "osrm",
            "node_ids": ["DEPOT", "D1", "D2"],
            "distances_km": [[0.0, 1.5, 2.5], [1.4, 0.0, 1.1], [2.6, 1.2, 0.0]],
            "durations_min": [[0.0, 5.0, 8.0], [4.5, 0.0, 3.5], [8.5, 3.8, 0.0]],
        }
        with_weather = optimize_routes(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            road_matrix=road_matrix,
            environment=LIVE_ENVIRONMENT,
        )
        without_weather = optimize_routes(
            deliveries=DELIVERIES, vehicles=VEHICLES, road_matrix=road_matrix
        )

        self.assertEqual(with_weather["travel_matrix_source"], "osrm")
        self.assertEqual(with_weather["total_distance_km"], without_weather["total_distance_km"])
        self.assertEqual(
            [route["route"] for route in with_weather["routes"]],
            [route["route"] for route in without_weather["routes"]],
        )
        self.assert_metadata_reporting(with_weather)
        self.assertTrue(with_weather["weather"]["available"])

        fallback = optimize_routes(deliveries=DELIVERIES, vehicles=VEHICLES)
        self.assertEqual(fallback["travel_matrix_source"], "haversine_fallback")
        self.assert_metadata_reporting(fallback)
        self.assertFalse(fallback["weather"]["available"])


class TestComparisonMetadata(unittest.TestCase):
    def test_distance_based_result_reports_only_distance_factors(self):
        result = compare_optimization(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            environment=LIVE_ENVIRONMENT,
        )
        distance_based = result["distance_based"]
        multifactor = result["multifactor"]

        self.assertEqual(distance_based["cost_mode"], "distance")
        self.assertEqual(distance_based["factors_used"], ["distance"])
        distance_weights = distance_based["ahp_weights_effective"]
        self.assertEqual(list(distance_weights), ["distance"])
        self.assertAlmostEqual(distance_weights["distance"], 1.0, places=6)
        self.assertIn("weather", distance_based["factors_excluded"])
        self.assertEqual(distance_based["weather"]["role"], "metadata")
        self.assertFalse(distance_based["weather"]["applied"])
        self.assertFalse(distance_based["weather"]["included_in_cost"])

        self.assertEqual(multifactor["cost_mode"], "multifactor")
        self.assertEqual(multifactor["factors_used"], COST_FACTORS)
        self.assertEqual(multifactor["factors_excluded"], ["weather"])
        self.assertNotIn("weather", multifactor["ahp_weights_effective"])
        self.assertAlmostEqual(
            sum(multifactor["ahp_weights_effective"].values()), 1.0, places=6
        )

        # Top-level comparison metadata mirrors the multifactor solution.
        self.assertEqual(result["factors_used"], multifactor["factors_used"])
        self.assertEqual(result["factors_excluded"], multifactor["factors_excluded"])
        self.assertEqual(
            result["ahp_weights_effective"], multifactor["ahp_weights_effective"]
        )
        self.assertEqual(result["weather"]["role"], "metadata")
        self.assertFalse(result["weather"]["applied"])

    def test_fallback_comparison_keeps_distance_metadata_accurate(self):
        result = compare_optimization(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            environment=FALLBACK_ENVIRONMENT,
        )
        distance_based = result["distance_based"]
        self.assertEqual(distance_based["factors_used"], ["distance"])
        self.assertEqual(list(distance_based["ahp_weights_effective"]), ["distance"])
        self.assertFalse(distance_based["weather"]["available"])
        self.assertFalse(distance_based["weather"]["included_in_cost"])


if __name__ == "__main__":
    unittest.main()
