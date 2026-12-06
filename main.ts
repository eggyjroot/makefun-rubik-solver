// Rubik solver glue: facelet parsing + WASM search core allocation.
import { readFileSync, existsSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { join } from "node:path";

interface Cubie { cp: number[]; co: number[]; ep: number[]; eo: number[]; }

function identityCubie(): Cubie {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: new Array(12).fill(0),
  };
}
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
    const p = (m % 3) + 1;
    out.push(((m / 3) | 0) * 3 + (p === 2 ? 1 : 3 - p));
  }
  return out;
}
const FACE_NAME = ["U", "R", "F", "D", "L", "B"];
function moveName(m: number): string {
  const p = (m % 3) + 1;
  return FACE_NAME[(m / 3) | 0] + (p === 2 ? "2" : p === 3 ? "'" : "");
}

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

// WASM core ------------------------------------------------------------------
const WASM_B64 =
  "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";

const wasmBytes = inflateSync(Buffer.from(WASM_B64, "base64"));
const wasmModule = new WebAssembly.Module(wasmBytes);
const wasm = new WebAssembly.Instance(wasmModule, {
  env: {
    abort: (_m: number, _f: number, line: number, col: number) => {
      throw new Error(`wasm abort at ${line}:${col}`);
    },
  },
}).exports as any;

const tInit0 = Date.now();
wasm.init();
const initMs = Date.now() - tInit0;
if (process.env.P2CAP) wasm.setP2Cap(parseInt(process.env.P2CAP));

function solveWasm(cubie: Cubie, budget: number, incumbent: number[] | null): { moves: number[]; nodes: number } | null {
  const mem = new Int32Array(wasm.memory.buffer);
  const cubeOff = wasm.cubePtr() / 4;
  const solOff = wasm.solPtr() / 4;
  for (let i = 0; i < 8; i++) { mem[cubeOff + i] = cubie.cp[i]; mem[cubeOff + 8 + i] = cubie.co[i]; }
  for (let i = 0; i < 12; i++) { mem[cubeOff + 16 + i] = cubie.ep[i]; mem[cubeOff + 28 + i] = cubie.eo[i]; }
  if (incumbent) for (let i = 0; i < incumbent.length; i++) mem[solOff + i] = incumbent[i];
  const len = wasm.solve(budget, incumbent ? incumbent.length : 0);
  const nodes = wasm.nodesUsed();
  if (len < 0) return null;
  const mem2 = new Int32Array(wasm.memory.buffer);
  const moves: number[] = [];
  for (let i = 0; i < len; i++) moves.push(mem2[solOff + i]);
  return { moves, nodes };
}

function solveSet(cubies: Cubie[]): number[][] {
  const pool = process.env.POOLNODES ? parseInt(process.env.POOLNODES) : 34000000;
  const pass1Budget = process.env.PASS1 ? parseInt(process.env.PASS1) : 600000;
  wasm.setP2Cap(process.env.P2CAP ? parseInt(process.env.P2CAP) : 800);
  const solutions: number[][] = new Array(cubies.length);
  let used = 0;
  for (let i = 0; i < cubies.length; i++) {
    let r = solveWasm(cubies[i], pass1Budget, null);
    let b = pass1Budget;
    while (!r) {
      b *= 4;
      r = solveWasm(cubies[i], b, null);
    }
    solutions[i] = r.moves;
    used += r.nodes;
    const inv = solveWasm(cubieInverse(cubies[i]), pass1Budget, invertSolution(r.moves));
    if (inv) {
      used += inv.nodes;
      const invMoves = invertSolution(inv.moves);
      if (invMoves.length < solutions[i].length) solutions[i] = invMoves;
    }
  }
  if (process.env.RUBIK_DEBUG) {
    console.error(JSON.stringify({ pass1Used: used, lens: solutions.map((x) => x.length) }));
  }
  if (process.env.DIAGBB) {
    const bbBudget = parseInt(process.env.DIAGBB);
    wasm.setMode(process.env.MODE ? parseInt(process.env.MODE) : 1);
    wasm.setP2Cap(200000);
    for (let i = 0; i < cubies.length; i++) {
      const ab0 = wasm.statP2Aborts();
      const g0 = wasm.statG1Count();
      const r = solveWasm(cubies[i], bbBudget, solutions[i]);
      console.error(JSON.stringify({
        cube: i, before: solutions[i].length, after: r ? r.moves.length : -1,
        nodes: r ? r.nodes : -1, aborted: wasm.wasAborted(),
        p2Aborts: wasm.statP2Aborts() - ab0, g1: wasm.statG1Count() - g0,
      }));
      if (r && r.moves.length < solutions[i].length) solutions[i] = r.moves;
    }
    return solutions;
  }
  let remaining = pool - used;
  wasm.setMode(1);
  wasm.setP2Cap(process.env.BBCAP ? parseInt(process.env.BBCAP) : 100000);
  const gainPerMove = (len: number) => (1600 * 225) / (len * len * len);
  const lbs: number[] = cubies.map((c) => {
    const mem = new Int32Array(wasm.memory.buffer);
    const o = wasm.cubePtr() / 4;
    for (let i = 0; i < 8; i++) { mem[o + i] = c.cp[i]; mem[o + 8 + i] = c.co[i]; }
    for (let i = 0; i < 12; i++) { mem[o + 16 + i] = c.ep[i]; mem[o + 28 + i] = c.eo[i]; }
    return wasm.cubeLB();
  });
  const weights = cubies.map((_, i) => Math.pow(Math.max(0, solutions[i].length - 14), 2) * gainPerMove(solutions[i].length));
  const order = cubies.map((_, i) => i).filter((i) => weights[i] > 0).sort((a, b) => weights[b] - weights[a] || a - b).slice(0, 5);
  const probeBudget = 800000;
  const g1rate = new Map<number, number>();
  for (const i of order) {
    if (remaining <= 0) break;
    const b = Math.min(remaining, probeBudget);
    wasm.clearTT();
    const g0 = wasm.statG1Count();
    const r = solveWasm(cubies[i], b, solutions[i]);
    if (!r) continue;
    remaining -= r.nodes;
    g1rate.set(i, (wasm.statG1Count() - g0) / Math.max(1, r.nodes));
    if (r.moves.length < solutions[i].length) solutions[i] = r.moves;
    if (process.env.RUBIK_DEBUG) {
      console.error(JSON.stringify({ probe: i, budget: b, nodes: r.nodes, len: solutions[i].length, g1rate: +(g1rate.get(i) || 0).toFixed(4), aborted: wasm.wasAborted() }));
    }
  }
  const r2order = [...order].sort((a, b) => (g1rate.get(b) || 0) * gainPerMove(solutions[b].length) - (g1rate.get(a) || 0) * gainPerMove(solutions[a].length) || a - b);
  const mainBudgets = [8000000, 10000000];
  for (let rank = 0; rank < Math.min(mainBudgets.length, r2order.length); rank++) {
    const i = r2order[rank];
    if (remaining <= 0) break;
    const b = Math.min(remaining, mainBudgets[rank]);
    if (b <= 0) continue;
    wasm.clearTT();
    const r = solveWasm(cubies[i], b, solutions[i]);
    if (!r) continue;
    remaining -= r.nodes;
    if (r.moves.length < solutions[i].length) solutions[i] = r.moves;
    if (process.env.RUBIK_DEBUG) {
      console.error(JSON.stringify({ main: i, budget: b, nodes: r.nodes, len: solutions[i].length, aborted: wasm.wasAborted() }));
    }
  }
  if (process.env.RUBIK_DEBUG) {
    console.error(JSON.stringify({ initMs, totalNodes: pool - remaining, lens: solutions.map((x) => x.length) }));
  }
  return solutions;
}

// Kit main -------------------------------------------------------------------

function extractFacelets(text: string): string[] {
  const direct = text.toUpperCase().match(/[URFDLB]{54}/g);
  if (direct && direct.length > 0) return direct;
  const stripped = text.toUpperCase().replace(/[^URFDLB]/g, "");
  const out: string[] = [];
  for (let i = 0; i + 54 <= stripped.length; i += 54) out.push(stripped.slice(i, i + 54));
  return out;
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
  const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const inputs = args.flatMap((a) => extractFacelets(a));
  if (inputs.length === 0) {
    console.error("no cube instances found (argv or /input)");
    process.exit(1);
  }
  process.stdout.write(solveFacelets(inputs).join("\n") + "\n");
}

main();
