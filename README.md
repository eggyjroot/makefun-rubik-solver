# Rubik's Cube Solver — Two-Phase Kociemba (Half-Turn Metric)

[![make.fun · rubiks-cube-solver-01-run-20261206](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/eggyjroot/makefun-rubik-solver/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/eggyjroot/makefun-rubik-solver/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)


A strong two-phase Kociemba solver in TypeScript for the make.fun bounty
"Build the best Rubik's Cube solver, 6 December 2026".

## Run

```
node main.ts            # reads cube.txt (or cubes.txt / input.txt / *.txt)
node main.ts <facelet>  # one or more 54-letter facelet strings as arguments
cat cube.txt | node main.ts
node main.ts --selftest # internal verification on random 16-18 move scrambles
```

Input: 54-letter facelet strings in Kociemba order (faces U,R,F,D,L,B),
one instance per line (whitespace tolerant, case-insensitive). A set may
hold many cubes; the program answers every instance in one run.

Output: one solution per line, moves space-separated in half-turn metric
(`U`, `U2`, `U'`, ...). An already-solved cube prints an empty line.

## Algorithm

- Cubie model (corner/edge permutation + orientation). All 18 move tables
  are derived from 3D rotations at startup — no hand-typed tables.
- Phase 1 coordinates: corner twist (2187), edge flip (2048), UD-slice
  combination (495). Pruning tables: twist×slice and flip×slice (BFS).
- Phase 2 coordinates: corner permutation (40320), UD-edge permutation
  (40320), slice-edge permutation (24). Pruning tables: corner×slice and
  edge×slice (BFS).
- Search: IDA* over phase-1 depth (up to 14). Phase-1 moves are ordered by
  phase-1 heuristic, then by corner-permutation distance under phase-2
  moves, so phase-2-friendly states are reached early. Each phase-1
  solution is completed with an optimal phase-2 IDA* search (memoized by
  phase-2 coordinates); the best total is kept. A corner-permutation
  distance table under all 18 moves prunes deep phase-1 branches that
  cannot beat the incumbent.
- Time budget: adaptive by default — up to ~52 s of wall clock across the
  whole set (graded limit 60 s), divided by the cubes still to solve and
  clamped to [800, 4500] ms per cube (override with `RUBIK_BUDGET_MS`),
  with early exit at ≤15 moves and an automatic budget extension fallback
  so a valid cube always gets a solution. Table generation takes ~1.4 s
  once per run. Verified 6 Dec 2026: the Kociemba example cube improves
  20 → 19 moves vs the old fixed 1500 ms budget; a 10-cube run finishes
  in ~46 s.

## Verified performance (this machine)

Random 16–18 move scrambles, every solution verified by applying it to
the scrambled cube:

- 20 cubes, default budget: average solution 18.1 moves, max 21,
  ~1.3 s per cube including search; a 10-cube file run (including table
  generation) completes in ~14 s, well under the 60 s limit.
- Cross-checked against an independent Python facelet simulator and the
  classic Kociemba example string
  `DUUBULDBFRBFRRULLLBRDFFFBLURDBFDFDRFRULBLUFDURRBLBDUDL`.

## License

MIT — see LICENSE.
