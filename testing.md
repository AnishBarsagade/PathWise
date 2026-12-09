# PathWise — Testing Tracker
> **Last Updated:** 2026-12-09 · **Policy:** No task is complete without verification

---

## Testing Policy

> **Rule:** Every implementation task in `implementation_plan.md` must have a corresponding test or manual verification record in this file before the task checkbox is marked `[x]`.

| Test Type | Tool | When to Use |
|-----------|------|-------------|
| Backend unit | Jest + Supertest | All new API endpoints |
| Python unit | Python `unittest` | Any change to algorithm files |
| Frontend component | Vitest + RTL | Any new component (Phase 8+) |
| Manual smoke test | Browser DevTools | UX changes, bug fixes |
| E2E | Playwright | Full user flows (Phase 8) |

---

## Backend Test Suite Status

Location: `backend/tests/`  
Command: `npm test` (from `backend/` directory)

| Test File | Coverage Area | Last Run | Status |
|-----------|--------------|----------|--------|
| `apiAudit.test.js` | End-to-end API contract, CORS `PATCH`, JSON 404, auth guards | 2026-12-09 | ✅ Passing |
| `auth.test.js` | `/auth/login`, `/auth/signup`, `/auth/me` | 2026-12-09 | ✅ Passing |
| `dbBackup.test.js` | Online WAL backup, integrity check, restore & safety snapshots | 2026-12-09 | ✅ Passing |
| `dbIsolation.test.js` | Temp DB isolation & production `clearHistory()` guard | 2026-12-09 | ✅ Passing |
| `deviation.test.js` | GPS route deviation & Turf.js corridor tracking | 2026-12-09 | ✅ Passing |
| `health.test.js` | `GET /health` | 2026-12-09 | ✅ Passing |
| `logistics.test.js` | `/deliveries`, `/vehicles`, `/demo/seed` | 2026-12-09 | ✅ Passing |
| `optimize.test.js` | `POST /optimize`, `POST /optimize/compare` | 2026-12-09 | ✅ Passing |
| `persistence.test.js` | SQLite run persistence | 2026-12-09 | ✅ Passing |
| `realtime.test.js` | `GET /realtime-data`, Open-Meteo | 2026-12-09 | ✅ Passing |
| `reroute.test.js` | `POST /reroute` | 2026-12-09 | ✅ Passing |
| `reroute_advanced.test.js` | Advanced rerouting scenarios (isolated `RR_V001`/`RR_V002`) | 2026-12-09 | ✅ Passing |
| `routeGeometry.test.js` | `POST /route-geometry` | 2026-12-09 | ✅ Passing |

---

## Python Algorithm Test Status

Location: `algorithms/`  
Command: `python -m unittest discover -s algorithms -p "test_*.py" -v`

| Test File | Coverage Area | Last Run | Status |
|-----------|--------------|----------|--------|
| `algorithms/astar/test_astar.py` | A* pathfinding (3 tests) | 2026-12-09 | ✅ Passing |
| `algorithms/cost_function/test_cost_function.py` | Cost formula (`unittest.TestCase`, 5 tests) | 2026-12-09 | ✅ Passing |
| `algorithms/vrp/test_vrp.py` | VRP solver correctness (5 tests) | 2026-12-09 | ✅ Passing |
| `algorithms/vrp/test_priority.py` | Priority-weighted routing (5 tests) | 2026-12-09 | ✅ Passing |

---

## Frontend Test Status

> **Note:** No frontend test framework is currently installed. Scheduled for Phase 8.

| Framework | Status |
|-----------|--------|
| Vitest | ❌ Not installed |
| @testing-library/react | ❌ Not installed |
| Playwright | ❌ Not installed |

---

## Manual Verification Log

> Record manual tests here when automated tests don't yet exist.

### Template
```
**Date:** YYYY-MM-DD
**Tester:** [name or "self"]
**Feature / Bug:** [description]
**Steps:**
1. ...
2. ...
**Expected:** ...
**Actual:** ...
**Result:** ✅ PASS / ❌ FAIL
**Notes:** ...
```

---

### Session: 2026-12-09 (DB Backup/Isolation, Python Discovery & API Audit)

**Date:** 2026-12-09  
**Tester:** Antigravity  
**Feature:** Database backup/restore, isolated Jest DB, Python test discovery, backend API audit  
**Steps:**
1. Created verified WAL-safe pre-work backup (`data/backups/pathwise-pre-work-2026-12-09.db`) and added `dbBackupService.js` + `scripts/dbBackup.js`.
2. Isolated Jest SQLite DB into `os.tmpdir()` via `jest.globalSetup.js` / `jest.setup.js` / `dbService.js`, guarded `clearHistory()`, and removed destructive `V001`/`V002` mutations from tests.
3. Added `algorithms/astar/__init__.py` and refactored `test_cost_function.py` to `unittest.TestCase` so `unittest discover` runs all 18 tests.
4. Audited Express routes/controllers: added `PATCH` to CORS methods, JSON 404 handler for `/api/*`, `compareOptimization` partial-DB guard, `astarController` `null` multiplier guard, `historyController` limit clamping, and `riderController` role check.
**Expected:** All backend Jest tests and Python algorithm tests pass without mutating `data/pathwise.db`.  
**Actual:** Backend Jest passed 102/102 tests across 13 suites; Python `unittest discover` passed 18/18 tests; `npm run db:verify` confirmed `data/pathwise.db` integrity `ok` with unchanged row counts.  
**Result:** ✅ PASS

---

### Session: 2026-11-01 (Initial Audit)

**Date:** 2026-11-01  
**Tester:** Antigravity (static analysis)  
**Feature:** Full codebase audit  
**Steps:** Read all source files, trace import chains, identify issues  
**Result:** ✅ Audit complete — 7 bugs identified (see `bugs.md`)  
**Notes:** No runtime tests executed. Backend and Python tests need to be run as first action next session.

---

## Verification Checklist Per Task

When completing any task from `implementation_plan.md`, verify ALL that apply:

### For Backend Changes
- [ ] `npm test` passes in `backend/` directory
- [ ] No new `console.error` in terminal during test run
- [ ] Manually tested endpoint with curl or API client (Postman / Hoppscotch)
- [ ] Verified auth-protected endpoint rejects requests without token

### For Frontend Changes
- [ ] `pnpm run dev` starts without errors in browser console
- [ ] No TypeScript / prop-type warnings in console
- [ ] Feature works with a logged-in admin account
- [ ] Feature works (or gracefully degrades) with a logged-in rider account
- [ ] Tested at 375px (mobile), 768px (tablet), 1280px (desktop)

### For Bug Fixes
- [ ] Bug is reproducible before the fix
- [ ] Bug is NOT reproducible after the fix
- [ ] No regression on adjacent features
- [ ] Bug marked 🟢 FIXED in `bugs.md`

### For Algorithm Changes
- [ ] All Python unit tests pass
- [ ] Optimization result JSON structure unchanged (or documented change)
- [ ] Backend test `optimize.test.js` still passes

---

## Performance Benchmarks (Target vs Actual)

| Scenario | Target | Actual | Date Measured |
|----------|--------|--------|---------------|
| VRP solve, 10 deliveries | < 5 s | — | — |
| VRP solve, 30 deliveries | < 5 s | — | — |
| VRP solve, 100 deliveries | < 30 s | — | — |
| API `/optimize` end-to-end | < 10 s | — | — |
| API `/dashboard/stats` | < 500 ms | — | — |
| API `/deliveries` (paginated) | < 300 ms | — | — |
| Map render (10 routes) | < 2 s | — | — |

---

## How to Run All Tests

```bash
# 1. Backend tests (from project root)
cd backend
npm test

# 2. Python algorithm tests (from project root)
python -m unittest discover -s algorithms -p "test_*.py" -v
# or individually:
python -m unittest algorithms.astar.test_astar
python -m unittest algorithms.cost_function.test_cost_function
python -m unittest algorithms.vrp.test_vrp
python -m unittest algorithms.vrp.test_priority

# 3. Frontend lint check
cd frontend
pnpm run lint

# 4. Frontend build check (ensures no import errors)
pnpm run build
```

