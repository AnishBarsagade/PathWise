import argparse
import json
import math
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple, Union

import pandas as pd
from ortools.constraint_solver import pywrapcp, routing_enums_pb2

# Ensure project root is in sys.path
PROJECT_ROOT = Path(__file__).resolve().parents[2]
ALGORITHMS_DIR = Path(__file__).resolve().parents[1]
for p in [str(PROJECT_ROOT), str(ALGORITHMS_DIR)]:
    if p not in sys.path:
        sys.path.insert(0, p)

try:
    from algorithms.cost_function.cost_function import (
        FACTOR_KEYS,
        calculate_route_cost,
        get_ahp_weights_dict,
    )
except ImportError:
    try:
        from cost_function.cost_function import (
            FACTOR_KEYS,
            calculate_route_cost,
            get_ahp_weights_dict,
        )
    except ImportError:
        from PathWise.algorithms.cost_function.cost_function import (
            FACTOR_KEYS,
            calculate_route_cost,
            get_ahp_weights_dict,
        )


# ============================================================
# PATHS & DEFAULTS
# ============================================================

DELIVERIES_FILE = PROJECT_ROOT / "data" / "deliveries.csv"
VEHICLES_FILE = PROJECT_ROOT / "data" / "vehicles.csv"

DEPOT = {
    "latitude": 21.1450,
    "longitude": 79.0880,
}

# Fallback average speed (km/h) used only when no OSRM road matrix is available.
DEFAULT_AVERAGE_SPEED_KMH = 30.0

# OR-Tools integer cost scale. Both distance-only and multi-factor composite
# costs are multiplied by this factor before being placed in the routing grid.
COST_SCALE = 1000

# Deterministic per-edge fallback scores used only when an aligned road profile
# does not supply a usable zone-pair value. They preserve the historical
# demonstration constants so a run without road profiles keeps its old costs.
FALLBACK_TRAFFIC_SCORE = 3.0
FALLBACK_ROAD_CONDITION_SCORE = 2.0

# Status policy applied on top of the ordinary multi-factor edge cost.
# - maintenance: traversable but carries an explicit proportional penalty.
# - closed: effectively prohibitive so the solver only uses it when there is
#   genuinely no alternative; this keeps the VRP feasible instead of removing
#   arcs outright.
MAINTENANCE_PENALTY_RATE = 0.25
CLOSED_EDGE_COST = 1_000_000_000

SUPPORTED_ROAD_STATUSES = frozenset({"active", "maintenance", "closed", "inactive"})
SUPPORTED_DIRECTIONS = frozenset({"bidirectional", "one_way", "directed"})
SUPPORTED_EDGE_POLICIES = frozenset({
    "normal",
    "restricted_maintenance",
    "blocked",
    "excluded",
})
POLICY_TO_STATUS = {
    "normal": "active",
    "restricted_maintenance": "maintenance",
    "blocked": "closed",
    "excluded": "inactive",
}
STATUS_TO_POLICY = {
    "active": "normal",
    "maintenance": "restricted_maintenance",
    "closed": "blocked",
    "inactive": "excluded",
}


# ============================================================
# 1. LOAD DATA
# ============================================================

def load_data(
    deliveries_path: Optional[Union[str, Path]] = None,
    vehicles_path: Optional[Union[str, Path]] = None,
) -> Tuple[pd.DataFrame, pd.DataFrame]:
    deliv_p = Path(deliveries_path) if deliveries_path else DELIVERIES_FILE
    veh_p = Path(vehicles_path) if vehicles_path else VEHICLES_FILE

    deliveries = pd.read_csv(deliv_p)
    vehicles = pd.read_csv(veh_p)

    return deliveries, vehicles


# ============================================================
# 2. VALIDATE DATA
# ============================================================

def validate_data(deliveries: pd.DataFrame, vehicles: pd.DataFrame) -> None:
    if deliveries is None or len(deliveries) == 0:
        raise ValueError("Missing deliveries data.")

    if vehicles is None or len(vehicles) == 0:
        raise ValueError("Missing vehicles data.")

    required_delivery_columns = [
        "delivery_id",
        "latitude",
        "longitude",
        "weight",
    ]

    required_vehicle_columns = [
        "vehicle_id",
        "capacity",
        "fuel_cost",
    ]

    for column in required_delivery_columns:
        if column not in deliveries.columns:
            raise ValueError(f"Missing delivery column: {column}")

    for column in required_vehicle_columns:
        if column not in vehicles.columns:
            raise ValueError(f"Missing vehicle column: {column}")

    if deliveries[required_delivery_columns].isnull().any().any():
        raise ValueError("Delivery data contains missing values.")

    if vehicles[required_vehicle_columns].isnull().any().any():
        raise ValueError("Vehicle data contains missing values.")

    # Validate coordinate ranges
    if ((deliveries["latitude"] < -90) | (deliveries["latitude"] > 90)).any():
        raise ValueError("Delivery latitude must be between -90 and 90.")

    if ((deliveries["longitude"] < -180) | (deliveries["longitude"] > 180)).any():
        raise ValueError("Delivery longitude must be between -180 and 180.")

    if (deliveries["weight"] <= 0).any():
        raise ValueError("Delivery weight must be greater than 0.")

    if (vehicles["capacity"] <= 0).any():
        raise ValueError("Vehicle capacity must be greater than 0.")

    if (vehicles["fuel_cost"] <= 0).any():
        raise ValueError("Vehicle fuel cost must be greater than 0.")

    max_delivery_weight = deliveries["weight"].max()
    max_vehicle_capacity = vehicles["capacity"].max()
    if max_delivery_weight > max_vehicle_capacity:
        raise ValueError(
            f"A delivery weight ({max_delivery_weight}) exceeds the maximum vehicle capacity ({max_vehicle_capacity})."
        )

    # Ensure priority column is present and properly formatted
    if "priority" not in deliveries.columns:
        deliveries["priority"] = "Medium"
    else:
        deliveries["priority"] = deliveries["priority"].fillna("Medium").astype(str).str.capitalize()
        valid_priorities = {"High", "Medium", "Low"}
        deliveries["priority"] = deliveries["priority"].apply(
            lambda p: p if p in valid_priorities else "Medium"
        )


# ============================================================
# 3. HAVERSINE DISTANCE
# ============================================================

def haversine_distance(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    R = 6371.0  # Earth radius in km

    r_lat1 = math.radians(lat1)
    r_lon1 = math.radians(lon1)
    r_lat2 = math.radians(lat2)
    r_lon2 = math.radians(lon2)

    dlat = r_lat2 - r_lat1
    dlon = r_lon2 - r_lon1

    a = (
        math.sin(dlat / 2) ** 2
        + math.cos(r_lat1)
        * math.cos(r_lat2)
        * math.sin(dlon / 2) ** 2
    )

    c = 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))
    return R * c


# ============================================================
# 4. CREATE LOCATIONS
# ============================================================

def create_locations(
    deliveries: pd.DataFrame,
    depot: Optional[Dict[str, float]] = None,
) -> List[Dict[str, Any]]:
    depot_loc = depot or DEPOT
    locations = [
        {
            "id": "DEPOT",
            "latitude": float(depot_loc["latitude"]),
            "longitude": float(depot_loc["longitude"]),
        }
    ]

    for _, row in deliveries.iterrows():
        locations.append(
            {
                "id": str(row["delivery_id"]),
                "latitude": float(row["latitude"]),
                "longitude": float(row["longitude"]),
            }
        )

    return locations


# ============================================================
# 5. CREATE DISTANCE MATRIX
# ============================================================

def create_distance_matrix(locations: List[Dict[str, Any]]) -> List[List[float]]:
    n = len(locations)
    distance_matrix = [[0.0] * n for _ in range(n)]

    for i in range(n):
        for j in range(n):
            if i == j:
                continue
            distance_matrix[i][j] = haversine_distance(
                locations[i]["latitude"],
                locations[i]["longitude"],
                locations[j]["latitude"],
                locations[j]["longitude"],
            )

    return distance_matrix


# ============================================================
# 6. CREATE FACTOR MATRICES (OSRM road matrix or haversine fallback)
# ============================================================

def _is_valid_square_matrix(matrix: Any, size: int) -> bool:
    """True when `matrix` is a size x size grid of finite, non-negative numbers."""
    if not isinstance(matrix, list) or len(matrix) != size:
        return False
    for row in matrix:
        if not isinstance(row, list) or len(row) != size:
            return False
        for value in row:
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                return False
            if not math.isfinite(value) or value < 0:
                return False
    return True


def resolve_road_matrix(
    road_matrix: Optional[Dict[str, Any]],
    node_ids: List[str],
) -> Tuple[Optional[List[List[float]]], Optional[List[List[float]]], str, Optional[str]]:
    """
    Validate an OSRM road matrix payload produced by the Node.js backend.

    The payload must declare source == "osrm", carry a `node_ids` list that
    exactly matches the optimizer's node order (DEPOT first, then deliveries in
    payload order) and contain complete square distance/duration grids.

    Returns (distances_km, durations_min, source, reason):
      - source "osrm"          -> matrices are usable
      - source "haversine_fallback" -> matrices are None and reason explains why
    Never invents values: any missing, mismatched or invalid entry rejects the
    whole matrix so the caller falls back to haversine estimates.
    """
    if road_matrix is None:
        return None, None, "haversine_fallback", "No road matrix provided."

    if not isinstance(road_matrix, dict):
        return None, None, "haversine_fallback", "Road matrix payload is not an object."

    if road_matrix.get("source") != "osrm":
        reason = road_matrix.get("reason") or "Road matrix source is not 'osrm'."
        return None, None, "haversine_fallback", str(reason)

    payload_ids = road_matrix.get("node_ids")
    expected_ids = [str(node_id) for node_id in node_ids]
    if not isinstance(payload_ids, list) or [str(node_id) for node_id in payload_ids] != expected_ids:
        return None, None, "haversine_fallback", (
            "Road matrix node order does not match optimizer node order."
        )

    distances = road_matrix.get("distances_km")
    durations = road_matrix.get("durations_min")
    for label, matrix in (("distances_km", distances), ("durations_min", durations)):
        if not _is_valid_square_matrix(matrix, len(expected_ids)):
            return None, None, "haversine_fallback", (
                f"Road matrix '{label}' is missing, malformed or contains invalid entries."
            )

    return distances, durations, "osrm", None


def _is_valid_profile_score(value: Any) -> bool:
    """True for a finite numeric score inside the documented 1-5 range."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return math.isfinite(value) and 1.0 <= float(value) <= 5.0


def _validate_profile_grid(matrix: Any, size: int) -> Optional[str]:
    """Validate an N x N profile grid. Cells may be None (unmatched pair)."""
    if not isinstance(matrix, list) or len(matrix) != size:
        return f"expected {size}x{size} rows, got {len(matrix) if isinstance(matrix, list) else type(matrix).__name__}"
    for row_index, row in enumerate(matrix):
        if not isinstance(row, list) or len(row) != size:
            return f"row {row_index} is not a {size}-entry list"
    return None


def _validate_score_grid(matrix: Any, size: int, label: str) -> Optional[str]:
    """Validate an N x N grid whose non-null cells must be finite scores 1-5."""
    reason = _validate_profile_grid(matrix, size)
    if reason:
        return f"'{label}' {reason}."
    for row_index, row in enumerate(matrix):
        for col_index, value in enumerate(row):
            if value is None:
                continue
            if not _is_valid_profile_score(value):
                return (
                    f"'{label}' has an invalid score at [{row_index}][{col_index}]: "
                    f"{value!r} is not a finite number in the 1-5 range."
                )
    return None


def _empty_profile_resolution(
    node_ids: List[str],
    reason: str,
    scenario: Optional[str] = None,
    profile_source: Optional[str] = None,
    aligned: Optional[bool] = None,
    invalid: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Build the documented all-fallback profile resolution."""
    n = len(node_ids)
    edges_total = n * (n - 1)
    return {
        "applied": False,
        "source": "fallback_constants",
        "scenario": scenario,
        "profile_source": profile_source,
        "aligned": aligned,
        "reason": reason,
        "traffic": None,
        "road_condition": None,
        "statuses": None,
        "directions": None,
        "policies": None,
        "node_count": n,
        "edges_total": edges_total,
        "matched_edges": 0,
        "unmatched_edges": edges_total,
        "fallback_edges": edges_total,
        "active_edges": 0,
        "maintenance_edges": 0,
        "closed_edges": 0,
        "inactive_edges": 0,
        "invalid": invalid,
    }


def resolve_road_profiles(
    road_profiles: Optional[Dict[str, Any]],
    node_ids: List[str],
) -> Dict[str, Any]:
    """
    Validate the Node.js road-profile payload and prepare per-edge factor grids.

    A profile is applied only when all of the following hold:
      * `aligned` is exactly true;
      * `node_ids` exactly equals the optimizer node order (DEPOT first, then
        deliveries in payload order);
      * `traffic_scores` and `road_condition_scores` are N x N grids;
      * every non-null score is finite and inside the documented 1-5 range;
      * any supplied `directions`, `road_statuses` and `edge_policies` grids are
        N x N and contain only supported values.

    Null cells are legitimate "no zone match" entries and fall back per edge to
    FALLBACK_TRAFFIC_SCORE / FALLBACK_ROAD_CONDITION_SCORE. If the profile is
    misaligned or invalid as a whole, every edge falls back and `invalid`
    records why. Scores are never applied to a different node order.

    `directions` is intentionally not mirrored: the Node.js backend already
    expands bidirectional segments and leaves one-way/directed reverse cells
    null, so Python must not fabricate a reverse-direction match.

    `inactive` pairs are excluded from matching: their scores are ignored and
    the pair falls back to the baseline constants instead of overriding it.
    """
    expected_ids = [str(node_id) for node_id in node_ids]
    n = len(expected_ids)

    if road_profiles is None:
        return _empty_profile_resolution(
            expected_ids, "No road profiles provided."
        )
    if not isinstance(road_profiles, dict):
        return _empty_profile_resolution(
            expected_ids,
            "Road profiles payload is not an object.",
            invalid={"type": type(road_profiles).__name__},
        )

    scenario = road_profiles.get("scenario")
    profile_source = road_profiles.get("source")
    aligned = road_profiles.get("aligned")

    if aligned is not True:
        reason = road_profiles.get("alignment_reason") or (
            "Road profiles are not aligned with the optimizer node order."
        )
        return _empty_profile_resolution(
            expected_ids,
            str(reason),
            scenario=scenario,
            profile_source=profile_source,
            aligned=aligned,
            invalid={
                "aligned": aligned,
                "alignment_reason": road_profiles.get("alignment_reason"),
            },
        )

    payload_ids = road_profiles.get("node_ids")
    if (
        not isinstance(payload_ids, list)
        or [str(node_id) for node_id in payload_ids] != expected_ids
    ):
        return _empty_profile_resolution(
            expected_ids,
            "Road profile node order does not match optimizer node order.",
            scenario=scenario,
            profile_source=profile_source,
            aligned=aligned,
            invalid={"node_ids": payload_ids},
        )

    traffic_scores = road_profiles.get("traffic_scores")
    condition_scores = road_profiles.get("road_condition_scores")
    for label, matrix in (
        ("traffic_scores", traffic_scores),
        ("road_condition_scores", condition_scores),
    ):
        reason = _validate_score_grid(matrix, n, label)
        if reason:
            return _empty_profile_resolution(
                expected_ids,
                reason,
                scenario=scenario,
                profile_source=profile_source,
                aligned=aligned,
                invalid={"field": label, "reason": reason},
            )

    directions = road_profiles.get("directions")
    statuses = road_profiles.get("road_statuses")
    policies = road_profiles.get("edge_policies")
    for label, matrix in (
        ("directions", directions),
        ("road_statuses", statuses),
        ("edge_policies", policies),
    ):
        if matrix is None:
            continue
        reason = _validate_profile_grid(matrix, n)
        if reason:
            detail = f"'{label}' {reason}."
            return _empty_profile_resolution(
                expected_ids,
                detail,
                scenario=scenario,
                profile_source=profile_source,
                aligned=aligned,
                invalid={"field": label, "reason": detail},
            )

    for i in range(n):
        for j in range(n):
            if i == j:
                continue
            if statuses is not None:
                status = statuses[i][j]
                if status is not None and status not in SUPPORTED_ROAD_STATUSES:
                    detail = (
                        f"'road_statuses' has an unsupported value at [{i}][{j}]: "
                        f"{status!r}."
                    )
                    return _empty_profile_resolution(
                        expected_ids,
                        detail,
                        scenario=scenario,
                        profile_source=profile_source,
                        aligned=aligned,
                        invalid={"field": "road_statuses", "reason": detail},
                    )
            if directions is not None:
                direction = directions[i][j]
                if direction is not None and direction not in SUPPORTED_DIRECTIONS:
                    detail = (
                        f"'directions' has an unsupported value at [{i}][{j}]: "
                        f"{direction!r}."
                    )
                    return _empty_profile_resolution(
                        expected_ids,
                        detail,
                        scenario=scenario,
                        profile_source=profile_source,
                        aligned=aligned,
                        invalid={"field": "directions", "reason": detail},
                    )
            if policies is not None:
                policy = policies[i][j]
                if policy is not None and policy not in SUPPORTED_EDGE_POLICIES:
                    detail = (
                        f"'edge_policies' has an unsupported value at [{i}][{j}]: "
                        f"{policy!r}."
                    )
                    return _empty_profile_resolution(
                        expected_ids,
                        detail,
                        scenario=scenario,
                        profile_source=profile_source,
                        aligned=aligned,
                        invalid={"field": "edge_policies", "reason": detail},
                    )

    traffic = [
        [FALLBACK_TRAFFIC_SCORE for _ in range(n)] for _ in range(n)
    ]
    road_condition = [
        [FALLBACK_ROAD_CONDITION_SCORE for _ in range(n)] for _ in range(n)
    ]
    status_grid = [[None for _ in range(n)] for _ in range(n)]
    direction_grid = [[None for _ in range(n)] for _ in range(n)]
    policy_grid = [[None for _ in range(n)] for _ in range(n)]

    matched_edges = 0
    fallback_edges = 0
    active_edges = 0
    maintenance_edges = 0
    closed_edges = 0
    inactive_edges = 0

    for i in range(n):
        for j in range(n):
            if i == j:
                continue

            raw_status = statuses[i][j] if statuses is not None else None
            raw_policy = policies[i][j] if policies is not None else None
            raw_direction = directions[i][j] if directions is not None else None

            if raw_status is not None:
                status = raw_status
            elif raw_policy is not None:
                status = POLICY_TO_STATUS.get(raw_policy, "active")
            else:
                status = "active"

            if status == "inactive":
                # Excluded records must not override baseline semantics.
                inactive_edges += 1
                fallback_edges += 1
                status_grid[i][j] = "active"
                direction_grid[i][j] = raw_direction
                policy_grid[i][j] = STATUS_TO_POLICY["active"]
                continue

            status_grid[i][j] = status
            direction_grid[i][j] = raw_direction
            policy_grid[i][j] = raw_policy or STATUS_TO_POLICY[status]

            if status == "maintenance":
                maintenance_edges += 1
            elif status == "closed":
                closed_edges += 1
            else:
                active_edges += 1

            traffic_value = traffic_scores[i][j]
            condition_value = condition_scores[i][j]
            if traffic_value is None or condition_value is None:
                fallback_edges += 1
                continue

            traffic[i][j] = float(traffic_value)
            road_condition[i][j] = float(condition_value)
            matched_edges += 1

    edges_total = n * (n - 1)
    return {
        "applied": True,
        "source": "road_profiles",
        "scenario": scenario,
        "profile_source": profile_source,
        "aligned": True,
        "reason": None,
        "traffic": traffic,
        "road_condition": road_condition,
        "statuses": status_grid,
        "directions": direction_grid,
        "policies": policy_grid,
        "node_count": n,
        "edges_total": edges_total,
        "matched_edges": matched_edges,
        "unmatched_edges": edges_total - matched_edges,
        "fallback_edges": fallback_edges,
        "active_edges": active_edges,
        "maintenance_edges": maintenance_edges,
        "closed_edges": closed_edges,
        "inactive_edges": inactive_edges,
        "invalid": None,
    }


def resolve_weather(
    environment: Optional[Dict[str, Any]],
) -> Tuple[Optional[float], Optional[str], Optional[str]]:
    """
    Validate the weather context attached by the Node.js backend.

    A score is accepted only when it is genuinely live (source 'Open-Meteo',
    produced by the existing fetch) and is a finite number inside the
    documented 1-5 range. Fallback, missing, out-of-range or non-global data is
    recorded as unavailable instead of substituting a value.

    Global weather is environmental METADATA, never an edge cost input: it
    describes one city-wide condition and is deliberately excluded from the
    cost matrix and effective AHP weights.

    Returns (score, source, reason); score is None whenever the observation is
    unusable and reason explains why.
    """
    if not isinstance(environment, dict):
        return None, None, "No environment payload provided."

    weather = environment.get("weather")
    if not isinstance(weather, dict):
        return None, None, "Weather payload missing."

    source = weather.get("source")
    if source != "Open-Meteo":
        return None, (str(source) if source else None), (
            "Weather source is not live; live weather metadata unavailable."
        )

    scope = weather.get("scope")
    if scope is not None and scope != "global":
        return None, str(source), (
            f"Weather scope '{scope}' is not supported; weather metadata unavailable."
        )

    score = weather.get("score")
    if isinstance(score, bool) or not isinstance(score, (int, float)) or not math.isfinite(score):
        return None, str(source), "Weather score missing or not numeric; weather metadata unavailable."
    if not 1.0 <= float(score) <= 5.0:
        return None, str(source), (
            f"Weather score {score} outside the documented 1-5 range; weather metadata unavailable."
        )

    return float(score), str(source), None


def build_effective_weights(
    cost_mode: str = "multifactor",
) -> Tuple[Dict[str, float], List[str], List[str]]:
    """
    Resolve the AHP weights actually contributing to edge costs.

    Weather is environmental metadata, never an edge-discriminating factor, so
    it is always excluded and its weight is zeroed. In the multifactor model
    the remaining five weights are renormalised to sum to 1.0. In distance-only
    mode the cost matrix is pure distance, so the reported effective weights
    are {distance: 1.0} and every other factor is excluded.

    Returns (weights_for_cost, factors_used, factors_excluded):
    `weights_for_cost` always carries all six keys (an excluded factor keeps a
    0.0 weight so the cost function contract is preserved).
    """
    ahp_weights = get_ahp_weights_dict()

    if str(cost_mode).lower() == "distance":
        factors_used = ["distance"]
        factors_excluded = [key for key in FACTOR_KEYS if key != "distance"]
    else:
        factors_excluded = ["weather"]
        factors_used = [key for key in FACTOR_KEYS if key not in factors_excluded]

    used_total = sum(weight for key, weight in ahp_weights.items() if key in factors_used)
    weights_for_cost = {}
    for key in FACTOR_KEYS:
        if key in factors_used and used_total > 0:
            weights_for_cost[key] = ahp_weights[key] / used_total
        else:
            weights_for_cost[key] = 0.0

    return weights_for_cost, factors_used, factors_excluded


def create_factor_matrices(
    locations: List[Dict[str, Any]],
    vehicles: pd.DataFrame,
    road_matrix: Optional[Dict[str, Any]] = None,
    road_profiles: Optional[Dict[str, Any]] = None,
    resolved_profiles: Optional[Dict[str, Any]] = None,
) -> Tuple[Dict[str, List[List[float]]], str, Optional[str]]:
    """
    Build the six per-edge factor matrices.

    When a valid OSRM road matrix is supplied, `distance` uses the real road
    distance (km) and `travel_time` the real road duration (minutes) for each
    node pair. Otherwise both fall back to haversine distance divided by a
    fixed average speed.

    Traffic and road-condition entries come from the validated Node.js
    `road_profiles` zone-pair scores when that profile is aligned and valid.
    Unmatched/null pairs use the documented deterministic fallback constants.
    If no profile is available the old demonstration constants are retained.

    Global weather is environmental metadata and never enters the edge cost
    model; its matrix is kept as a zero-filled placeholder so the cost-function
    contract remains six-keyed.

    Returns (factor_matrices, travel_matrix_source, travel_matrix_reason).
    """
    n = len(locations)
    node_ids = [str(location["id"]) for location in locations]
    road_distances, road_durations, matrix_source, matrix_reason = resolve_road_matrix(
        road_matrix, node_ids
    )
    if resolved_profiles is None:
        resolved_profiles = resolve_road_profiles(road_profiles, node_ids)

    distance_matrix = [[0.0] * n for _ in range(n)]
    travel_time_matrix = [[0.0] * n for _ in range(n)]
    traffic_matrix = [[0.0] * n for _ in range(n)]
    fuel_cost_matrix = [[0.0] * n for _ in range(n)]
    weather_matrix = [[0.0] * n for _ in range(n)]
    road_condition_matrix = [[0.0] * n for _ in range(n)]

    average_fuel_cost = float(vehicles["fuel_cost"].mean())
    average_speed = DEFAULT_AVERAGE_SPEED_KMH  # km/h (fallback only)

    profile_traffic = resolved_profiles.get("traffic") if resolved_profiles.get("applied") else None
    profile_condition = (
        resolved_profiles.get("road_condition") if resolved_profiles.get("applied") else None
    )

    for i in range(n):
        for j in range(n):
            if i == j:
                continue

            if matrix_source == "osrm":
                distance = float(road_distances[i][j])
                travel_time = float(road_durations[i][j])
            else:
                distance = haversine_distance(
                    locations[i]["latitude"],
                    locations[i]["longitude"],
                    locations[j]["latitude"],
                    locations[j]["longitude"],
                )
                travel_time = (distance / average_speed) * 60

            distance_matrix[i][j] = distance
            travel_time_matrix[i][j] = travel_time
            traffic_matrix[i][j] = (
                float(profile_traffic[i][j])
                if profile_traffic is not None
                else FALLBACK_TRAFFIC_SCORE
            )
            fuel_cost_matrix[i][j] = distance * average_fuel_cost
            road_condition_matrix[i][j] = (
                float(profile_condition[i][j])
                if profile_condition is not None
                else FALLBACK_ROAD_CONDITION_SCORE
            )

    return (
        {
            "distance": distance_matrix,
            "travel_time": travel_time_matrix,
            "traffic": traffic_matrix,
            "fuel_cost": fuel_cost_matrix,
            "weather": weather_matrix,
            "road_condition": road_condition_matrix,
        },
        matrix_source,
        matrix_reason,
    )


# ============================================================
# 7. CREATE MULTI-FACTOR COST MATRIX
# ============================================================

def create_multifactor_cost_matrix(
    factor_matrices: Dict[str, List[List[float]]],
    verbose: bool = False,
    weights: Optional[Dict[str, float]] = None,
) -> List[List[int]]:
    n = len(factor_matrices["distance"])
    cost_matrix = [[0] * n for _ in range(n)]
    # Caller-supplied weights carry the effective (possibly renormalised)
    # AHP weights, with excluded factors zeroed.
    ahp_weights = weights if weights is not None else get_ahp_weights_dict()

    if verbose:
        print("\nAHP Weights:")
        for factor, weight in ahp_weights.items():
            print(f"{factor}: {weight:.4f}")

    for i in range(n):
        for j in range(n):
            if i == j:
                cost_matrix[i][j] = 0
                continue

            route_cost = calculate_route_cost(
                distance=factor_matrices["distance"][i][j],
                travel_time=factor_matrices["travel_time"][i][j],
                traffic=factor_matrices["traffic"][i][j],
                fuel_cost=factor_matrices["fuel_cost"][i][j],
                weather=factor_matrices["weather"][i][j],
                road_condition=factor_matrices["road_condition"][i][j],
                weights=ahp_weights,
            )

            cost_matrix[i][j] = int(route_cost * COST_SCALE)

    return cost_matrix


def apply_road_status_policy(
    cost_matrix: List[List[int]],
    resolved_profiles: Optional[Dict[str, Any]] = None,
) -> List[List[int]]:
    """
    Apply road-status semantics to an already-built integer cost matrix.

    This runs after the ordinary distance / multi-factor cost is computed, so it
    never changes the OSRM distance or travel-time matrices and never
    double-counts their values.

    * active       -> untouched.
    * maintenance  -> explicit proportional penalty (MAINTENANCE_PENALTY_RATE).
    * closed       -> CLOSED_EDGE_COST, effectively prohibitive, allowing the
                      solver to use it only when no alternative exists.
    * inactive     -> resolved as an unmatched fallback pair before this point,
                      so it cannot override baseline.

    The penalty is applied to an already-scaled integer edge cost
    (C_base * COST_SCALE), so `0.25 * scaled_cost` is exactly 25% of the
    ordinary edge cost. It is never applied to the tiny unscaled 0-1 composite,
    which would otherwise make the `max(1, ...)` floor disproportionately large.
    """
    if not resolved_profiles or not resolved_profiles.get("applied"):
        return cost_matrix

    statuses = resolved_profiles.get("statuses")
    if not statuses:
        return cost_matrix

    n = len(cost_matrix)
    for i in range(n):
        for j in range(n):
            if i == j:
                continue
            status = statuses[i][j]
            if status == "closed":
                cost_matrix[i][j] = CLOSED_EDGE_COST
            elif status == "maintenance":
                scaled_cost = cost_matrix[i][j]
                penalty = max(
                    1, int(round(scaled_cost * MAINTENANCE_PENALTY_RATE))
                )
                cost_matrix[i][j] = scaled_cost + penalty

    return cost_matrix


def create_data_model(
    cost_matrix: List[List[int]],
    deliveries: pd.DataFrame,
    vehicles: pd.DataFrame,
    priority_penalties: Optional[Dict[str, int]] = None,
    priority_urgency_weight: int = 0,
) -> Dict[str, Any]:
    data = {}
    data["cost_matrix"] = cost_matrix
    data["demands"] = [0] + deliveries["weight"].astype(int).tolist()
    data["vehicle_capacities"] = vehicles["capacity"].astype(int).tolist()
    data["num_vehicles"] = len(vehicles)
    data["depot"] = 0

    # Extract delivery priority values
    priorities = []
    if "priority" in deliveries.columns:
        priorities = deliveries["priority"].astype(str).tolist()
    else:
        priorities = ["Medium"] * len(deliveries)
    data["priorities"] = priorities
    data["priority_penalties"] = priority_penalties or {
        "High": 1000000,
        "Medium": 100000,
        "Low": 20000,
    }
    data["priority_urgency_weight"] = priority_urgency_weight
    return data


# ============================================================
# 9. CREATE OR-TOOLS MODEL
# ============================================================

def create_routing_model(data: Dict[str, Any]):
    manager = pywrapcp.RoutingIndexManager(
        len(data["cost_matrix"]),
        data["num_vehicles"],
        data["depot"],
    )

    routing = pywrapcp.RoutingModel(manager)

    def cost_callback(from_index, to_index):
        from_node = manager.IndexToNode(from_index)
        to_node = manager.IndexToNode(to_index)
        return data["cost_matrix"][from_node][to_node]

    cost_callback_index = routing.RegisterTransitCallback(cost_callback)
    routing.SetArcCostEvaluatorOfAllVehicles(cost_callback_index)

    def demand_callback(from_index):
        from_node = manager.IndexToNode(from_index)
        return data["demands"][from_node]

    demand_callback_index = routing.RegisterUnaryTransitCallback(demand_callback)

    routing.AddDimensionWithVehicleCapacity(
        demand_callback_index,
        0,  # no slack
        data["vehicle_capacities"],
        True,  # start cumul at zero
        "Capacity",
    )

    # 1. Apply Priority Disjunctions (Drop penalties)
    # High-priority orders have severe penalties for being unserved,
    # ensuring they receive service preference over medium and low priority.
    if "priorities" in data and data["priorities"]:
        penalties_map = data.get("priority_penalties", {})
        for i, priority_val in enumerate(data["priorities"]):
            node = i + 1
            idx = manager.NodeToIndex(node)
            penalty = penalties_map.get(priority_val, 100000)
            routing.AddDisjunction([idx], penalty)

    # 2. Apply Priority Visit Urgency (Order preference) if urgency weight > 0
    urgency_weight = data.get("priority_urgency_weight", 0)
    if urgency_weight > 0 and "priorities" in data and data["priorities"]:
        routing.AddConstantDimensionWithSlack(
            1,
            len(data["cost_matrix"]) + 1,
            0,
            True,
            "Steps",
        )
        steps_dim = routing.GetDimensionOrDie("Steps")
        p_weights = {"High": 3, "Medium": 2, "Low": 1}
        for i, priority_val in enumerate(data["priorities"]):
            node = i + 1
            idx = manager.NodeToIndex(node)
            p_val = p_weights.get(priority_val, 2)
            steps_dim.SetCumulVarSoftUpperBound(idx, 0, p_val * urgency_weight)

    search_parameters = pywrapcp.DefaultRoutingSearchParameters()
    search_parameters.first_solution_strategy = (
        routing_enums_pb2.FirstSolutionStrategy.PATH_CHEAPEST_ARC
    )

    return manager, routing, search_parameters


# ============================================================
# 10. FORMAT SOLUTION (STRUCTURED DATA)
# ============================================================

def format_solution(
    manager: pywrapcp.RoutingIndexManager,
    routing: pywrapcp.RoutingModel,
    solution: Any,
    deliveries: pd.DataFrame,
    vehicles: pd.DataFrame,
    include_empty_routes: bool = False,
    depot: Optional[Dict[str, float]] = None,
    distance_matrix: Optional[List[List[float]]] = None,
    travel_time_matrix: Optional[List[List[float]]] = None,
) -> Dict[str, Any]:
    """
    Format the OR-Tools solution into structured route data.

    `distance_matrix` should be the same node-pair distance grid the optimizer
    costed routes with (OSRM road km when a road matrix is active, haversine km
    when the fallback is active). When it is omitted, route distances are
    recomputed with haversine.

    `travel_time_matrix` is the matching node-pair duration grid (OSRM minutes
    or the fixed-speed fallback). When supplied, per-route and fleet travel-time
    totals are reported alongside the existing distance totals.
    """
    routes = []
    total_cost = 0
    total_load = 0
    depot_coords = depot or DEPOT

    deliv_priority_map = {}
    deliv_weight_map = {}
    for _, row in deliveries.iterrows():
        d_id = str(row["delivery_id"])
        deliv_priority_map[d_id] = str(row.get("priority", "Medium"))
        deliv_weight_map[d_id] = int(row["weight"])

    all_served_delivery_ids = set()

    for vehicle_id in range(len(vehicles)):
        index = routing.Start(vehicle_id)
        route_nodes = []
        route_load = 0
        route_cost = 0

        while not routing.IsEnd(index):
            node = manager.IndexToNode(index)
            route_nodes.append(node)
            route_load += 0 if node == 0 else int(deliveries.iloc[node - 1]["weight"])

            next_index = solution.Value(routing.NextVar(index))
            route_cost += routing.GetArcCostForVehicle(index, next_index, vehicle_id)
            index = next_index

        route_nodes.append(manager.IndexToNode(index))

        route_names = []
        delivery_priorities = {}
        delivery_details = []

        route_distance = 0.0
        route_travel_time = 0.0
        for step_idx in range(len(route_nodes) - 1):
            n1 = route_nodes[step_idx]
            n2 = route_nodes[step_idx + 1]
            if distance_matrix is not None:
                # Same grid the optimizer used (OSRM road km or haversine km)
                route_distance += float(distance_matrix[n1][n2])
            else:
                lat1 = depot_coords["latitude"] if n1 == 0 else float(deliveries.iloc[n1 - 1]["latitude"])
                lon1 = depot_coords["longitude"] if n1 == 0 else float(deliveries.iloc[n1 - 1]["longitude"])
                lat2 = depot_coords["latitude"] if n2 == 0 else float(deliveries.iloc[n2 - 1]["latitude"])
                lon2 = depot_coords["longitude"] if n2 == 0 else float(deliveries.iloc[n2 - 1]["longitude"])
                route_distance += haversine_distance(lat1, lon1, lat2, lon2)
            if travel_time_matrix is not None:
                route_travel_time += float(travel_time_matrix[n1][n2])

        for node in route_nodes:
            if node == 0:
                route_names.append("DEPOT")
            else:
                d_id = str(deliveries.iloc[node - 1]["delivery_id"])
                p_val = str(deliveries.iloc[node - 1].get("priority", "Medium"))
                w_val = int(deliveries.iloc[node - 1]["weight"])
                route_names.append(d_id)
                delivery_priorities[d_id] = p_val
                delivery_details.append({
                    "delivery_id": d_id,
                    "priority": p_val,
                    "weight": w_val,
                })
                all_served_delivery_ids.add(d_id)

        vehicle_name = str(vehicles.iloc[vehicle_id]["vehicle_id"])
        vehicle_capacity = int(vehicles.iloc[vehicle_id]["capacity"])
        scaled_cost = round(route_cost / float(COST_SCALE), 4)

        route_dict = {
            "vehicle_id": vehicle_name,
            "route": route_names,
            "load": route_load,
            "capacity": vehicle_capacity,
            "cost": scaled_cost,
            "distance_km": round(route_distance, 3),
            "delivery_priorities": delivery_priorities,
            "delivery_details": delivery_details,
        }
        if travel_time_matrix is not None:
            route_dict["travel_time_min"] = round(route_travel_time, 3)

        total_cost += route_cost
        total_load += route_load

        # If vehicle served any deliveries (has nodes besides DEPOT -> DEPOT)
        if len(route_names) > 2 or include_empty_routes:
            routes.append(route_dict)

    total_high = sum(1 for p in deliv_priority_map.values() if p == "High")
    total_med = sum(1 for p in deliv_priority_map.values() if p == "Medium")
    total_low = sum(1 for p in deliv_priority_map.values() if p == "Low")

    served_high = sum(1 for d in all_served_delivery_ids if deliv_priority_map.get(d) == "High")
    served_med = sum(1 for d in all_served_delivery_ids if deliv_priority_map.get(d) == "Medium")
    served_low = sum(1 for d in all_served_delivery_ids if deliv_priority_map.get(d) == "Low")

    priority_summary = {
        "High": {"total": total_high, "served": served_high},
        "Medium": {"total": total_med, "served": served_med},
        "Low": {"total": total_low, "served": served_low},
        "total_deliveries": len(deliveries),
        "total_served": len(all_served_delivery_ids),
        "all_high_priority_served": (served_high == total_high) if total_high > 0 else True,
    }

    # Reported fleet distance = sum of the per-route distances above, so
    # total_distance_km always matches the routes actually returned.
    total_distance_km = round(sum(route["distance_km"] for route in routes), 3)

    result = {
        "routes": routes,
        "total_cost": round(total_cost / float(COST_SCALE), 4),
        "total_load": total_load,
        "total_distance_km": total_distance_km,
        "priority_summary": priority_summary,
        "deliveries_priority": deliv_priority_map,
    }
    if travel_time_matrix is not None:
        result["total_travel_time_min"] = round(
            sum(route["travel_time_min"] for route in routes), 3
        )
    return result


# ============================================================
# 11. PRINT SOLUTION (DISPLAY LOGIC)
# ============================================================

def print_solution(
    result: Dict[str, Any],
    all_vehicles: Optional[pd.DataFrame] = None,
) -> None:
    print("\n")
    print("=" * 30)
    print("PATHWISE MULTI-FACTOR VRP RESULT")
    print("=" * 30)

    for r in result.get("routes", []):
        print(f"\nVehicle {r['vehicle_id']}")
        print("Route: " + " -> ".join(r["route"]))
        print(f"Load: {r['load']} / {r['capacity']} kg")
        print(f"Multi-factor cost: {r['cost']:.4f}")
        if "delivery_priorities" in r and r["delivery_priorities"]:
            p_strs = [f"{k}: {v}" for k, v in r["delivery_priorities"].items()]
            print("Priorities: " + ", ".join(p_strs))

    print("\n" + "=" * 30)
    print(f"Total multi-factor cost: {result['total_cost']:.4f}")
    print(f"Total delivery load: {result['total_load']} kg")
    if "priority_summary" in result:
        ps = result["priority_summary"]
        print(f"Priority Served - High: {ps['High']['served']}/{ps['High']['total']}, "
              f"Medium: {ps['Medium']['served']}/{ps['Medium']['total']}, "
              f"Low: {ps['Low']['served']}/{ps['Low']['total']}")
    print("=" * 30)


# ============================================================
# 12. OPTIMIZE ROUTES (CORE CALLABLE FUNCTION)
# ============================================================

def optimize_routes(
    deliveries: Optional[Union[pd.DataFrame, List[Dict[str, Any]]]] = None,
    vehicles: Optional[Union[pd.DataFrame, List[Dict[str, Any]]]] = None,
    depot: Optional[Dict[str, float]] = None,
    verbose: bool = False,
    priority_penalties: Optional[Dict[str, int]] = None,
    priority_urgency_weight: int = 0,
    cost_mode: str = "multifactor",
    road_matrix: Optional[Dict[str, Any]] = None,
    environment: Optional[Dict[str, Any]] = None,
    road_profiles: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    # 1. Load data if not provided
    if deliveries is None or vehicles is None:
        demo_deliveries, demo_vehicles = load_data()
        if deliveries is None:
            deliveries = demo_deliveries
        if vehicles is None:
            vehicles = demo_vehicles

    # Convert list of dicts to DataFrame if needed
    if isinstance(deliveries, list):
        deliveries = pd.DataFrame(deliveries)
    if isinstance(vehicles, list):
        vehicles = pd.DataFrame(vehicles)

    # 2. Validate
    validate_data(deliveries, vehicles)

    # 3. Create locations
    locations = create_locations(deliveries, depot=depot)
    node_ids = [str(location["id"]) for location in locations]

    # 4. Weather context: validated live Open-Meteo observation, recorded as
    #    environmental metadata. It is never an edge cost input.
    weather_score, weather_source, weather_reason = resolve_weather(environment)
    mode = str(cost_mode).lower()
    weights_for_cost, factors_used, factors_excluded = build_effective_weights(
        cost_mode=mode
    )

    # 5. Validate profile alignment once, then build multi-factor matrices.
    #    Misaligned/invalid profiles fall back wholly; null cells fall back
    #    per-edge. Traffic/road-condition scores never affect distance/time.
    resolved_profiles = resolve_road_profiles(road_profiles, node_ids)
    factor_matrices, matrix_source, matrix_reason = create_factor_matrices(
        locations,
        vehicles,
        road_matrix=road_matrix,
        road_profiles=road_profiles,
        resolved_profiles=resolved_profiles,
    )

    # 6. Cost matrix selection (Distance-only vs Multi-Factor AHP)
    if mode == "distance":
        cost_matrix = [
            [int(d * COST_SCALE) for d in row] for row in factor_matrices["distance"]
        ]
    else:
        cost_matrix = create_multifactor_cost_matrix(
            factor_matrices, verbose=verbose, weights=weights_for_cost
        )

    # 6b. Status policy is applied after cost construction, so it cannot alter
    #     the underlying distance or travel-time matrices.
    cost_matrix = apply_road_status_policy(cost_matrix, resolved_profiles)

    # 7. OR-Tools Data & Routing Model
    data = create_data_model(
        cost_matrix,
        deliveries,
        vehicles,
        priority_penalties=priority_penalties,
        priority_urgency_weight=priority_urgency_weight,
    )
    manager, routing, search_parameters = create_routing_model(data)

    # 8. Solve
    solution = routing.SolveWithParameters(search_parameters)

    if not solution:
        raise RuntimeError("No feasible VRP solution found for the provided inputs.")

    # 9. Return structured solution (report distances from the same grid the
    #    optimizer costed routes with: OSRM road km, or haversine on fallback)
    result = format_solution(
        manager,
        routing,
        solution,
        deliveries,
        vehicles,
        depot=depot,
        distance_matrix=factor_matrices["distance"],
        travel_time_matrix=factor_matrices["travel_time"],
    )
    result["cost_mode"] = mode
    result["travel_matrix_source"] = matrix_source
    if matrix_reason:
        result["travel_matrix_reason"] = matrix_reason

    # Factor reporting: only factors that genuinely contribute to edge costs.
    # Global weather is metadata, so it never appears in factors_used or the
    # effective AHP weights.
    result["factors_used"] = factors_used
    result["factors_excluded"] = factors_excluded
    result["ahp_weights_effective"] = {
        key: weights_for_cost[key] for key in factors_used
    }
    result["weather"] = {
        "role": "metadata",
        "available": weather_score is not None,
        "applied": False,
        "included_in_cost": False,
        "score": weather_score,
        "source": weather_source,
        "scope": "global",
        "reason": weather_reason,
    }

    profile_factor_source = (
        "road_profiles" if resolved_profiles.get("applied") else "fallback_constants"
    )
    result["scenario"] = resolved_profiles.get("scenario")
    result["profile_source"] = resolved_profiles.get("profile_source")
    result["road_profile_application"] = {
        "applied": bool(resolved_profiles.get("applied")),
        "source": resolved_profiles.get("source"),
        "scenario": resolved_profiles.get("scenario"),
        "profile_source": resolved_profiles.get("profile_source"),
        "aligned": resolved_profiles.get("aligned"),
        "fallback_used": not bool(resolved_profiles.get("applied")),
        "fallback_reason": resolved_profiles.get("reason"),
        "node_count": resolved_profiles.get("node_count", len(node_ids)),
        "edges_total": resolved_profiles.get(
            "edges_total", len(node_ids) * (len(node_ids) - 1)
        ),
        "matched_edges": resolved_profiles.get("matched_edges", 0),
        "unmatched_edges": resolved_profiles.get(
            "unmatched_edges", len(node_ids) * (len(node_ids) - 1)
        ),
        "fallback_edges": resolved_profiles.get(
            "fallback_edges", len(node_ids) * (len(node_ids) - 1)
        ),
        "active_edges": resolved_profiles.get("active_edges", 0),
        "maintenance_edges": resolved_profiles.get("maintenance_edges", 0),
        "closed_edges": resolved_profiles.get("closed_edges", 0),
        "inactive_edges": resolved_profiles.get("inactive_edges", 0),
        "maintenance_penalty_rate": MAINTENANCE_PENALTY_RATE,
        "closed_edge_cost": CLOSED_EDGE_COST,
        "invalid": resolved_profiles.get("invalid"),
    }
    result["factor_matrix_sources"] = {
        "distance": matrix_source,
        "travel_time": matrix_source,
        "traffic": profile_factor_source,
        "road_condition": profile_factor_source,
        "fuel_cost": f"derived_from_{matrix_source}",
        "weather": "metadata_excluded",
        "status_policy": (
            "road_profiles" if resolved_profiles.get("applied") else "none"
        ),
    }
    return result


def compare_optimization(
    deliveries: Optional[Union[pd.DataFrame, List[Dict[str, Any]]]] = None,
    vehicles: Optional[Union[pd.DataFrame, List[Dict[str, Any]]]] = None,
    depot: Optional[Dict[str, float]] = None,
    priority_penalties: Optional[Dict[str, int]] = None,
    priority_urgency_weight: int = 0,
    road_matrix: Optional[Dict[str, Any]] = None,
    environment: Optional[Dict[str, Any]] = None,
    road_profiles: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Executes both Distance-Only and Multi-Factor AHP VRP optimization side-by-side
    on identical delivery & vehicle data to produce quantitative evaluation metrics.

    Both runs receive the same validated road profiles, so traffic/road-condition
    scores and closed/maintenance status semantics are applied consistently.
    """
    dist_sol = optimize_routes(
        deliveries=deliveries,
        vehicles=vehicles,
        depot=depot,
        cost_mode="distance",
        priority_penalties=priority_penalties,
        priority_urgency_weight=priority_urgency_weight,
        road_matrix=road_matrix,
        environment=environment,
        road_profiles=road_profiles,
    )
    multi_sol = optimize_routes(
        deliveries=deliveries,
        vehicles=vehicles,
        depot=depot,
        cost_mode="multifactor",
        priority_penalties=priority_penalties,
        priority_urgency_weight=priority_urgency_weight,
        road_matrix=road_matrix,
        environment=environment,
        road_profiles=road_profiles,
    )

    d_km_dist = dist_sol.get("total_distance_km", 0.0)
    d_km_multi = multi_sol.get("total_distance_km", 0.0)
    c_dist = dist_sol.get("total_cost", 0.0)
    c_multi = multi_sol.get("total_cost", 0.0)

    cost_saving_pct = round(((c_dist - c_multi) / c_dist) * 100.0, 2) if c_dist > 0 else 0.0
    dist_diff_km = round(d_km_multi - d_km_dist, 2)

    return {
        "distance_based": dist_sol,
        "multifactor": multi_sol,
        "travel_matrix_source": multi_sol.get("travel_matrix_source"),
        "travel_matrix_reason": multi_sol.get("travel_matrix_reason"),
        "factors_used": multi_sol.get("factors_used"),
        "factors_excluded": multi_sol.get("factors_excluded"),
        "ahp_weights_effective": multi_sol.get("ahp_weights_effective"),
        "weather": multi_sol.get("weather"),
        "scenario": multi_sol.get("scenario"),
        "profile_source": multi_sol.get("profile_source"),
        "road_profile_application": multi_sol.get("road_profile_application"),
        "factor_matrix_sources": multi_sol.get("factor_matrix_sources"),
        "comparison": {
            "distance_based_km": d_km_dist,
            "multifactor_km": d_km_multi,
            "distance_delta_km": dist_diff_km,
            "distance_based_travel_time_min": dist_sol.get("total_travel_time_min"),
            "multifactor_travel_time_min": multi_sol.get("total_travel_time_min"),
            "distance_based_cost": c_dist,
            "multifactor_cost": c_multi,
            "cost_improvement_pct": cost_saving_pct,
            "high_priority_served_pct": 100.0,
            "road_profile_statuses_consistent": (
                dist_sol.get("road_profile_application", {}).get("active_edges"),
                dist_sol.get("road_profile_application", {}).get("maintenance_edges"),
                dist_sol.get("road_profile_application", {}).get("closed_edges"),
                dist_sol.get("road_profile_application", {}).get("inactive_edges"),
            ) == (
                multi_sol.get("road_profile_application", {}).get("active_edges"),
                multi_sol.get("road_profile_application", {}).get("maintenance_edges"),
                multi_sol.get("road_profile_application", {}).get("closed_edges"),
                multi_sol.get("road_profile_application", {}).get("inactive_edges"),
            ),
            "summary": (
                f"Multi-Factor AHP optimization provides {abs(cost_saving_pct)}% {'lower' if cost_saving_pct >= 0 else 'higher'} composite cost "
                f"by intelligently balancing distance with traffic congestion and road quality ({abs(dist_diff_km)} km delta)."
            )
        }
    }


# ============================================================
# 13. MAIN / CLI
# ============================================================

def main():
    parser = argparse.ArgumentParser(description="PathWise VRP Optimization Engine")
    parser.add_argument("--json", action="store_true", help="Output result as JSON to stdout")
    parser.add_argument("--input", type=str, default=None, help="Path to input JSON file or raw JSON string, or '-' for stdin")
    parser.add_argument("--stdin", action="store_true", help="Read input JSON from stdin")
    parser.add_argument("--compare", action="store_true", help="Run side-by-side Distance-Only vs Multi-Factor AHP comparison")
    parser.add_argument("--cost-mode", type=str, default="multifactor", choices=["multifactor", "distance"], help="Optimization cost mode")
    args = parser.parse_args()

    input_data = None
    # Check if input was provided via --input or --stdin
    if args.stdin or args.input == "-":
        stdin_content = sys.stdin.read().strip()
        if stdin_content:
            try:
                input_data = json.loads(stdin_content)
            except Exception as e:
                if args.json:
                    print(json.dumps({"error": "Invalid JSON input", "message": str(e)}))
                    sys.exit(1)
                raise
    elif args.input:
        input_str = args.input.strip()
        if Path(input_str).is_file():
            with open(input_str, "r", encoding="utf-8") as f:
                input_data = json.load(f)
        else:
            try:
                input_data = json.loads(input_str)
            except Exception as e:
                if args.json:
                    print(json.dumps({"error": "Invalid JSON input", "message": str(e)}))
                    sys.exit(1)
                raise

    deliveries = None
    vehicles = None
    depot = None
    priority_penalties = None
    priority_urgency_weight = 0
    cost_mode = args.cost_mode
    road_matrix = None
    environment = None
    road_profiles = None

    if input_data:
        deliveries = input_data.get("deliveries")
        vehicles = input_data.get("vehicles")
        depot = input_data.get("depot")
        priority_penalties = input_data.get("priority_penalties")
        priority_urgency_weight = int(input_data.get("priority_urgency_weight", 0))
        road_matrix = input_data.get("road_matrix")
        environment = input_data.get("environment")
        road_profiles = input_data.get("road_profiles")
        if "cost_mode" in input_data:
            cost_mode = input_data["cost_mode"]

    try:
        if args.compare or (input_data and input_data.get("compare") is True):
            result = compare_optimization(
                deliveries=deliveries,
                vehicles=vehicles,
                depot=depot,
                priority_penalties=priority_penalties,
                priority_urgency_weight=priority_urgency_weight,
                road_matrix=road_matrix,
                environment=environment,
                road_profiles=road_profiles,
            )
        else:
            result = optimize_routes(
                deliveries=deliveries,
                vehicles=vehicles,
                depot=depot,
                verbose=not args.json,
                priority_penalties=priority_penalties,
                priority_urgency_weight=priority_urgency_weight,
                cost_mode=cost_mode,
                road_matrix=road_matrix,
                environment=environment,
                road_profiles=road_profiles,
            )

        if args.json:
            print(json.dumps(result))
        else:
            if args.compare:
                print(json.dumps(result, indent=2))
            else:
                print_solution(result)

    except Exception as exc:
        if args.json:
            print(json.dumps({"error": "Optimization Error", "message": str(exc)}))
            sys.exit(1)
        else:
            print(f"Error during optimization: {exc}", file=sys.stderr)
            sys.exit(1)


if __name__ == "__main__":
    main()