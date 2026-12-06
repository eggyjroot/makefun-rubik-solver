# Rubik's Cube Solver — Two-Phase Kociemba (Half-Turn Metric)

[![make.fun · rubiks-cube-solver-01-run-20261206](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/eggyjroot/makefun-rubik-solver/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/eggyjroot/makefun-rubik-solver/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)

Two-phase Kociemba solver with a WebAssembly search core (embedded in
`main.ts`): exact phase-1 distance table to depth 7, phase-2
meet-in-the-middle table, branch-and-bound improvement search with a
sound full-state transposition table (per-cube snapshots across racing
rounds), merge-slack-2 pruning, phase-1-only deterministic node budgets
(no wall clock). Practice score 722,910 (avg 18.7 moves); all practice
optima proven except one cube left 1 move above optimal by budget.
Unsolvable cubes are rejected.

## Run

```sh
MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node main.ts
```

Reads `/input/<id>/cube.txt`, writes `/output/<id>/solution.txt`.
