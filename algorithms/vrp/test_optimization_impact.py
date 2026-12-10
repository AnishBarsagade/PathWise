"""Task 4D — deterministic end-to-end optimization impact experiments.

The fixture keeps deliveries, vehicles, depot, OSRM distances/durations,
priorities and solver settings identical across experiments. Only the road
profile (traffic scores, road-condition scores, or statuses) changes.
"""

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
    from algorithms.cost_function.cost_function import calculate_route_cost
    from algorithms.vrp.vrp_solver import (
        CLOSED_EDGE_COST,
        COST_SCALE,
        MAINTENANCE_PENALTY_RATE,
        apply_road_status_policy,
        build_effective_weights,
        create_factor_matrices,
        create_locations,
        create_multifactor_cost_matrix,
        optimize_routes,
        resolve_road_profiles,
    )
except ImportError:
    try:
        from cost_function.cost_function import calculate_route_cost
        from vrp.vrp_solver import (
            CLOSED_EDGE_COST,
            COST_SCALE,
            MAINTENANCE_PENALTY_RATE,
            apply_road_status_policy,
            build_effective_weights,
            create_factor_matrices,
            create_locations,
            create_multifactor_cost_matrix,
            optimize_routes,
            resolve_road_profiles,
        )
    except ImportError:
        from PathWise.algorithms.cost_function.cost_function import calculate_route_cost
        from PathWise.algorithms.vrp.vrp_solver import (
            CLOSED_EDGE_COST,
            COST_SCALE,
            MAINTENANCE_PENALTY_RATE,
            apply_road_status_policy,
            build_effective_weights,
            create_factor_matrices,
            create_locations,
            create_multifactor_cost_matrix,
            optimize_routes,
            resolve_road_profiles,
        )


DELIVERIES = [
    {"delivery_id": "D1", "latitude": 0.0, "longitude": 0.0, "weight": 10, "priority": "High"},
    {"delivery_id": "D2", "latitude": 0.0, "longitude": 0.0, "weight": 10, "priority": "Medium"},
]
VEHICLES = [{"vehicle_id": "V1", "capacity": 200, "fuel_cost": 8.0}]
NODE_IDS = ["DEPOT", "D1", "D2"]

# Route A: DEPOT -> D1 -> D2 -> DEPOT, 3 x 10 km / 20 min.
# Route B: DEPOT -> D2 -> D1 -> DEPOT, 3 x 11.5 km / 23 min.
ROUTE_A_EDGES = [(0, 1), (1, 2), (2, 0)]
ROUTE_B_EDGES = [(0, 2), (2, 1), (1, 0)]
OSRM_MATRIX = {
    "source": "osrm",
    "node_ids": NODE_IDS,
    "distances_km": [
        [0.0, 10.0, 11.5],
        [11.5, 0.0, 10.0],
        [10.0, 11.5, 0.0],
    ],
    "durations_min": [
        [0.0, 20.0, 23.0],
        [23.0, 0.0, 20.0],
        [20.0, 23.0, 0.0],
    ],
}

STATUS_TO_POLICY = {
    "active": "normal",
    "maintenance": "restricted_maintenance",
    "closed": "blocked",
    "inactive": "excluded",
}


def grid(value=None):
    return [[None if i == j else value for j in range(3)] for i in range(3)]


def copy_grid(source):
    return [row[:] for row in source]


def make_profile(traffic, condition, statuses, scenario):
    policies = [
        [
            None if i == j else STATUS_TO_POLICY[statuses[i][j]]
            for j in range(3)
        ]
        for i in range(3)
    ]
    return {
        "aligned": True,
        "scenario": scenario,
        "source": "manual",
        "node_ids": NODE_IDS,
        "traffic_scores": traffic,
        "road_condition_scores": condition,
        "road_statuses": statuses,
        "edge_policies": policies,
    }


def build_profiles():
    baseline_traffic = grid(1.0)
    baseline_condition = grid(1.0)
    active = grid("active")

    high_traffic = copy_grid(baseline_traffic)
    for i, j in ROUTE_A_EDGES:
        high_traffic[i][j] = 5.0

    poor_condition = copy_grid(baseline_condition)
    for i, j in ROUTE_A_EDGES:
        poor_condition[i][j] = 5.0

    maintenance = copy_grid(active)
    maintenance[0][1] = "maintenance"

    closed = copy_grid(active)
    closed[0][1] = "closed"

    return {
        "baseline": make_profile(
            baseline_traffic, baseline_condition, active, "baseline"
        ),
        "high_traffic": make_profile(
            high_traffic, baseline_condition, active, "high_traffic"
        ),
        "poor_condition": make_profile(
            baseline_traffic, poor_condition, active, "poor_condition"
        ),
        "maintenance": make_profile(
            baseline_traffic, baseline_condition, maintenance, "maintenance"
        ),
        "closed": make_profile(
            baseline_traffic, baseline_condition, closed, "closed"
        ),
        "unmatched": make_profile(
            grid(None), grid(None), active, "unmatched"
        ),
    }


def run_controlled_experiments():
    profiles = build_profiles()
    results = {}
    for name, profile in profiles.items():
        results[name] = optimize_routes(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            road_matrix=OSRM_MATRIX,
            road_profiles=profile,
        )
    results["distance_only"] = optimize_routes(
        deliveries=DELIVERIES,
        vehicles=VEHICLES,
        road_matrix=OSRM_MATRIX,
        road_profiles=profiles["baseline"],
        cost_mode="distance",
    )
    return results


def route(result):
    return result["routes"][0]["route"]


class TestCostScaleAudit(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.profiles = build_profiles()
        cls.weights, cls.used, _ = build_effective_weights("multifactor")
        cls.locations = create_locations(pd.DataFrame(DELIVERIES))
        cls.vehicles = pd.DataFrame(VEHICLES)

    def _base_costs(self, profile):
        resolved = resolve_road_profiles(profile, NODE_IDS)
        matrices, _, _ = create_factor_matrices(
            self.locations,
            self.vehicles,
            road_matrix=OSRM_MATRIX,
            road_profiles=profile,
            resolved_profiles=resolved,
        )
        costs = []
        for i in range(3):
            for j in range(3):
                if i == j:
                    continue
                costs.append(
                    calculate_route_cost(
                        distance=matrices["distance"][i][j],
                        travel_time=matrices["travel_time"][i][j],
                        traffic=matrices["traffic"][i][j],
                        fuel_cost=matrices["fuel_cost"][i][j],
                        weather=matrices["weather"][i][j],
                        road_condition=matrices["road_condition"][i][j],
                        weights=self.weights,
                    )
                )
        return matrices, costs

    def test_composite_cost_range_before_scaling(self):
        all_costs = []
        for profile in self.profiles.values():
            _, costs = self._base_costs(profile)
            all_costs.extend(costs)

        self.assertGreater(min(all_costs), 0.0)
        self.assertLess(max(all_costs), 1.0)
        # The measured fixture spans a meaningful fraction of the 0-1 composite.
        self.assertGreater(max(all_costs) - min(all_costs), 0.15)

    def test_maintenance_penalty_is_proportional_to_scaled_cost(self):
        matrices, _ = self._base_costs(self.profiles["baseline"])
        base = create_multifactor_cost_matrix(matrices, weights=self.weights)
        resolved = resolve_road_profiles(self.profiles["maintenance"], NODE_IDS)
        maintained = [row[:] for row in base]
        apply_road_status_policy(maintained, resolved)

        scaled_cost = base[0][1]
        expected_penalty = max(1, int(round(scaled_cost * MAINTENANCE_PENALTY_RATE)))
        actual_penalty = maintained[0][1] - scaled_cost

        self.assertEqual(actual_penalty, expected_penalty)
        self.assertAlmostEqual(
            actual_penalty / scaled_cost, MAINTENANCE_PENALTY_RATE, places=2
        )
        # The floor is not being applied to the tiny 0-1 unscaled composite.
        self.assertLess(actual_penalty, COST_SCALE)

    def test_closed_penalty_dominates_scaled_edge_costs(self):
        max_scaled = 0
        for profile in self.profiles.values():
            _, costs = self._base_costs(profile)
            max_scaled = max(max_scaled, max(int(c * COST_SCALE) for c in costs))

        # CLOSED_EDGE_COST is already expressed on the scaled integer grid.
        self.assertGreater(CLOSED_EDGE_COST, max_scaled)
        self.assertGreaterEqual(CLOSED_EDGE_COST, 1_000_000_000)

    def test_integer_scaling_never_reverses_cost_order(self):
        values = sorted([0.183177, 0.183500, 0.183999, 0.206212, 0.367462])
        scaled = [int(v * COST_SCALE) for v in values]
        self.assertEqual(scaled, sorted(scaled))
        for lower, higher in zip(scaled, scaled[1:]):
            self.assertLessEqual(lower, higher)


class TestControlledImpactExperiments(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.results = run_controlled_experiments()

    def test_a_baseline_vs_high_traffic(self):
        baseline = self.results["baseline"]
        high = self.results["high_traffic"]
        self.assertEqual(route(baseline), ["DEPOT", "D1", "D2", "DEPOT"])
        self.assertEqual(route(high), ["DEPOT", "D2", "D1", "DEPOT"])
        self.assertAlmostEqual(baseline["total_cost"], 0.549, places=3)
        self.assertAlmostEqual(high["total_cost"], 0.645, places=3)
        self.assertGreater(high["total_cost"], baseline["total_cost"])
        self.assertEqual(baseline["total_distance_km"], 30.0)
        self.assertEqual(high["total_distance_km"], 34.5)
        self.assertEqual(baseline["total_travel_time_min"], 60.0)
        self.assertEqual(high["total_travel_time_min"], 69.0)
        self.assertEqual(high["road_profile_application"]["matched_edges"], 6)
        self.assertEqual(high["road_profile_application"]["fallback_edges"], 0)
        self.assertIn("traffic", high["ahp_weights_effective"])
        self.assertGreater(high["ahp_weights_effective"]["traffic"], 0.0)

    def test_b_baseline_vs_poor_road_condition(self):
        baseline = self.results["baseline"]
        poor = self.results["poor_condition"]
        self.assertEqual(route(baseline), ["DEPOT", "D1", "D2", "DEPOT"])
        self.assertEqual(route(poor), ["DEPOT", "D2", "D1", "DEPOT"])
        self.assertAlmostEqual(poor["total_cost"], 0.645, places=3)
        self.assertGreater(poor["total_cost"], baseline["total_cost"])
        self.assertEqual(poor["total_distance_km"], 34.5)
        self.assertEqual(poor["total_travel_time_min"], 69.0)
        self.assertEqual(poor["road_profile_application"]["matched_edges"], 6)
        self.assertGreater(
            poor["ahp_weights_effective"]["road_condition"], 0.0
        )

    def test_c_baseline_vs_maintenance_penalty(self):
        baseline = self.results["baseline"]
        maintenance = self.results["maintenance"]
        # The 25% penalty is real but does not justify the 4.5 km detour.
        self.assertEqual(route(maintenance), route(baseline))
        self.assertAlmostEqual(baseline["total_cost"], 0.549, places=3)
        self.assertAlmostEqual(maintenance["total_cost"], 0.595, places=3)
        self.assertGreater(maintenance["total_cost"], baseline["total_cost"])
        self.assertEqual(maintenance["total_distance_km"], 30.0)
        self.assertEqual(maintenance["total_travel_time_min"], 60.0)
        self.assertEqual(
            maintenance["road_profile_application"]["maintenance_edges"], 1
        )

    def test_d_baseline_vs_closed_corridor(self):
        baseline = self.results["baseline"]
        closed = self.results["closed"]
        self.assertEqual(route(baseline), ["DEPOT", "D1", "D2", "DEPOT"])
        self.assertEqual(route(closed), ["DEPOT", "D2", "D1", "DEPOT"])
        self.assertNotIn(
            ("DEPOT", "D1"), list(zip(route(closed), route(closed)[1:]))
        )
        self.assertAlmostEqual(closed["total_cost"], 0.645, places=3)
        self.assertEqual(closed["total_distance_km"], 34.5)
        self.assertEqual(closed["total_travel_time_min"], 69.0)
        self.assertEqual(closed["road_profile_application"]["closed_edges"], 1)

    def test_e_baseline_vs_unmatched_fallback(self):
        baseline = self.results["baseline"]
        unmatched = self.results["unmatched"]
        # Fallback raises every edge score, but the shorter route A still wins.
        self.assertEqual(route(unmatched), route(baseline))
        self.assertAlmostEqual(baseline["total_cost"], 0.549, places=3)
        self.assertAlmostEqual(unmatched["total_cost"], 0.879, places=3)
        self.assertGreater(unmatched["total_cost"], baseline["total_cost"])
        self.assertEqual(unmatched["road_profile_application"]["matched_edges"], 0)
        self.assertEqual(unmatched["road_profile_application"]["fallback_edges"], 6)
        self.assertEqual(
            unmatched["factor_matrix_sources"]["traffic"], "road_profiles"
        )

    def test_f_multifactor_vs_distance_only(self):
        multifactor = self.results["baseline"]
        distance = self.results["distance_only"]
        self.assertEqual(route(distance), route(multifactor))
        self.assertAlmostEqual(distance["total_cost"], 30.0, places=3)
        self.assertAlmostEqual(multifactor["total_cost"], 0.549, places=3)
        self.assertEqual(distance["factors_used"], ["distance"])
        self.assertEqual(list(distance["ahp_weights_effective"]), ["distance"])
        self.assertAlmostEqual(
            distance["ahp_weights_effective"]["distance"], 1.0, places=6
        )
        self.assertNotIn("traffic", distance["ahp_weights_effective"])
        self.assertNotIn("road_condition", distance["ahp_weights_effective"])
        self.assertEqual(distance["total_distance_km"], 30.0)
        self.assertEqual(distance["total_travel_time_min"], 60.0)


class TestClosedAndMaintenanceEdges(unittest.TestCase):
    def test_closed_edge_is_avoided_when_alternative_exists(self):
        profiles = build_profiles()
        result = optimize_routes(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            road_matrix=OSRM_MATRIX,
            road_profiles=profiles["closed"],
        )
        self.assertNotIn(
            ("DEPOT", "D1"), list(zip(route(result), route(result)[1:]))
        )

    def test_closed_edge_is_used_when_no_alternative_exists(self):
        deliveries = [DELIVERIES[0]]
        vehicles = [VEHICLES[0]]
        node_ids = ["DEPOT", "D1"]
        statuses = [[None, "closed"], ["closed", None]]
        profile = {
            "aligned": True,
            "scenario": "closed",
            "source": "manual",
            "node_ids": node_ids,
            "traffic_scores": [[None, 1.0], [1.0, None]],
            "road_condition_scores": [[None, 1.0], [1.0, None]],
            "road_statuses": statuses,
        }
        result = optimize_routes(
            deliveries=deliveries,
            vehicles=vehicles,
            road_matrix={
                "source": "osrm",
                "node_ids": node_ids,
                "distances_km": [[0.0, 10.0], [10.0, 0.0]],
                "durations_min": [[0.0, 20.0], [20.0, 0.0]],
            },
            cost_mode="distance",
            road_profiles=profile,
            # The default High drop penalty (1,000,000) is deliberately lower
            # than CLOSED_EDGE_COST, so a closed-only delivery is normally
            # dropped instead of driven through. Raise the drop penalty above
            # the closed cost to prove the soft block is still traversable when
            # serving the node is genuinely required.
            priority_penalties={"High": 5_000_000_000},
        )
        self.assertEqual(route(result), ["DEPOT", "D1", "DEPOT"])
        self.assertGreater(result["total_cost"], 1_000_000)
        self.assertEqual(result["road_profile_application"]["closed_edges"], 2)

    def test_inactive_edge_does_not_influence_optimization(self):
        profiles = build_profiles()
        inactive = copy_grid(profiles["baseline"]["road_statuses"])
        inactive[0][1] = "inactive"

        # Scores are supplied everywhere so any leak from the inactive edge
        # would change costs. The control profile is identical except that the
        # inactive pair is already an unmatched (null) pair.
        inactive_traffic = grid(5.0)
        inactive_condition = grid(5.0)
        control_traffic = copy_grid(inactive_traffic)
        control_condition = copy_grid(inactive_condition)
        control_traffic[0][1] = None
        control_condition[0][1] = None

        inactive_profile = make_profile(
            inactive_traffic, inactive_condition, inactive, "inactive"
        )
        fallback_profile = make_profile(
            control_traffic,
            control_condition,
            copy_grid(profiles["baseline"]["road_statuses"]),
            "fallback",
        )
        inactive_result = optimize_routes(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            road_matrix=OSRM_MATRIX,
            road_profiles=inactive_profile,
        )
        fallback_result = optimize_routes(
            deliveries=DELIVERIES,
            vehicles=VEHICLES,
            road_matrix=OSRM_MATRIX,
            road_profiles=fallback_profile,
        )
        self.assertEqual(route(inactive_result), route(fallback_result))
        self.assertEqual(inactive_result["total_cost"], fallback_result["total_cost"])
        self.assertEqual(
            inactive_result["road_profile_application"]["inactive_edges"], 1
        )


if __name__ == "__main__":
    unittest.main()
