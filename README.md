# Rubik's Cube Solver — Two-Phase Kociemba (Half-Turn Metric)

[![make.fun · rubiks-cube-solver-01-run-20261206](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/eggyjroot/makefun-rubik-solver/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/eggyjroot/makefun-rubik-solver/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)


A strong two-phase Kociemba solver in TypeScript for the make.fun bounty
"Build the best Rubik's Cube solver, 6 December 2026", maximized for short
solutions under a deterministic node budget.

## Run

```
node main.ts            # kit mode: /input/<id>/cube.txt -> /output/<id>/solution.txt
node main.ts <facelet>  # one or more 54-letter facelet strings as arguments
cat cube.txt | node main.ts
node main.ts --selftest # internal verification on random 16-18 move scrambles
```

Kit contract: each instance is `/input/<id>/cube.txt` holding a 54-letter
facelet string (Kociemba order U,R,F,D,L,B); the program writes
`/output/<id>/solution.txt` with the solution moves space-separated in
half-turn metric (`U`, `U2`, `U'`, ...), creating the output directory.
Local modes (argv, stdin, `cube.txt` files) accept the same facelets,
whitespace tolerant and case-insensitive, and print one solution per line.
An already-solved cube yields an empty solution. Unsolvable cubes (single
edge flip, single corner twist, duplicate cubies, parity mismatch) are
detected up front and also yield an empty solution instead of a wrong or
endless search.

## Algorithm

- Cubie model (corner/edge permutation + orientation). All 18 move tables
  are derived from 3D rotations at startup — no hand-typed tables.
- Phase 1 coordinates: corner twist (2187), edge flip (2048), UD-slice
  combination (495). Pruning tables: twist×slice, flip×slice, and
  twist×flip (BFS), combined by maximum.
- Phase 2 coordinates: corner permutation (40320), UD-edge permutation
  (40320), slice-edge permutation (24). Pruning tables: corner×slice and
  edge×slice (BFS).
- Search: IDA* over phase-1 depth (up to 14). Phase-1 moves are ordered by
  phase-1 heuristic, then by corner-permutation distance under phase-2
  moves, so phase-2-friendly states are reached early. Every G1 state is
  completed with an optimal phase-2 IDA* (memoized by phase-2 coordinates,
  with a per-state node cap so expensive optimality proofs cannot starve
  the rest of the search; proven lower bounds are cached for later
  visits). The phase-2 search gets slack so a same-face merge at the
  phase boundary (phase 1 ends `R`, phase 2 starts `R2` → `R'`) can still
  beat the incumbent, and the merged total is what counts. A
  corner-permutation distance table under all 18 moves prunes phase-1
  branches that cannot beat the incumbent.
- Set-level node allocation: budgeting is by node counts, never the wall
  clock, so two executions on the same set write identical bytes. A first
  pass solves every cube (and its inverse, keeping the shorter) at 600k
  nodes each; improvement rounds then spend the remaining pool
  (3.2M nodes per cube) on the longest solutions first, with escalating
  budgets (1.5M → 3.5M → 8M → 18M → 40M), alternating between the cube
  and its inverse, always pruning against the incumbent. Table generation
  takes a few seconds once per run.

## Verified performance (this machine)

- Practice set (kit `grade-local`, process driver): score **692,538**,
  all 10 instances answered, solution lengths 19, 20, 20, 20, 19, 20, 21,
  19, 19, 16 against pars 16, 14, 15, 14, 16, 14, 16, 15, 15, 15 —
  above the house baseline's 656,833 on the same set.
- 30 random 16–18 move scrambles (independent Python 3D-sticker simulator,
  sharing no code with the solver): **30/30 solved, average 17.93 moves,
  max 21**; two executions byte-identical.
- 10-cube set runtime: ~25 s CPU including table generation, inside the
  60 s graded wall.
- Cross-checked against the classic Kociemba example string
  `DUUBULDBFRBFRRULLLBRDFFFBLURDBFDFDRFRULBLUFDURRBLBDUDL` (19 moves)
  and against unsolvable inputs (single edge flip / corner twist /
  duplicate cubie all rejected with an empty solution).

## License

MIT — see LICENSE.
