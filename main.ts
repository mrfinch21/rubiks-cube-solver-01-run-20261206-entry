// Rubik's Cube solver — Kociemba two-phase search, original implementation.
//
// Reads /input/<id>/cube.txt (a 54-letter Kociemba facelet string, faces
// U R F D L B) and writes /output/<id>/solution.txt with a move string in
// the half-turn metric. One run answers the whole set (10 instances).
//
// Method: phase 1 brings the cube into the subgroup G1 (all edges and
// corners oriented, E-slice edges in the E slice); phase 2 solves inside
// G1. Both phases are IDA* over precomputed move and pruning tables (all
// tables are computed at startup by breadth-first search, so the entry
// ships no lookup data). The search first finds any solution of at most
// 22 moves, then tries shorter and shorter total lengths until one fails,
// keeping the shortest found. The search is bounded by node counts, never
// by the wall clock, so two executions write the same bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------- cube model ----------
// Corners URF, UFL, ULB, UBR, DFR, DLF, DBL, DRB (0..7);
// edges UR, UF, UL, UB, DR, DF, DL, DB, FR, FL, BL, BR (0..11).
// A move is a face letter for a clockwise quarter turn as seen looking at
// that face, with 2 for a half turn or ' for a counter-clockwise quarter
// turn. Move number m = face * 3 + power (power 0 quarter, 1 half, 2 ccw),
// faces in the order U, R, F, D, L, B.
const FACES = 'URFDLB';
// The six clockwise quarter turns as cubie permutations + orientation
// deltas: cp[to] is the corner that moves into position `to`, co[to] the
// orientation added there; same for edges. (These six turns define the
// task's cube semantics.)
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];
// Full 12-edge permutation of each of the 18 moves (quarter turn applied
// power + 1 times), used to move edge arrays in the search.
const PM = [];
for (let m = 0; m < 18; m++) {
  const f = (m / 3) | 0;
  const times = (m % 3) + 1;
  let p = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  for (let t = 0; t < times; t++) {
    const q = new Array(12);
    for (let i = 0; i < 12; i++) q[i] = p[BASIC[f].ep[i]];
    p = q;
  }
  PM.push(p);
}
// Phase-2 moves: U, U2, U', D, D2, D' (faces U, D, any power) and the half
// turns R2, L2, F2, B2. These are exactly the moves that stay in G1.
const G1 = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const BINOM = [];
for (let n = 0; n <= 12; n++) {
  BINOM.push([]);
  for (let k = 0; k <= 12; k++) {
    BINOM[n][k] = k < 0 || k > n ? 0 : k === 0 || k === n ? 1 : BINOM[n - 1][k - 1] + BINOM[n - 1][k];
  }
}

// ---------- coordinates ----------
// Permutation <-> Lehmer (factorial number system) index, 0 = identity.
function permToIndex(p) {
  const n = p.length;
  let idx = 0;
  for (let i = 0; i < n - 1; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) c++;
    idx += c * FACT[n - 1 - i];
  }
  return idx;
}
function indexToPerm(idx, n) {
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  const p = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (idx / f) | 0;
    idx -= q * f;
    p[i] = avail.splice(q, 1)[0];
  }
  return p;
}
// Corner twist: co[0..6] in base 3 (co[7] is forced by the sum mod 3).
function twistToCo(t) {
  const co = new Array(8);
  let s = 0;
  for (let i = 0; i < 7; i++) { co[i] = t % 3; t = (t / 3) | 0; s += co[i]; }
  co[7] = (3 - (s % 3)) % 3;
  return co;
}
function coToTwist(co) {
  let t = 0;
  for (let i = 6; i >= 0; i--) t = t * 3 + co[i];
  return t;
}
// Edge flip: eo[0..10] in base 2 (eo[11] is forced by the parity).
function flipToEo(f) {
  const eo = new Array(12);
  let s = 0;
  for (let i = 0; i < 11; i++) { eo[i] = (f >> i) & 1; s += eo[i]; }
  eo[11] = s % 2;
  return eo;
}
function eoToFlip(eo) {
  let f = 0;
  for (let i = 10; i >= 0; i--) f = f * 2 + eo[i];
  return f;
}
// E-slice coordinate: the set of the 4 positions holding FR, FL, BL, BR
// edges (pieces 8..11), as a combination index 0..494. Solved = 494.
function epToSlice(ep) {
  let c = 0;
  let k = 4;
  for (let i = 11; i >= 0; i--) {
    if (ep[i] >= 8) { c += BINOM[i][k]; k--; }
  }
  return c;
}
function sliceToEp(s) {
  const ep = new Array(12);
  let k = 4;
  let e = 8;
  let u = 0;
  for (let i = 11; i >= 0; i--) {
    if (k > 0 && s >= BINOM[i][k]) { s -= BINOM[i][k]; k--; ep[i] = e++; }
    else ep[i] = u++;
  }
  return ep;
}
const SLICE_SOLVED = 494;

// Apply one basic quarter turn to an orientation array in place.
function applyCo(co, f) {
  const old = co.slice();
  const b = BASIC[f];
  for (let i = 0; i < 8; i++) co[i] = (old[b.cp[i]] + b.co[i]) % 3;
}
function applyEo(eo, f) {
  const old = eo.slice();
  const b = BASIC[f];
  for (let i = 0; i < 12; i++) eo[i] = (old[b.ep[i]] + b.eo[i]) % 2;
}
function applyEp(ep, f) {
  const old = ep.slice();
  const b = BASIC[f];
  for (let i = 0; i < 12; i++) ep[i] = old[b.ep[i]];
}
function applyCp(cp, f) {
  const old = cp.slice();
  const b = BASIC[f];
  for (let i = 0; i < 8; i++) cp[i] = old[b.cp[i]];
}

// ---------- move tables + pruning tables (computed at startup) ----------
let twMove, flMove, slMove, cpMove, epMove, spMove;
let p1TwSl, p1FlSl, p2Cp, p2Ep, p2Sp, p2CpSp, p2EpSp;

function buildTables() {
  twMove = new Uint16Array(2187 * 18);
  for (let t = 0; t < 2187; t++) {
    for (let m = 0; m < 18; m++) {
      const co = twistToCo(t);
      const times = (m % 3) + 1;
      for (let k = 0; k < times; k++) applyCo(co, (m / 3) | 0);
      twMove[t * 18 + m] = coToTwist(co);
    }
  }
  flMove = new Uint16Array(2048 * 18);
  for (let f = 0; f < 2048; f++) {
    for (let m = 0; m < 18; m++) {
      const eo = flipToEo(f);
      const times = (m % 3) + 1;
      for (let k = 0; k < times; k++) applyEo(eo, (m / 3) | 0);
      flMove[f * 18 + m] = eoToFlip(eo);
    }
  }
  slMove = new Uint16Array(495 * 18);
  for (let s = 0; s < 495; s++) {
    for (let m = 0; m < 18; m++) {
      const ep = sliceToEp(s);
      const times = (m % 3) + 1;
      for (let k = 0; k < times; k++) applyEp(ep, (m / 3) | 0);
      slMove[s * 18 + m] = epToSlice(ep);
    }
  }
  cpMove = new Uint16Array(40320 * 18);
  for (let c = 0; c < 40320; c++) {
    for (let m = 0; m < 18; m++) {
      const cp = indexToPerm(c, 8);
      const times = (m % 3) + 1;
      for (let k = 0; k < times; k++) applyCp(cp, (m / 3) | 0);
      cpMove[c * 18 + m] = permToIndex(cp);
    }
  }
  // Phase-2 edge tables: U/D edges (pieces 0..7) in slots 0..7, and the
  // E-slice edges (pieces 8..11) in slots 8..11, under the 10 G1 moves.
  // (G1 moves keep U/D edges in U/D slots and E edges in E slots, but a
  // quarter turn's permutation reaches across, so apply moves to a full
  // 12-edge array and read back only the tracked slots.)
  epMove = new Uint16Array(40320 * 10);
  for (let e = 0; e < 40320; e++) {
    const ep12 = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    const p = indexToPerm(e, 8);
    for (let i = 0; i < 8; i++) ep12[i] = p[i];
    for (let gi = 0; gi < 10; gi++) {
      const m = G1[gi];
      const cur = ep12.slice();
      const times = (m % 3) + 1;
      for (let k = 0; k < times; k++) applyEp(cur, (m / 3) | 0);
      epMove[e * 10 + gi] = permToIndex(cur.slice(0, 8));
    }
  }
  spMove = new Uint8Array(24 * 10);
  for (let s = 0; s < 24; s++) {
    const ep12 = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    const p = indexToPerm(s, 4);
    for (let i = 0; i < 4; i++) ep12[8 + i] = 8 + p[i];
    for (let gi = 0; gi < 10; gi++) {
      const m = G1[gi];
      const cur = ep12.slice();
      const times = (m % 3) + 1;
      for (let k = 0; k < times; k++) applyEp(cur, (m / 3) | 0);
      spMove[s * 10 + gi] = permToIndex(cur.slice(8, 12).map((v) => v - 8));
    }
  }
  p1TwSl = bfsPair(twMove, 2187, slMove, 495, 0, SLICE_SOLVED);
  p1FlSl = bfsPair(flMove, 2048, slMove, 495, 0, SLICE_SOLVED);
  p2Cp = bfs(cpMove, 40320, 18, 0, G1); // G1 columns only
  p2Ep = bfs(epMove, 40320, 10, 0);
  p2Sp = bfs(spMove, 24, 10, 0);
  p2CpSp = bfsPairG1(cpMove, 40320, 18, spMove, 24, 0, 0);
  p2EpSp = bfsPairG1(epMove, 40320, 10, spMove, 24, 0, 0);
}

// Breadth-first depths over a PAIR of phase-2 coordinates under the 10
// G1 moves: the exact minimum G1 moves to fix both at once. Stronger
// than the max of the single-coordinate depths. moveA has colsA columns:
// 18 when indexed by full move number (cpMove), 10 when indexed by the
// G1 move's position (epMove); moveB always has 10 columns indexed by gi.
function bfsPairG1(moveA, nA, colsA, moveB, nB, startA, startB) {
  const n = nA * nB;
  const depth = new Int8Array(n).fill(-1);
  const start = startA * nB + startB;
  depth[start] = 0;
  const q = new Int32Array(n);
  let qh = 0;
  let qt = 0;
  q[qt++] = start;
  while (qh < qt) {
    const s = q[qh++];
    const a = (s / nB) | 0;
    const b = s % nB;
    const nd = depth[s] + 1;
    for (let gi = 0; gi < 10; gi++) {
      const colA = colsA === 18 ? G1[gi] : gi;
      const ns = moveA[a * colsA + colA] * nB + moveB[b * 10 + gi];
      if (depth[ns] < 0) { depth[ns] = nd; q[qt++] = ns; }
    }
  }
  return depth;
}

// Breadth-first depths over a PAIR of coordinates (a, b): the exact
// minimum moves to fix both at once. Far stronger than the max of the
// two single-coordinate depths, which is what makes the phase-1 search
// fast: h1 = max(twist+slice depth, flip+slice depth).
function bfsPair(moveA, nA, moveB, nB, startA, startB) {
  const n = nA * nB;
  const depth = new Int8Array(n).fill(-1);
  const start = startA * nB + startB;
  depth[start] = 0;
  const q = new Int32Array(n);
  let qh = 0;
  let qt = 0;
  q[qt++] = start;
  while (qh < qt) {
    const s = q[qh++];
    const a = (s / nB) | 0;
    const b = s % nB;
    const nd = depth[s] + 1;
    for (let m = 0; m < 18; m++) {
      const ns = moveA[a * 18 + m] * nB + moveB[b * 18 + m];
      if (depth[ns] < 0) { depth[ns] = nd; q[qt++] = ns; }
    }
  }
  return depth;
}

// Breadth-first depths from `start` over the move table's columns.
// `cols` optionally restricts to a subset of columns (phase 2: G1 moves).
function bfs(moveTable, nStates, nCols, start, cols) {
  const depth = new Int8Array(nStates).fill(-1);
  depth[start] = 0;
  const q = new Int32Array(nStates);
  let qh = 0;
  let qt = 0;
  q[qt++] = start;
  while (qh < qt) {
    const s = q[qh++];
    const nd = depth[s] + 1;
    for (let ci = 0; ci < nCols; ci++) {
      const c = cols ? cols[ci] : ci;
      const ns = moveTable[s * nCols + c];
      if (depth[ns] < 0) { depth[ns] = nd; q[qt++] = ns; }
    }
  }
  return depth;
}

// ---------- facelet string -> cubie cube ----------
// Facelet layout (Kociemba order, faces U R F D L B, 9 facelets each):
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function cubeFromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  const seenC = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    cp[i] = j;
    co[i] = ori;
  }
  const seenE = new Set();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    ep[i] = j;
    eo[i] = o;
  }
  return { cp, co, ep, eo };
}

function moveName(m) {
  return FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
}

// ---------- search (node-counted, deterministic) ----------
let nodes = 0;
let nodeLimit = 0;
let aborted = false;
let p2cut = false;
let p2Deadline = Infinity;
let found = null;
const solMoves = [];
// Depth-indexed edge arrays for the phase-1 search.
const epBuf = [];
for (let d = 0; d <= 24; d++) epBuf.push(new Array(12));

// Phase-2 IDA* inside G1. State: corner perm, U/D edge perm, slice perm.
function dfs2(cp, ep, sp, depth, maxD2, lastFace) {
  if (found !== null) return true;
  if (++nodes > nodeLimit) { aborted = true; return false; }
  if (nodes > p2Deadline) { p2cut = true; return false; }
  if (cp === 0 && ep === 0 && sp === 0) { found = solMoves.slice(); return true; }
  if (depth === maxD2) return false;
  const h = Math.max(p2CpSp[cp * 24 + sp], p2EpSp[ep * 24 + sp]);
  if (depth + h > maxD2) return false;
  for (let gi = 0; gi < 10; gi++) {
    const m = G1[gi];
    const f = (m / 3) | 0;
    if (f === lastFace) continue;
    solMoves.push(m);
    if (dfs2(cpMove[cp * 18 + m], epMove[ep * 10 + gi], spMove[sp * 10 + gi], depth + 1, maxD2, f)) return true;
    solMoves.pop();
    if (aborted) return false;
  }
  return false;
}

// Phase-1 IDA* to G1. At every G1 node, try phase 2 with the remaining budget.
function dfs1(tw, fl, sl, cp, depth, maxD1, maxLen, lastFace) {
  if (found !== null) return true;
  if (++nodes > nodeLimit) { aborted = true; return false; }
  const ep = epBuf[depth];
  if (tw === 0 && fl === 0 && sl === SLICE_SOLVED) {
    const epUD = permToIndex(ep.slice(0, 8));
    const sp = permToIndex(ep.slice(8, 12).map((v) => v - 8));
    const rem = maxLen - depth;
    if (Math.max(p2CpSp[cp * 24 + sp], p2EpSp[epUD * 24 + sp]) <= rem) {
      const saveLen = solMoves.length;
      // One phase-2 attempt gets its own node cap: a single hopeless
      // attempt must not eat the whole search budget.
      p2Deadline = nodes + P2_ATTEMPT_NODES;
      p2cut = false;
      const ok = dfs2(cp, epUD, sp, 0, rem, -1);
      p2Deadline = Infinity;
      if (ok) return true;
      solMoves.length = saveLen;
      if (aborted) return false;
    }
  }
  if (depth === maxD1) return false;
  const h1 = Math.max(p1TwSl[tw * 495 + sl], p1FlSl[fl * 495 + sl]);
  if (depth + h1 > maxD1) return false;
  const epNext = epBuf[depth + 1];
  for (let m = 0; m < 18; m++) {
    const f = (m / 3) | 0;
    if (f === lastFace) continue;
    const pm = PM[m];
    for (let i = 0; i < 12; i++) epNext[i] = ep[pm[i]];
    solMoves.push(m);
    if (dfs1(twMove[tw * 18 + m], flMove[fl * 18 + m], slMove[sl * 18 + m], cpMove[cp * 18 + m], depth + 1, maxD1, maxLen, f)) return true;
    solMoves.pop();
    if (aborted) return false;
  }
  return false;
}

// One bounded search for a solution of at most maxLen moves.
// Phase 1 is tried with increasing depth limits, so shallow G1 states
// (with the most phase-2 room) are tried first. Returns the move list,
// or null (aborted is set when the node budget ran out).
function search(tw0, fl0, sl0, cp0, ep0, maxLen, limit) {
  nodes = 0;
  nodeLimit = limit;
  aborted = false;
  p2cut = false;
  p2Deadline = Infinity;
  found = null;
  solMoves.length = 0;
  for (let i = 0; i < 12; i++) epBuf[0][i] = ep0[i];
  const lb1 = Math.max(p1TwSl[tw0 * 495 + sl0], p1FlSl[fl0 * 495 + sl0]);
  const d1max = Math.min(12, maxLen);
  for (let d1lim = lb1; d1lim <= d1max; d1lim++) {
    dfs1(tw0, fl0, sl0, cp0, 0, d1lim, maxLen, -1);
    if (found !== null || aborted) break;
  }
  return found;
}

// Node budgets per search. Kept small enough that 10 cubes stay well
// inside the 60 s wall even on a slower machine.
const STAGE_A_NODES = 5000000;
const STAGE_B_NODES = 12000000;
const CUBE_NODE_CAP = 25000000;
// Nodes one phase-2 attempt may spend before the search moves on.
const P2_ATTEMPT_NODES = 500000;
// First-solution length targets: every 16–18-move scramble is solvable
// in at most 22 moves, so the first pass asks for 22 and only falls back
// to 24 when the node budget runs out before any solution is found.
const FIRST_TARGET_LEN = 22;
const FALLBACK_TARGET_LEN = 24;

function solveCube(cube) {
  const tw0 = coToTwist(cube.co);
  const fl0 = eoToFlip(cube.eo);
  const sl0 = epToSlice(cube.ep);
  const cp0 = permToIndex(cube.cp);
  if (tw0 === 0 && fl0 === 0 && sl0 === SLICE_SOLVED && cp0 === 0 &&
      permToIndex(cube.ep.slice(0, 8)) === 0 &&
      permToIndex(cube.ep.slice(8, 12).map((v) => v - 8)) === 0) return [];
  let best = search(tw0, fl0, sl0, cp0, cube.ep, FIRST_TARGET_LEN, STAGE_A_NODES);
  if (best === null) best = search(tw0, fl0, sl0, cp0, cube.ep, FALLBACK_TARGET_LEN, STAGE_A_NODES);
  if (best === null) return null; // no solution found within budget
  let used = nodes;
  const lb = Math.max(p1TwSl[tw0 * 495 + sl0], p1FlSl[fl0 * 495 + sl0]);
  for (let L = best.length - 1; L >= lb && used < CUBE_NODE_CAP; L--) {
    const s = search(tw0, fl0, sl0, cp0, cube.ep, L, STAGE_B_NODES);
    used += nodes;
    if (s !== null) best = s;
    else break;
  }
  return best;
}

// ---------- main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
buildTables();
for (const id of readdirSync(I).sort()) {
  const cube = cubeFromFacelets(readFileSync(join(I, id, 'cube.txt'), 'utf8').trim());
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
  const moves = solveCube(cube);
  if (moves === null) throw new Error(`${id}: no solution found within node budget`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
}
