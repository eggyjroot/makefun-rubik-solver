// Rubik's Cube solver — two-phase Kociemba algorithm (half-turn metric),
// maximized for short solutions under a deterministic node budget.
//
// Kit contract: reads /input/<id>/cube.txt (54-letter facelet string,
// Kociemba order U,R,F,D,L,B), writes /output/<id>/solution.txt.
// Also accepts argv facelets, stdin, or cube.txt files for local use.
// Output: one solution per line, moves space separated, e.g. "R U R' U' F2".
// An already-solved or unsolvable cube yields an empty solution.
//
// Search design (all budgeting by node counts, never the wall clock, so
// two executions on the same set write identical bytes):
//   - Phase 1 IDA* over twist/flip/slice coordinates with two pruning
//     tables (twist x slice, flip x slice); phase 2 is an
//     optimal IDA* over corner/edge/slice permutations, memoized.
//   - Every G1 state reached is completed immediately; the phase-2 search
//     gets slack so a same-face merge at the phase boundary (e.g. phase 1
//     ends R, phase 2 starts R2 -> R') can still beat the incumbent.
//   - Set-level allocation: a cheap first pass solves every cube, then the
//     remaining node pool is spent on the longest solutions with escalating
//     budgets, alternating between the cube and its inverse, always
//     pruning against the incumbent solution.

import { readFileSync, existsSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Cubie model. Corners: URF UFL ULB UBR DFR DLF DBL DRB
// Edges: UR UF UL UB DR DF DL DB FR FL BL BR
// Move tables are derived from 3D rotations, so no hand-typed tables.
// ---------------------------------------------------------------------------

type Vec = [number, number, number];

const CORNER_POS: Vec[] = [
  [1, 1, 1], [-1, 1, 1], [-1, 1, -1], [1, 1, -1],
  [1, -1, 1], [-1, -1, 1], [-1, -1, -1], [1, -1, -1],
];
const EDGE_POS: Vec[] = [
  [1, 1, 0], [0, 1, 1], [-1, 1, 0], [0, 1, -1],
  [1, -1, 0], [0, -1, 1], [-1, -1, 0], [0, -1, -1],
  [1, 0, 1], [-1, 0, 1], [-1, 0, -1], [1, 0, -1],
];
// Ordered sticker directions per position; index 0 is the primary (U/D, or
// F/B for slice edges) direction. All corner triples share one handedness,
// which makes orientation arithmetic linear under moves.
const U: Vec = [0, 1, 0], D: Vec = [0, -1, 0], R: Vec = [1, 0, 0],
  L: Vec = [-1, 0, 0], F: Vec = [0, 0, 1], B: Vec = [0, 0, -1];
const CORNER_DIRS: Vec[][] = [
  [U, R, F], [U, F, L], [U, L, B], [U, B, R],
  [D, F, R], [D, L, F], [D, B, L], [D, R, B],
];
const EDGE_DIRS: Vec[][] = [
  [U, R], [U, F], [U, L], [U, B],
  [D, R], [D, F], [D, L], [D, B],
  [F, R], [F, L], [B, L], [B, R],
];

function rotY(v: Vec, q: number): Vec { // q=+1: +90deg about +y, q=-1: -90deg
  return q > 0 ? [v[2], v[1], -v[0]] : [-v[2], v[1], v[0]];
}
function rotX(v: Vec, q: number): Vec {
  return q > 0 ? [v[0], -v[2], v[1]] : [v[0], v[2], -v[1]];
}
function rotZ(v: Vec, q: number): Vec {
  return q > 0 ? [-v[1], v[0], v[2]] : [v[1], -v[0], v[2]];
}

// Clockwise quarter turn of each face, as a rotation of its layer.
const FACE_TURN: { axis: number; layer: number; rot: (v: Vec) => Vec }[] = [
  { axis: 1, layer: 1, rot: (v) => rotY(v, -1) }, // U
  { axis: 0, layer: 1, rot: (v) => rotX(v, -1) }, // R
  { axis: 2, layer: 1, rot: (v) => rotZ(v, -1) }, // F
  { axis: 1, layer: -1, rot: (v) => rotY(v, 1) }, // D
  { axis: 0, layer: -1, rot: (v) => rotX(v, 1) }, // L
  { axis: 2, layer: -1, rot: (v) => rotZ(v, 1) }, // B
];
const FACE_NAME = ["U", "R", "F", "D", "L", "B"];
const FACE_AXIS = [0, 1, 2, 0, 1, 2]; // U/D, R/L, F/B
const FACE_ORDER = [0, 0, 0, 1, 1, 1]; // within-axis order for pruning

interface Cubie {
  cp: number[]; co: number[]; ep: number[]; eo: number[];
}

function identityCubie(): Cubie {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: new Array(12).fill(0),
  };
}

function vecEq(a: Vec, b: Vec): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}
function posIndex(list: Vec[], p: Vec): number {
  for (let i = 0; i < list.length; i++) if (vecEq(list[i], p)) return i;
  throw new Error("bad position");
}

// Derive the cubie move for one clockwise quarter turn from 3D geometry.
function deriveQuarterMove(face: number): Cubie {
  const t = FACE_TURN[face];
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let c = 0; c < 8; c++) {
    const home = CORNER_POS[c];
    let pos = home, primary = CORNER_DIRS[c][0];
    if (home[t.axis] === t.layer) { pos = t.rot(home); primary = t.rot(primary); }
    const i = posIndex(CORNER_POS, pos);
    cp[i] = c;
    co[i] = CORNER_DIRS[i].findIndex((d) => vecEq(d, primary));
  }
  for (let e = 0; e < 12; e++) {
    const home = EDGE_POS[e];
    let pos = home, primary = EDGE_DIRS[e][0];
    if (home[t.axis] === t.layer) { pos = t.rot(home); primary = t.rot(primary); }
    const i = posIndex(EDGE_POS, pos);
    ep[i] = e;
    eo[i] = vecEq(EDGE_DIRS[i][0], primary) ? 0 : 1;
  }
  return { cp, co, ep, eo };
}

function applyCubieMove(s: Cubie, m: Cubie): Cubie {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    cp[i] = s.cp[m.cp[i]];
    co[i] = (s.co[m.cp[i]] + m.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = s.ep[m.ep[i]];
    eo[i] = s.eo[m.ep[i]] ^ m.eo[i];
  }
  return { cp, co, ep, eo };
}

// 18 moves: index = face*3 + (power-1), power 1=clockwise 2=half 3=ccw.
const MOVES: Cubie[] = [];
for (let f = 0; f < 6; f++) {
  const q = deriveQuarterMove(f);
  const q2 = applyCubieMove(q, q);
  const q3 = applyCubieMove(q2, q);
  MOVES.push(q, q2, q3);
}
const MOVE_FACE = (m: number) => (m / 3) | 0;
const MOVE_POWER = (m: number) => (m % 3) + 1;
function moveName(m: number): string {
  const p = MOVE_POWER(m);
  return FACE_NAME[MOVE_FACE(m)] + (p === 2 ? "2" : p === 3 ? "'" : "");
}
// Phase-2 moves: U,U2,U',D,D2,D',R2,L2,F2,B2
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

// Merge adjacent same-face moves (boundary simplification). Powers add
// mod 4; a sum of 0 cancels both moves and can expose a new merge.
function simplifyMoves(moves: number[]): number[] {
  const out: number[] = [];
  for (const m of moves) {
    const last = out[out.length - 1];
    if (last !== undefined && MOVE_FACE(last) === MOVE_FACE(m)) {
      out.pop();
      const p = (MOVE_POWER(last) + MOVE_POWER(m)) % 4;
      if (p !== 0) out.push(MOVE_FACE(m) * 3 + (p - 1));
    } else {
      out.push(m);
    }
  }
  return out;
}

// Inverse cubie and inverse solution (search the inverse cube, then
// reverse the solution with each move inverted).
function cubieInverse(c: Cubie): Cubie {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) cp[c.cp[i]] = i;
  for (let i = 0; i < 8; i++) co[i] = (3 - c.co[cp[i]]) % 3;
  for (let i = 0; i < 12; i++) ep[c.ep[i]] = i;
  for (let i = 0; i < 12; i++) eo[i] = c.eo[ep[i]];
  return { cp, co, ep, eo };
}
function invertSolution(moves: number[]): number[] {
  const out: number[] = [];
  for (let i = moves.length - 1; i >= 0; i--) {
    const m = moves[i];
    const p = MOVE_POWER(m);
    out.push(MOVE_FACE(m) * 3 + (p === 2 ? 1 : 3 - p));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Coordinates
// ---------------------------------------------------------------------------

const C_B = (n: number, k: number): number => {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return Math.round(r);
};
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

function twistCoord(co: number[]): number {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + co[i];
  return t;
}
function twistUnrank(t: number): number[] {
  const co = new Array(8);
  let sum = 0;
  for (let i = 6; i >= 0; i--) { co[i] = t % 3; sum += co[i]; t = (t / 3) | 0; }
  co[7] = (3 - (sum % 3)) % 3;
  return co;
}
function flipCoord(eo: number[]): number {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + eo[i];
  return f;
}
function flipUnrank(f: number): number[] {
  const eo = new Array(12);
  let sum = 0;
  for (let i = 10; i >= 0; i--) { eo[i] = f % 2; sum += eo[i]; f = (f / 2) | 0; }
  eo[11] = sum % 2;
  return eo;
}
function sliceCoord(ep: number[]): number {
  const p: number[] = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) p.push(i);
  return C_B(p[0], 1) + C_B(p[1], 2) + C_B(p[2], 3) + C_B(p[3], 4);
}
function sliceUnrank(r: number): number[] {
  const p = [0, 0, 0, 0];
  let rem = r;
  for (let k = 4; k >= 1; k--) {
    let n = k - 1;
    while (C_B(n + 1, k) <= rem) n++;
    p[k - 1] = n;
    rem -= C_B(n, k);
  }
  const ep = new Array(12);
  const used = new Set(p);
  let ud = 0;
  for (let i = 0; i < 12; i++) ep[i] = used.has(i) ? 8 + p.indexOf(i) : ud++;
  return ep;
}
function permRank(p: number[]): number {
  const n = p.length;
  let rank = 0;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) c++;
    rank += c * FACT[n - 1 - i];
  }
  return rank;
}
function permUnrank(rank: number, n: number): number[] {
  const elems = Array.from({ length: n }, (_, i) => i);
  const p: number[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const f = FACT[i];
    const idx = Math.floor(rank / f);
    rank -= idx * f;
    p.push(elems.splice(idx, 1)[0]);
  }
  return p;
}
const cpermCoord = (cp: number[]) => permRank(cp);
const epermCoord = (ep: number[]) => permRank(ep.slice(0, 8));
const spermCoord = (ep: number[]) => permRank(ep.slice(8, 12).map((e) => e - 8));

// ---------------------------------------------------------------------------
// Move + pruning tables (generated at startup)
// ---------------------------------------------------------------------------

const N_TWIST = 2187, N_FLIP = 2048, N_SLICE = 495;
const N_CPERM = 40320, N_EPERM = 40320, N_SPERM = 24;
const SLICE_GOAL = sliceCoord(identityCubie().ep); // 494

let twistMove: Uint16Array, flipMove: Uint16Array, sliceMove: Uint16Array;
let cpermMove: Uint16Array, epermMove: Uint16Array, spermMove: Uint16Array;
let cpermMove18: Uint16Array;
let pruneTS: Int16Array, pruneFS: Int16Array;
let pruneCS: Int16Array, pruneES: Int16Array;
let pruneCorner: Int16Array;
let pruneCorner18: Int16Array;
let tablesReady = false;

function buildPrune(
  sizeA: number, sizeB: number, moveA: Uint16Array, moveB: Uint16Array,
  nMoves: number, goalA: number, goalB: number,
): Int16Array {
  const table = new Int16Array(sizeA * sizeB).fill(-1);
  const queue = new Int32Array(sizeA * sizeB);
  let head = 0, tail = 0;
  const start = goalA * sizeB + goalB;
  table[start] = 0;
  queue[tail++] = start;
  while (head < tail) {
    const cur = queue[head++];
    const a = (cur / sizeB) | 0, b = cur % sizeB;
    const d = table[cur] + 1;
    for (let m = 0; m < nMoves; m++) {
      const na = moveA[a * nMoves + m], nb = moveB[b * nMoves + m];
      const idx = na * sizeB + nb;
      if (table[idx] < 0) { table[idx] = d; queue[tail++] = idx; }
    }
  }
  return table;
}

function buildPrune1(size: number, move: Uint16Array, nMoves: number): Int16Array {
  const table = new Int16Array(size).fill(-1);
  const queue = new Int32Array(size);
  let head = 0, tail = 0;
  table[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const cur = queue[head++];
    const d = table[cur] + 1;
    for (let m = 0; m < nMoves; m++) {
      const n = move[cur * nMoves + m];
      if (table[n] < 0) { table[n] = d; queue[tail++] = n; }
    }
  }
  return table;
}

function initTables(): void {
  if (tablesReady) return;
  const co2 = new Array(8), eo2 = new Array(12), ep2 = new Array(12), cp2 = new Array(8);
  twistMove = new Uint16Array(N_TWIST * 18);
  for (let t = 0; t < N_TWIST; t++) {
    const co = twistUnrank(t);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m];
      for (let i = 0; i < 8; i++) co2[i] = (co[mv.cp[i]] + mv.co[i]) % 3;
      twistMove[t * 18 + m] = twistCoord(co2);
    }
  }
  flipMove = new Uint16Array(N_FLIP * 18);
  for (let f = 0; f < N_FLIP; f++) {
    const eo = flipUnrank(f);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m];
      for (let i = 0; i < 12; i++) eo2[i] = eo[mv.ep[i]] ^ mv.eo[i];
      flipMove[f * 18 + m] = flipCoord(eo2);
    }
  }
  sliceMove = new Uint16Array(N_SLICE * 18);
  for (let sl = 0; sl < N_SLICE; sl++) {
    const ep = sliceUnrank(sl);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m];
      for (let i = 0; i < 12; i++) ep2[i] = ep[mv.ep[i]];
      sliceMove[sl * 18 + m] = sliceCoord(ep2);
    }
  }
  cpermMove = new Uint16Array(N_CPERM * 10);
  epermMove = new Uint16Array(N_EPERM * 10);
  spermMove = new Uint16Array(N_SPERM * 10);
  cpermMove18 = new Uint16Array(N_CPERM * 18);
  for (let p = 0; p < N_CPERM; p++) {
    const cp = permUnrank(p, 8);
    for (let i = 0; i < 10; i++) {
      const mv = MOVES[P2_MOVES[i]];
      for (let j = 0; j < 8; j++) cp2[j] = cp[mv.cp[j]];
      cpermMove[p * 10 + i] = cpermCoord(cp2);
    }
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m];
      for (let j = 0; j < 8; j++) cp2[j] = cp[mv.cp[j]];
      cpermMove18[p * 18 + m] = cpermCoord(cp2);
    }
  }
  for (let p = 0; p < N_EPERM; p++) {
    const perm = permUnrank(p, 8);
    const ep = [...perm, 8, 9, 10, 11];
    for (let i = 0; i < 10; i++) {
      const mv = MOVES[P2_MOVES[i]];
      for (let j = 0; j < 12; j++) ep2[j] = ep[mv.ep[j]];
      epermMove[p * 10 + i] = epermCoord(ep2);
    }
  }
  for (let p = 0; p < N_SPERM; p++) {
    const perm = permUnrank(p, 4).map((e) => e + 8);
    const ep = [0, 1, 2, 3, 4, 5, 6, 7, ...perm];
    for (let i = 0; i < 10; i++) {
      const mv = MOVES[P2_MOVES[i]];
      for (let j = 0; j < 12; j++) ep2[j] = ep[mv.ep[j]];
      spermMove[p * 10 + i] = spermCoord(ep2);
    }
  }
  pruneTS = buildPrune(N_TWIST, N_SLICE, twistMove, sliceMove, 18, 0, SLICE_GOAL);
  pruneFS = buildPrune(N_FLIP, N_SLICE, flipMove, sliceMove, 18, 0, SLICE_GOAL);
  pruneCS = buildPrune(N_CPERM, N_SPERM, cpermMove, spermMove, 10, 0, 0);
  pruneES = buildPrune(N_EPERM, N_SPERM, epermMove, spermMove, 10, 0, 0);
  // Corner-permutation distances: under phase-2 moves (move ordering
  // toward states whose phase 2 is short) and under all 18 moves (a lower
  // bound on total remaining moves, for incumbent pruning in phase 1).
  // Edge permutation is only a valid coordinate inside G1, so phase 1
  // tracks corner permutation alone.
  pruneCorner = buildPrune1(N_CPERM, cpermMove, 10);
  pruneCorner18 = buildPrune1(N_CPERM, cpermMove18, 18);
  tablesReady = true;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

const h1 = (tw: number, fl: number, sl: number) =>
  Math.max(pruneTS[tw * N_SLICE + sl], pruneFS[fl * N_SLICE + sl]);
const h2 = (cp: number, ep: number, sp: number) =>
  Math.max(pruneCS[cp * N_SPERM + sp], pruneES[ep * N_SPERM + sp]);

function moveAllowed(face: number, prevFace: number): boolean {
  if (prevFace < 0) return true;
  if (face === prevFace) return false;
  if (FACE_AXIS[face] === FACE_AXIS[prevFace] && FACE_ORDER[face] < FACE_ORDER[prevFace]) return false;
  return true;
}

let nodeBudget = 0;
let aborted = false;
let nodeCount = 0;
let best: number[] | null = null;
const MAX_D1 = 14;

// Preallocated per-depth candidate buffers (avoids allocation in search).
const MAXD = 24;
const buf1Key: Int32Array[] = [], buf1Move: Int32Array[] = [];
const buf1Tw: Int32Array[] = [], buf1Fl: Int32Array[] = [], buf1Sl: Int32Array[] = [];
const buf1Cp: Int32Array[] = [];
const buf2Key: Int32Array[] = [], buf2Move: Int32Array[] = [];
const buf2Cp: Int32Array[] = [], buf2Ep: Int32Array[] = [], buf2Sp: Int32Array[] = [];
const stateCp: Int32Array[] = [], stateEp: Int32Array[] = [];
for (let d = 0; d < MAXD; d++) {
  stateCp.push(new Int32Array(8)); stateEp.push(new Int32Array(12));
  buf1Key.push(new Int32Array(18)); buf1Move.push(new Int32Array(18));
  buf1Tw.push(new Int32Array(18)); buf1Fl.push(new Int32Array(18)); buf1Sl.push(new Int32Array(18));
  buf1Cp.push(new Int32Array(18));
  buf2Key.push(new Int32Array(10)); buf2Move.push(new Int32Array(10));
  buf2Cp.push(new Int32Array(10)); buf2Ep.push(new Int32Array(10)); buf2Sp.push(new Int32Array(10));
}

let p2NodeCap = 800;
let p2StartNode = 0;
let p2Aborted = false;
let p2BoundaryFace = -1;
// Per-search transposition table: state+prevFace -> largest depthRem seen.
const p2TT = new Map<number, number>();

// Phase-2 IDA* step: exact-depth search guided by the phase-2 heuristic.
// Failed states are recorded in the transposition table (post-order, so
// entries stay valid across IDA* iterations): state+prevFace -> largest
// depthRem proven to have no solution.
function dfs2(
  cp: number, ep: number, sp: number, depthRem: number,
  prevFace: number, path: number[], out: number[], depth: number,
): boolean {
  if (depthRem === 0) {
    if (cp === 0 && ep === 0 && sp === 0) { out.push(...path); return true; }
    return false;
  }
  if (++nodeCount > nodeBudget) { aborted = true; return false; }
  if (nodeCount - p2StartNode > p2NodeCap) { p2Aborted = true; return false; }
  const ttKey = ((cp * N_EPERM + ep) * N_SPERM + sp) * 8 + (prevFace + 1);
  const ttSeen = p2TT.get(ttKey);
  if (ttSeen !== undefined && ttSeen >= depthRem) return false;
  const keys = buf2Key[depth], moves = buf2Move[depth];
  const cps = buf2Cp[depth], eps = buf2Ep[depth], sps = buf2Sp[depth];
  let n = 0;
  for (let i = 0; i < 10; i++) {
    const m = P2_MOVES[i];
    const face = MOVE_FACE(m);
    if (!moveAllowed(face, prevFace)) continue;
    const ncp = cpermMove[cp * 10 + i], nep = epermMove[ep * 10 + i], nsp = spermMove[sp * 10 + i];
    const h = h2(ncp, nep, nsp);
    if (h > depthRem - 1) continue;
    // Insertion sort by (h, move); at the boundary, prefer a first move
    // that merges with the last phase-1 move.
    let key = h * 32 + m;
    if (depth === 0 && face === p2BoundaryFace) key -= 64;
    let j = n++;
    while (j > 0 && keys[j - 1] > key) {
      keys[j] = keys[j - 1]; moves[j] = moves[j - 1];
      cps[j] = cps[j - 1]; eps[j] = eps[j - 1]; sps[j] = sps[j - 1];
      j--;
    }
    keys[j] = key; moves[j] = m; cps[j] = ncp; eps[j] = nep; sps[j] = nsp;
  }
  for (let i = 0; i < n; i++) {
    path.push(moves[i]);
    if (dfs2(cps[i], eps[i], sps[i], depthRem - 1, MOVE_FACE(moves[i]), path, out, depth + 1)) return true;
    path.pop();
    if (aborted || p2Aborted) return false;
  }
  if (ttSeen === undefined || depthRem > ttSeen) p2TT.set(ttKey, depthRem);
  return false;
}

// Memoized phase-2 results: key -> optimal moves (when proven) plus a
// proven lower bound on the optimal phase-2 length.
const phase2Cache = new Map<number, { moves?: number[]; lb: number }>();

function solvePhase2Coords(cp: number, ep: number, sp: number, maxDepth: number, boundaryFace: number): number[] | null {
  const key = (cp * N_EPERM + ep) * N_SPERM + sp;
  const cached = phase2Cache.get(key);
  let lb = h2(cp, ep, sp);
  if (cached) {
    if (cached.moves) return cached.moves.length <= maxDepth ? cached.moves : null;
    if (cached.lb > maxDepth) return null;
    lb = Math.max(lb, cached.lb);
  }
  p2StartNode = nodeCount;
  p2Aborted = false;
  p2BoundaryFace = boundaryFace;
  p2TT.clear();
  for (let d = lb; d <= maxDepth; d++) {
    const out: number[] = [];
    if (dfs2(cp, ep, sp, d, -1, [], out, 0)) {
      if (phase2Cache.size > 1500000) phase2Cache.clear();
      phase2Cache.set(key, { moves: out, lb: d });
      return out;
    }
    if (aborted || p2Aborted) {
      // Iterations below d completed: optimal phase-2 length is >= d.
      if (phase2Cache.size > 1500000) phase2Cache.clear();
      phase2Cache.set(key, { lb: d });
      return null;
    }
  }
  if (phase2Cache.size > 1500000) phase2Cache.clear();
  phase2Cache.set(key, { lb: maxDepth + 1 });
  return null;
}

// Boundary-merge slack: merging at the phase boundary saves at most a
// few moves; allow phase 2 to run this far past the naive bound.
const MERGE_SLACK = 3;

function rank8(p: Int32Array): number {
  let rank = 0, used = 0;
  for (let i = 0; i < 8; i++) {
    const v = p[i];
    let c = 0;
    for (let b = 0; b < v; b++) if (!(used & (1 << b))) c++;
    rank += c * FACT[7 - i];
    used |= 1 << v;
  }
  return rank;
}
function rank4slice(p: Int32Array): number {
  let rank = 0, used = 0;
  for (let i = 0; i < 4; i++) {
    const v = p[8 + i] - 8;
    let c = 0;
    for (let b = 0; b < v; b++) if (!(used & (1 << b))) c++;
    rank += c * FACT[3 - i];
    used |= 1 << v;
  }
  return rank;
}
function evaluateG1(path: number[], initial: Cubie): void {
  const depth = path.length;
  const cp = rank8(stateCp[depth]), ep = rank8(stateEp[depth]), sp = rank4slice(stateEp[depth]);
  const bestLen = best ? best.length : Infinity;
  const h2v = h2(cp, ep, sp);
  if (path.length + h2v - MERGE_SLACK >= bestLen) return;
  const maxD2 = best ? bestLen - 1 - path.length + MERGE_SLACK : 18;
  const boundaryFace = path.length > 0 ? MOVE_FACE(path[path.length - 1]) : -1;
  const p2 = solvePhase2Coords(cp, ep, sp, maxD2, boundaryFace);
  if (p2) {
    const total = simplifyMoves([...path, ...p2]);
    if (!best || total.length < best.length) best = total;
  }
}

// Phase-1 IDA*: exact-depth search, iterated from the heuristic lower
// bound upward. Every G1 state reached is completed with an optimal
// phase 2; branches that cannot beat the incumbent total are pruned.
function dfs1(
  tw: number, fl: number, sl: number, cpc: number,
  depthRem: number, prevFace: number, path: number[], initial: Cubie, depth: number,
): void {
  if (aborted) return;
  if (++nodeCount > nodeBudget) { aborted = true; return; }
  const h = h1(tw, fl, sl);
  if (h > depthRem) return;
  if (best) {
    const lb = Math.max(h, pruneCorner18[cpc]);
    if (path.length + lb - MERGE_SLACK >= best.length) return;
  }
  if (h === 0) {
    evaluateG1(path, initial);
    if (aborted || depthRem === 0) return;
  } else if (depthRem === 0) {
    return;
  }
  const keys = buf1Key[depth], moves = buf1Move[depth];
  const tws = buf1Tw[depth], fls = buf1Fl[depth], sls = buf1Sl[depth];
  const cps = buf1Cp[depth];
  let n = 0;
  for (let m = 0; m < 18; m++) {
    const face = MOVE_FACE(m);
    if (!moveAllowed(face, prevFace)) continue;
    const ntw = twistMove[tw * 18 + m], nfl = flipMove[fl * 18 + m], nsl = sliceMove[sl * 18 + m];
    const nh = h1(ntw, nfl, nsl);
    if (nh > depthRem - 1) continue;
    const ncpc = cpermMove18[cpc * 18 + m];
    // Order by phase-1 heuristic, then by corner-permutation distance
    // under phase-2 moves (phase-2-friendliness), then move index.
    const key = (nh * 64 + pruneCorner[ncpc]) * 32 + m;
    let j = n++;
    while (j > 0 && keys[j - 1] > key) {
      keys[j] = keys[j - 1]; moves[j] = moves[j - 1];
      tws[j] = tws[j - 1]; fls[j] = fls[j - 1]; sls[j] = sls[j - 1];
      cps[j] = cps[j - 1];
      j--;
    }
    keys[j] = key; moves[j] = m;
    tws[j] = ntw; fls[j] = nfl; sls[j] = nsl;
    cps[j] = ncpc;
  }
  const curCp = stateCp[depth], curEp = stateEp[depth];
  const nxtCp = stateCp[depth + 1], nxtEp = stateEp[depth + 1];
  for (let i = 0; i < n; i++) {
    const mv = MOVES[moves[i]];
    for (let j = 0; j < 8; j++) nxtCp[j] = curCp[mv.cp[j]];
    for (let j = 0; j < 12; j++) nxtEp[j] = curEp[mv.ep[j]];
    path.push(moves[i]);
    dfs1(tws[i], fls[i], sls[i], cps[i], depthRem - 1, MOVE_FACE(moves[i]), path, initial, depth + 1);
    path.pop();
    if (aborted) return;
  }
}

interface SolveResult { moves: number[]; nodes: number; }

// Solve one cube within a node budget. With an incumbent, search only for
// a strictly shorter solution and return the incumbent if none is found.
function solveCubie(initial: Cubie, budgetNodes: number, incumbent?: number[]): SolveResult {
  initTables();
  const tw = twistCoord(initial.co), fl = flipCoord(initial.eo), sl = sliceCoord(initial.ep);
  const cpc = cpermCoord(initial.cp);
  const startH = h1(tw, fl, sl);
  for (let j = 0; j < 8; j++) stateCp[0][j] = initial.cp[j];
  for (let j = 0; j < 12; j++) stateEp[0][j] = initial.ep[j];
  let budget = budgetNodes;
  let totalNodes = 0;
  for (;;) {
    nodeBudget = budget;
    aborted = false;
    nodeCount = 0;
    best = incumbent ? [...incumbent] : null;
    for (let d1 = startH; d1 <= MAX_D1; d1++) {
      if (best && d1 >= best.length) break;
      dfs1(tw, fl, sl, cpc, d1, -1, [], initial, 0);
      if (aborted) break;
      if (best && best.length <= 14) break; // at par floor: max score
    }
    totalNodes += nodeCount;
    if (best) return { moves: simplifyMoves(best), nodes: totalNodes };
    // No solution inside the budget (valid cubes only reach here with a
    // tiny budget): retry larger rather than failing.
    budget = Math.max(budget * 4, 2000000);
  }
}

// Set-level allocation: pass 1 solves every cube cheaply; improvement
// rounds spend the remaining pool on the longest solutions first,
// alternating cube / inverse-cube search with escalating budgets.
function solveSet(cubies: Cubie[]): number[][] {
  initTables();
  // Fixed node budgets (never the wall clock): a 10-cube set spends at
  // most 14M search nodes. The phase-2 cap of 800 nodes per G1 state
  // keeps aborted phase-2 proofs cheap so the pool explores far more
  // phase-1 paths; incremental cubie state and the two-table phase-1
  // heuristic keep wall time low. The final set is a fresh draw that
  // can run slower, so the pool is calibrated to finish within about
  // a third of the 60 s graded wall (a timeout scores nothing).
  const pass1Budget = 600000;
  const totalPool = Math.max(14000000, cubies.length * 1400000);
  const solutions: number[][] = new Array(cubies.length);
  let used = 0;
  for (let i = 0; i < cubies.length; i++) {
    const r = solveCubie(cubies[i], pass1Budget);
    solutions[i] = r.moves;
    used += r.nodes;
    // Pass 1 also tries the inverse cube; keep the shorter incumbent.
    const inv = solveCubie(cubieInverse(cubies[i]), pass1Budget, invertSolution(r.moves));
    used += inv.nodes;
    const invMoves = invertSolution(inv.moves);
    if (invMoves.length < solutions[i].length) solutions[i] = invMoves;
  }
  let remaining = totalPool - used;
  const roundBudgets = [1500000, 3500000, 8000000, 18000000, 40000000];
  for (let round = 0; round < roundBudgets.length && remaining > 0; round++) {
    const order = cubies
      .map((_, i) => i)
      .filter((i) => solutions[i].length > 14)
      .sort((a, b) => solutions[b].length - solutions[a].length || a - b);
    if (order.length === 0) break;
    let progressed = false;
    for (const i of order) {
      if (remaining <= 0) break;
      const b = Math.min(roundBudgets[round], remaining);
      let candidate: number[];
      let nodes: number;
      if (round % 2 === 1) {
        const inv = cubieInverse(cubies[i]);
        const r = solveCubie(inv, b, invertSolution(solutions[i]));
        candidate = invertSolution(r.moves);
        nodes = r.nodes;
      } else {
        const r = solveCubie(cubies[i], b, solutions[i]);
        candidate = r.moves;
        nodes = r.nodes;
      }
      remaining -= nodes;
      if (candidate.length < solutions[i].length) {
        solutions[i] = candidate;
        progressed = true;
      }
    }
    if (!progressed && round >= 3) break;
  }
  return solutions;
}

// ---------------------------------------------------------------------------
// Facelet <-> cubie conversion. Facelet order U,R,F,D,L,B, 9 each.
// ---------------------------------------------------------------------------

const CORNER_FACELET: number[][] = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET: number[][] = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLORS: string[][] = [
  ["U", "R", "F"], ["U", "F", "L"], ["U", "L", "B"], ["U", "B", "R"],
  ["D", "F", "R"], ["D", "L", "F"], ["D", "B", "L"], ["D", "R", "B"],
];
const EDGE_COLORS: string[][] = [
  ["U", "R"], ["U", "F"], ["U", "L"], ["U", "B"],
  ["D", "R"], ["D", "F"], ["D", "L"], ["D", "B"],
  ["F", "R"], ["F", "L"], ["B", "L"], ["B", "R"],
];

function permParity(p: number[]): number {
  let inv = 0;
  for (let i = 0; i < p.length; i++) {
    for (let j = i + 1; j < p.length; j++) if (p[j] < p[i]) inv++;
  }
  return inv % 2;
}

// A cube is solvable iff both permutations are genuine, corner twists sum
// to 0 mod 3, edge flips sum to 0 mod 2, and permutation parities match.
function validateCubie(c: Cubie): void {
  const seenC = new Set(c.cp), seenE = new Set(c.ep);
  if (seenC.size !== 8 || seenE.size !== 12) throw new Error("unsolvable cube: duplicate cubie");
  if (c.co.reduce((a, b) => a + b, 0) % 3 !== 0) throw new Error("unsolvable cube: corner twist");
  if (c.eo.reduce((a, b) => a + b, 0) % 2 !== 0) throw new Error("unsolvable cube: edge flip");
  if (permParity(c.cp) !== permParity(c.ep)) throw new Error("unsolvable cube: parity");
}

function faceletToCubie(raw: string): Cubie {
  const s = raw.toUpperCase().replace(/[^URFDLB]/g, "");
  if (s.length !== 54) throw new Error(`facelet string must have 54 stickers, got ${s.length}`);
  // Remap colors by centers so any color scheme rotation works.
  const centers = [s[4], s[13], s[22], s[31], s[40], s[49]];
  if (new Set(centers).size !== 6) throw new Error("invalid cube: duplicate centers");
  const faces = ["U", "R", "F", "D", "L", "B"];
  const map = new Map<string, string>();
  centers.forEach((c, i) => map.set(c, faces[i]));
  const f = [...s].map((ch) => map.get(ch) ?? ch);
  const cubie = identityCubie();
  for (let i = 0; i < 8; i++) {
    const cols = CORNER_FACELET[i].map((idx) => f[idx]);
    const set = [...cols].sort().join("");
    const c = CORNER_COLORS.findIndex((cc) => [...cc].sort().join("") === set);
    if (c < 0) throw new Error(`invalid corner at position ${i}: ${cols.join("")}`);
    cubie.cp[i] = c;
    cubie.co[i] = cols.findIndex((col) => col === "U" || col === "D");
  }
  for (let i = 0; i < 12; i++) {
    const cols = EDGE_FACELET[i].map((idx) => f[idx]);
    const set = [...cols].sort().join("");
    const e = EDGE_COLORS.findIndex((cc) => [...cc].sort().join("") === set);
    if (e < 0) throw new Error(`invalid edge at position ${i}: ${cols.join("")}`);
    cubie.ep[i] = e;
    const primary = e < 8 ? ["U", "D"] : ["F", "B"];
    cubie.eo[i] = primary.includes(cols[0]) ? 0 : 1;
  }
  validateCubie(cubie);
  return cubie;
}

function cubieToFacelet(cubie: Cubie): string {
  const f = new Array(54).fill("?");
  const centers = ["U", "R", "F", "D", "L", "B"];
  centers.forEach((c, i) => { f[i * 9 + 4] = c; });
  for (let i = 0; i < 8; i++) {
    const c = cubie.cp[i], o = cubie.co[i];
    for (let j = 0; j < 3; j++) {
      f[CORNER_FACELET[i][(j + o) % 3]] = CORNER_COLORS[c][j];
    }
  }
  for (let i = 0; i < 12; i++) {
    const e = cubie.ep[i], o = cubie.eo[i];
    f[EDGE_FACELET[i][o]] = EDGE_COLORS[e][0];
    f[EDGE_FACELET[i][1 - o]] = EDGE_COLORS[e][1];
  }
  return f.join("");
}

function applyMovesToCubie(cubie: Cubie, moves: number[]): Cubie {
  let s = cubie;
  for (const m of moves) s = applyCubieMove(s, MOVES[m]);
  return s;
}
function isSolved(c: Cubie): boolean {
  return c.cp.every((v, i) => v === i) && c.co.every((v) => v === 0)
    && c.ep.every((v, i) => v === i) && c.eo.every((v) => v === 0);
}

// ---------------------------------------------------------------------------
// Self-test
// ---------------------------------------------------------------------------

function selftest(): void {
  const t0 = Date.now();
  initTables();
  console.log(`tables built in ${Date.now() - t0} ms`);
  // Move sanity: quarter x4 = identity, sexy move x6 = identity.
  let s = identityCubie();
  for (let i = 0; i < 4; i++) s = applyCubieMove(s, MOVES[1 * 3]);
  console.log("R x4 identity:", isSolved(s));
  const sexy = [1 * 3, 0, 1 * 3 + 2, 0 + 2]; // R U R' U'
  s = identityCubie();
  for (let r = 0; r < 6; r++) s = applyMovesToCubie(s, sexy);
  console.log("(R U R' U') x6 identity:", isSolved(s));
  // Inverse round-trip.
  const scr = applyMovesToCubie(identityCubie(), [3, 0, 8, 13, 1, 17, 4, 10]);
  const inv = cubieInverse(scr);
  console.log("inverse round-trip identity:", isSolved(applyCubieMove(scr, inv)));
  // Unsolvable rejection: single edge flip and single corner twist.
  const solvedFacelet = cubieToFacelet(identityCubie());
  const flipped = solvedFacelet.split("");
  [flipped[5], flipped[10]] = [flipped[10], flipped[5]];
  let rejected = false;
  try { faceletToCubie(flipped.join("")); } catch { rejected = true; }
  console.log("single edge flip rejected:", rejected);
  const twisted = solvedFacelet.split("");
  const tmp = twisted[8]; twisted[8] = twisted[9]; twisted[9] = twisted[20]; twisted[20] = tmp;
  rejected = false;
  try { faceletToCubie(twisted.join("")); } catch { rejected = true; }
  console.log("single corner twist rejected:", rejected);
  // Kociemba example.
  const example = "DUUBULDBFRBFRRULLLBRDFFFBLURDBFDFDRFRULBLUFDURRBLBDUDL";
  const exCubie = faceletToCubie(example);
  const exSol = solveSet([exCubie])[0];
  console.log(
    `kociemba example: ${exSol.length} moves, verified=${isSolved(applyMovesToCubie(exCubie, exSol))}: ${exSol.map(moveName).join(" ")}`,
  );
  // Random scrambles through the set solver.
  let rngState = 123456789;
  const rnd = () => (rngState = (rngState * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const N = 20;
  const cubies: Cubie[] = [];
  const facelets: string[] = [];
  const scrLens: number[] = [];
  for (let t = 0; t < N; t++) {
    const scrLen = 16 + Math.floor(rnd() * 3);
    const moves: number[] = [];
    let prevFace = -1;
    for (let i = 0; i < scrLen; i++) {
      let face: number;
      do { face = Math.floor(rnd() * 6); } while (face === prevFace);
      prevFace = face;
      moves.push(face * 3 + Math.floor(rnd() * 3));
    }
    const scrambled = applyMovesToCubie(identityCubie(), moves);
    const facelet = cubieToFacelet(scrambled);
    facelets.push(facelet);
    scrLens.push(scrLen);
    cubies.push(faceletToCubie(facelet));
  }
  const t1 = Date.now();
  const solutions = solveSet(cubies);
  const elapsed = Date.now() - t1;
  let totalLen = 0, maxLen = 0, allOk = true;
  solutions.forEach((sol, t) => {
    const ok = isSolved(applyMovesToCubie(cubies[t], sol));
    if (!ok) allOk = false;
    totalLen += sol.length;
    maxLen = Math.max(maxLen, sol.length);
    console.log(
      `cube ${t + 1}: scramble ${scrLens[t]} -> solution ${sol.length} moves, verified=${ok} facelet=${facelets[t]}: ${sol.map(moveName).join(" ")}`,
    );
  });
  console.log(
    `summary: n=${N} allVerified=${allOk} avgLen=${(totalLen / N).toFixed(2)} maxLen=${maxLen} ` +
    `solveMs=${elapsed} perCubeMs=${(elapsed / N).toFixed(1)}`,
  );
}

// ---------------------------------------------------------------------------
// Main: kit mode (/input -> /output), else argv / files / stdin.
// ---------------------------------------------------------------------------

function extractFacelets(text: string): string[] {
  const direct = text.toUpperCase().match(/[URFDLB]{54}/g);
  if (direct && direct.length > 0) return direct;
  const stripped = text.toUpperCase().replace(/[^URFDLB]/g, "");
  const out: string[] = [];
  for (let i = 0; i + 54 <= stripped.length; i += 54) out.push(stripped.slice(i, i + 54));
  return out;
}

function gatherInputs(): string[] {
  const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const fromArgs = args.flatMap((a) => extractFacelets(a));
  if (fromArgs.length > 0) return fromArgs;
  // Cube files first: reading stdin can block when it is an open pipe with
  // no writer closing it, so only fall back to stdin after file checks.
  const candidates = ["cube.txt", "cubes.txt", "input.txt", "cubes/cube.txt"];
  for (const c of candidates) {
    if (existsSync(c)) {
      const found = extractFacelets(readFileSync(c, "utf8"));
      if (found.length > 0) return found;
    }
  }
  const dirs = [".", "cubes"];
  for (const d of dirs) {
    try {
      const files = readdirSync(d).filter((f) => f.endsWith(".txt")).sort();
      const all: string[] = [];
      for (const f of files) all.push(...extractFacelets(readFileSync(join(d, f), "utf8")));
      if (all.length > 0) return all;
    } catch { /* ignore */ }
  }
  if (!process.stdin.isTTY) {
    try {
      const stdin = readFileSync(0, "utf8");
      const fromStdin = extractFacelets(stdin);
      if (fromStdin.length > 0) return fromStdin;
    } catch { /* no stdin */ }
  }
  return [];
}

function solveFacelets(facelets: string[]): string[] {
  const cubies: (Cubie | null)[] = facelets.map((f) => {
    try { return faceletToCubie(f); } catch { return null; }
  });
  const valid = cubies.filter((c): c is Cubie => c !== null);
  const solutions = solveSet(valid);
  let k = 0;
  return cubies.map((c) => (c === null ? "" : solutions[k++].map(moveName).join(" ")));
}

function main(): void {
  if (process.argv.includes("--selftest")) { selftest(); return; }
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  let ids: string[] = [];
  try {
    ids = readdirSync(inputDir).filter((id) => existsSync(join(inputDir, id, "cube.txt"))).sort();
  } catch { ids = []; }
  if (ids.length > 0) {
    const facelets = ids.map(
      (id) => extractFacelets(readFileSync(join(inputDir, id, "cube.txt"), "utf8"))[0] ?? "",
    );
    const solutions = solveFacelets(facelets);
    ids.forEach((id, i) => {
      mkdirSync(join(outputDir, id), { recursive: true });
      writeFileSync(join(outputDir, id, "solution.txt"), solutions[i] + "\n");
    });
    return;
  }
  const inputs = gatherInputs();
  if (inputs.length === 0) {
    console.error("no cube instances found (argv, stdin, or cube.txt)");
    process.exit(1);
  }
  process.stdout.write(solveFacelets(inputs).join("\n") + "\n");
}

main();
