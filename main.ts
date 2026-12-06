// Rubik's Cube solver — two-phase Kociemba algorithm (half-turn metric).
//
// Input contract (robust):
//   - argv: one or more 54-letter facelet strings (Kociemba order U,R,F,D,L,B)
//   - stdin: facelet strings, one per line / whitespace separated
//   - cube.txt (or cubes.txt / input.txt / *.txt) in the working directory
// Output: one solution per line, moves space separated, e.g. "R U R' U' F2".
// An already-solved cube prints an empty line.
//
// Flags: --selftest runs internal verification (random scrambles).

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
function moveName(m: number): string {
  const p = (m % 3) + 1;
  return FACE_NAME[MOVE_FACE(m)] + (p === 2 ? "2" : p === 3 ? "'" : "");
}
// Phase-2 moves: U,U2,U',D,D2,D',R2,L2,F2,B2
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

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
let cpermMove18: Uint16Array, pruneCorner: Int16Array, pruneCorner18: Int16Array;
let pruneTS: Int16Array, pruneFS: Int16Array, pruneCS: Int16Array, pruneES: Int16Array;
let tablesReady = false;
let tableMs = 0;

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

function initTables(): void {
  if (tablesReady) return;
  const t0 = Date.now();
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
  for (let p = 0; p < N_CPERM; p++) {
    const cp = permUnrank(p, 8);
    for (let i = 0; i < 10; i++) {
      const mv = MOVES[P2_MOVES[i]];
      for (let j = 0; j < 8; j++) cp2[j] = cp[mv.cp[j]];
      cpermMove[p * 10 + i] = cpermCoord(cp2);
    }
  }
  epermMove = new Uint16Array(N_EPERM * 10);
  for (let p = 0; p < N_EPERM; p++) {
    const perm = permUnrank(p, 8);
    const ep = [...perm, 8, 9, 10, 11];
    for (let i = 0; i < 10; i++) {
      const mv = MOVES[P2_MOVES[i]];
      for (let j = 0; j < 12; j++) ep2[j] = ep[mv.ep[j]];
      epermMove[p * 10 + i] = epermCoord(ep2);
    }
  }
  spermMove = new Uint16Array(N_SPERM * 10);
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
  // Corner-permutation move table for all 18 moves + corner-only distance
  // under phase-2 moves; used to order phase-1 moves toward states whose
  // phase 2 is short.
  cpermMove18 = new Uint16Array(N_CPERM * 18);
  for (let p = 0; p < N_CPERM; p++) {
    const cp = permUnrank(p, 8);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m];
      for (let j = 0; j < 8; j++) cp2[j] = cp[mv.cp[j]];
      cpermMove18[p * 18 + m] = cpermCoord(cp2);
    }
  }
  pruneCorner = new Int16Array(N_CPERM).fill(-1);
  {
    const queue = new Int32Array(N_CPERM);
    let head = 0, tail = 0;
    pruneCorner[0] = 0;
    queue[tail++] = 0;
    while (head < tail) {
      const cur = queue[head++];
      const d = pruneCorner[cur] + 1;
      for (let i = 0; i < 10; i++) {
        const n = cpermMove[cur * 10 + i];
        if (pruneCorner[n] < 0) { pruneCorner[n] = d; queue[tail++] = n; }
      }
    }
  }
  // Corner-permutation distance under all 18 moves: a lower bound on the
  // total remaining moves from any state, used to prune deep phase-1 search.
  pruneCorner18 = new Int16Array(N_CPERM).fill(-1);
  {
    const queue = new Int32Array(N_CPERM);
    let head = 0, tail = 0;
    pruneCorner18[0] = 0;
    queue[tail++] = 0;
    while (head < tail) {
      const cur = queue[head++];
      const d = pruneCorner18[cur] + 1;
      for (let m = 0; m < 18; m++) {
        const n = cpermMove18[cur * 18 + m];
        if (pruneCorner18[n] < 0) { pruneCorner18[n] = d; queue[tail++] = n; }
      }
    }
  }
  tableMs = Date.now() - t0;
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

function dfs2(
  cp: number, ep: number, sp: number, depthRem: number,
  prevFace: number, path: number[], out: number[],
): boolean {
  if (depthRem === 0) {
    if (cp === 0 && ep === 0 && sp === 0) { out.push(...path); return true; }
    return false;
  }
  if ((++nodeCount & 0x3fff) === 0 && nodeCount > nodeBudget) { aborted = true; return false; }
  const cands: [number, number, number, number, number][] = [];
  for (let i = 0; i < 10; i++) {
    const m = P2_MOVES[i];
    const face = MOVE_FACE(m);
    if (!moveAllowed(face, prevFace)) continue;
    const ncp = cpermMove[cp * 10 + i], nep = epermMove[ep * 10 + i], nsp = spermMove[sp * 10 + i];
    const h = h2(ncp, nep, nsp);
    if (h <= depthRem - 1) cands.push([h, m, ncp, nep, nsp]);
  }
  cands.sort((a, b) => a[0] - b[0]);
  for (const [, m, ncp, nep, nsp] of cands) {
    path.push(m);
    if (dfs2(ncp, nep, nsp, depthRem - 1, MOVE_FACE(m), path, out)) return true;
    path.pop();
    if (aborted) return false;
  }
  return false;
}

// Memoized phase-2 optima: key -> moves (optimal) or lower bound marker.
const phase2Cache = new Map<number, { moves: number[] } | { lb: number }>();

function solvePhase2(cubie: Cubie, maxDepth: number): number[] | null {
  const cp = cpermCoord(cubie.cp), ep = epermCoord(cubie.ep), sp = spermCoord(cubie.ep);
  const key = (cp * N_EPERM + ep) * N_SPERM + sp;
  const cached = phase2Cache.get(key);
  if (cached) {
    if ("moves" in cached) return cached.moves.length <= maxDepth ? cached.moves : null;
    if (cached.lb > maxDepth) return null;
  }
  const startH = h2(cp, ep, sp);
  for (let d = startH; d <= maxDepth; d++) {
    const out: number[] = [];
    if (dfs2(cp, ep, sp, d, -1, [], out)) {
      phase2Cache.set(key, { moves: out });
      return out;
    }
    if (aborted) return null;
  }
  phase2Cache.set(key, { lb: maxDepth + 1 });
  return null;
}

function dfs1(
  tw: number, fl: number, sl: number, cpc: number, depthRem: number,
  prevFace: number, path: number[], initial: Cubie,
): void {
  if (aborted) return;
  if ((++nodeCount & 0x3fff) === 0 && nodeCount > nodeBudget) { aborted = true; return; }
  const h = h1(tw, fl, sl);
  if (h > depthRem) return;
  if (best && path.length + pruneCorner18[cpc] >= best.length) return;
  if (depthRem === 0) {
    if (h !== 0) return;
    let cubie = initial;
    for (const m of path) cubie = applyCubieMove(cubie, MOVES[m]);
    const bestLen = best ? best.length : Infinity;
    const h2v = h2(cpermCoord(cubie.cp), epermCoord(cubie.ep), spermCoord(cubie.ep));
    if (path.length + h2v >= bestLen) return;
    const maxD2 = best ? bestLen - 1 - path.length : 18;
    const p2 = solvePhase2(cubie, maxD2);
    if (p2) {
      const total = [...path, ...p2];
      if (!best || total.length < best.length) best = total;
    }
    return;
  }
  const cands: [number, number, number, number, number, number, number][] = [];
  for (let m = 0; m < 18; m++) {
    const face = MOVE_FACE(m);
    if (!moveAllowed(face, prevFace)) continue;
    const ntw = twistMove[tw * 18 + m], nfl = flipMove[fl * 18 + m], nsl = sliceMove[sl * 18 + m];
    const nh = h1(ntw, nfl, nsl);
    if (nh > depthRem - 1) continue;
    const ncpc = cpermMove18[cpc * 18 + m];
    cands.push([nh, pruneCorner[ncpc], m, ntw, nfl, nsl, ncpc]);
  }
  cands.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (const [, , m, ntw, nfl, nsl, ncpc] of cands) {
    path.push(m);
    dfs1(ntw, nfl, nsl, ncpc, depthRem - 1, MOVE_FACE(m), path, initial);
    path.pop();
    if (aborted) return;
  }
}

function solveCubie(initial: Cubie, budgetNodes: number): number[] {
  initTables();
  const tw = twistCoord(initial.co), fl = flipCoord(initial.eo), sl = sliceCoord(initial.ep);
  const cpc = cpermCoord(initial.cp);
  const startH = h1(tw, fl, sl);
  let budget = budgetNodes;
  for (;;) {
    nodeBudget = budget;
    aborted = false;
    nodeCount = 0;
    best = null;
    for (let d1 = startH; d1 <= 14; d1++) {
      if (best && d1 >= best.length) break;
      dfs1(tw, fl, sl, cpc, d1, -1, [], initial);
      if (aborted) break;
      if (best && best.length <= 15) break;
    }
    if (best) return best;
    // No solution inside the budget (should not happen for valid cubes):
    // retry with a larger budget rather than failing.
    budget = Math.max(budget * 4, 2000000);
  }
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

function faceletToCubie(raw: string): Cubie {
  const s = raw.toUpperCase().replace(/[^URFDLB]/g, "");
  if (s.length !== 54) throw new Error(`facelet string must have 54 stickers, got ${s.length}`);
  // Remap colors by centers so any color scheme rotation works.
  const centers = [s[4], s[13], s[22], s[31], s[40], s[49]];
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

function solveFacelet(facelet: string, budgetNodes: number): string {
  const cubie = faceletToCubie(facelet);
  const moves = solveCubie(cubie, budgetNodes);
  return moves.map(moveName).join(" ");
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
  initTables();
  console.log(`tables built in ${tableMs} ms`);
  // Move sanity: quarter x4 = identity, sexy move x6 = identity.
  let s = identityCubie();
  for (let i = 0; i < 4; i++) s = applyCubieMove(s, MOVES[1 * 3]);
  console.log("R x4 identity:", isSolved(s));
  const sexy = [1 * 3, 0, 1 * 3 + 2, 0 + 2]; // R U R' U'
  s = identityCubie();
  for (let r = 0; r < 6; r++) s = applyMovesToCubie(s, sexy);
  console.log("(R U R' U') x6 identity:", isSolved(s));
  // Facelet round-trip on a scramble.
  const budget = Number(process.env.RUBIK_BUDGET_NODES ?? 1500000);
  let rngState = 123456789;
  const rnd = () => (rngState = (rngState * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const N = Number(process.env.RUBIK_TEST_N ?? 20);
  let totalLen = 0, maxLen = 0, allOk = true;
  const t0 = Date.now();
  const lens: number[] = [];
  for (let t = 0; t < N; t++) {
    const scrLen = 16 + Math.floor(rnd() * 3);
    const scr: number[] = [];
    let prevFace = -1;
    for (let i = 0; i < scrLen; i++) {
      let face: number;
      do { face = Math.floor(rnd() * 6); } while (face === prevFace);
      prevFace = face;
      scr.push(face * 3 + Math.floor(rnd() * 3));
    }
    const scrambled = applyMovesToCubie(identityCubie(), scr);
    const facelet = cubieToFacelet(scrambled);
    const parsed = faceletToCubie(facelet);
    const sol = solveCubie(parsed, budget);
    const ok = isSolved(applyMovesToCubie(parsed, sol));
    if (!ok) allOk = false;
    totalLen += sol.length;
    maxLen = Math.max(maxLen, sol.length);
    lens.push(sol.length);
    console.log(
      `cube ${t + 1}: scramble ${scrLen} -> solution ${sol.length} moves, verified=${ok} facelet=${facelet}: ${sol.map(moveName).join(" ")}`,
    );
  }
  const elapsed = Date.now() - t0;
  console.log(
    `summary: n=${N} allVerified=${allOk} avgLen=${(totalLen / N).toFixed(2)} maxLen=${maxLen} ` +
    `totalMs=${elapsed} perCubeMs=${(elapsed / N).toFixed(1)} budgetNodes=${budget}`,
  );
}

// ---------------------------------------------------------------------------
// Main: gather inputs from argv, stdin, or cube files.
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

function main(): void {
  if (process.argv.includes("--selftest")) { selftest(); return; }
  // Deterministic work budget: node counts, never the wall clock, so two
  // executions on the same set produce byte-identical output.
  const budget = Number(process.env.RUBIK_BUDGET_NODES ?? 1500000);
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  let ids: string[] = [];
  try {
    ids = readdirSync(inputDir).filter((id) => existsSync(join(inputDir, id, "cube.txt"))).sort();
  } catch { ids = []; }
  if (ids.length > 0) {
    for (const id of ids) {
      const facelet = extractFacelets(readFileSync(join(inputDir, id, "cube.txt"), "utf8"))[0] ?? "";
      let solution = "";
      try { solution = solveFacelet(facelet, budget); } catch { solution = ""; }
      mkdirSync(join(outputDir, id), { recursive: true });
      writeFileSync(join(outputDir, id, "solution.txt"), solution + "\n");
    }
    return;
  }
  const inputs = gatherInputs();
  if (inputs.length === 0) {
    console.error("no cube instances found (argv, stdin, or cube.txt)");
    process.exit(1);
  }
  const out: string[] = [];
  for (const input of inputs) out.push(solveFacelet(input, budget));
  process.stdout.write(out.join("\n") + "\n");
}

main();
