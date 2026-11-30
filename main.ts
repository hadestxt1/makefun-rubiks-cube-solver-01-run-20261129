// Rubik's Cube solver for make.fun's rubiks-cube-solver-01-run-20261129.
//
// One program answers a whole set of 10 scrambled cubes (cube.txt facelet
// strings, Kociemba order U,R,F,D,L,B) with the shortest move strings it can
// find in the half-turn metric, inside one 60 s wall budget for the set.
//
// Method: Herbert Kociemba's two-phase algorithm, implemented here from the
// published algorithm (coordinates, move tables and pruning tables built at
// run time), with iterative deepening over the total length so the first
// solution found at a given length is the shortest the search can prove at
// that length. The search is budgeted by node count, never by the wall
// clock, so two executions of the program write byte-identical answers.
//
// Phase 1 drives the cube into the subgroup H (all corners and edges
// oriented, the four middle-slice edges inside the middle slice) using all
// 18 moves. Phase 2 solves inside H using only U, D, U2, D2, R2, L2, F2, B2.
// Both phases are depth-first searches pruned by combined coordinate tables
// (slice+twist, slice+flip, then corner/slice/parity and edge/slice/parity).
//
// Usage: node main.ts  (reads /input/<id>/cube.txt, writes
// /output/<id>/solution.txt; MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR
// override the two directories, as the kit's local runs do).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- constants

const FACES = 'URFDLB';
const MOVE_NAMES = [
  'U', 'U2', "U'", 'R', 'R2', "R'", 'F', 'F2', "F'",
  'D', 'D2', "D'", 'L', 'L2', "L'", 'B', 'B2', "B'",
];
// Phase 2 may only use these moves (indices into the 18-move numbering).
const PHASE2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
const N_TWIST = 2187; // 3^7 corner orientations
const N_FLIP = 2048; // 2^11 edge orientations
const N_SLICE = 495; // C(12,4) middle-slice edge positions
const N_SLICE_PERM = 24; // 4! middle-slice edge permutations
const N_CORN = 40320; // 8! corner permutations
const N_EDGE = 40320; // 8! upper/lower edge permutations
const PHASE1_MAX = 12; // farthest any cube sits from subgroup H
const UNKNOWN = 255; // pruning-table marker for "not visited yet"

// Node budgets: the search counts nodes, never the clock, so the program is
// deterministic. GUARANTEE_BUDGET finds a first solution of at most 22
// moves (the costliest practice cube needs about 1.2M nodes); IMPROVE_BUDGET
// caps the search for a shorter one per cube (about 1.3 s each at the
// measured node rate, so the whole set stays near a quarter of the wall).
const GUARANTEE_BUDGET = 2_000_000;
const IMPROVE_BUDGET = 20_000_000;

// Factorials and binomials used by the coordinate rankings.
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}

// ---------------------------------------------------------------- cube model
//
// A cube is four arrays: corner permutation cp (8), corner orientation co
// (8, mod 3), edge permutation ep (12), edge orientation eo (12, mod 2).
// Corner slots URF, UFL, ULB, UBR, DFR, DLF, DBL, DRB; edge slots UR, UF,
// UL, UB, DR, DF, DL, DB, FR, FL, BL, BR. This is the standard Kociemba
// numbering, the same one the kit's generator and checker use.

// The six clockwise face turns. For each face, cp[to] names the corner slot
// the corner at slot `to` came from, co[to] the orientation twist added
// there; ep/eo the same for edges. A quarter turn is the move; a half turn
// applies it twice, a counter-quarter three times.
const FACE_CP = [
  [3, 0, 1, 2, 4, 5, 6, 7], // U
  [4, 1, 2, 0, 7, 5, 6, 3], // R
  [1, 5, 2, 3, 0, 4, 6, 7], // F
  [0, 1, 2, 3, 5, 6, 7, 4], // D
  [0, 2, 6, 3, 4, 1, 5, 7], // L
  [0, 1, 3, 7, 4, 5, 2, 6], // B
];
const FACE_CO = [
  [0, 0, 0, 0, 0, 0, 0, 0],
  [2, 0, 0, 1, 1, 0, 0, 2],
  [1, 2, 0, 0, 2, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 0, 0, 2, 1, 0],
  [0, 0, 1, 2, 0, 0, 2, 1],
];
const FACE_EP = [
  [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11],
  [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0],
  [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11],
  [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11],
  [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11],
  [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7],
];
const FACE_EO = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1],
];

// Facelet indices (0..53, faces U,R,F,D,L,B of nine) of each cubie's stickers.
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

type Cubie = { cp: number[]; co: number[]; ep: number[]; eo: number[] };

function solvedCube(): Cubie {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7],
    co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

/** Applies one clockwise quarter turn of `face` to the cubie arrays. */
function turnFace(c: Cubie, face: number): void {
  const cp = FACE_CP[face];
  const co = FACE_CO[face];
  const ep = FACE_EP[face];
  const eo = FACE_EO[face];
  const ncp = new Array<number>(8);
  const nco = new Array<number>(8);
  const nep = new Array<number>(12);
  const neo = new Array<number>(12);
  for (let to = 0; to < 8; to++) {
    ncp[to] = c.cp[cp[to]];
    nco[to] = (c.co[cp[to]] + co[to]) % 3;
  }
  for (let to = 0; to < 12; to++) {
    nep[to] = c.ep[ep[to]];
    neo[to] = (c.eo[ep[to]] + eo[to]) % 2;
  }
  c.cp = ncp;
  c.co = nco;
  c.ep = nep;
  c.eo = neo;
}

/** Applies move number m (face*3 + power: 0 quarter, 1 half, 2 counter). */
function applyMove(c: Cubie, m: number): void {
  const face = (m / 3) | 0;
  const times = (m % 3) + 1;
  for (let k = 0; k < times; k++) turnFace(c, face);
}

/** The cube a 54-letter facelet string names, or null when it names none. */
function cubeFromFacelets(s: string): Cubie | null {
  if (!/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = solvedCube();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const a = s[CORNER_FACELET[i][ori]];
    const b = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const d = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === a && cc[1] === b && cc[2] === d);
    if (j < 0) return null;
    c.cp[i] = j;
    c.co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0) return null;
    c.ep[i] = j;
    c.eo[i] = o;
  }
  return c;
}

// ---------------------------------------------------------------- coordinates
//
// A coordinate is one number that names a slice of a cube's state:
// twist (corner orientations), flip (edge orientations), slice (which slots
// hold the four middle-slice edges), corner permutation, upper/lower edge
// permutation, middle-slice edge permutation, and the parity shared by the
// two permutations. Encoding and decoding are inverses of each other.

/** Corner orientations as a base-3 number over the first seven corners. */
function twistOf(co: number[]): number {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + co[i];
  return t;
}
function twistToCo(t: number, co: number[]): void {
  let sum = 0;
  for (let i = 6; i >= 0; i--) {
    co[i] = t % 3;
    sum += co[i];
    t = (t / 3) | 0;
  }
  co[7] = (3 - (sum % 3)) % 3;
}

/** Edge orientations as a base-2 number over the first eleven edges. */
function flipOf(eo: number[]): number {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + eo[i];
  return f;
}
function flipToEo(f: number, eo: number[]): void {
  let sum = 0;
  for (let i = 10; i >= 0; i--) {
    eo[i] = f & 1;
    sum += eo[i];
    f >>= 1;
  }
  eo[11] = sum % 2;
}

/**
 * Middle-slice coordinate: the combination index of the four slots holding
 * the slice edges (ep 8..11), ranked so the solved cube is 0. The slots
 * p0<p1<p2<p3> are read from the back (q_j = 11 - p_{3-j}) and ranked by
 * the combinadic sum C(q0,1) + C(q1,2) + C(q2,3) + C(q3,4): the solved
 * slots {8,9,10,11} read back as {0,1,2,3} and rank 0.
 */
function sliceOf(ep: number[]): number {
  const p: number[] = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) p.push(i);
  let s = 0;
  for (let j = 0; j < 4; j++) s += choose(11 - p[3 - j], j + 1);
  return s;
}
function sliceToSlots(s: number, slots: number[]): void {
  const q = new Array<number>(4);
  let rest = s;
  let prev = 12;
  for (let k = 4; k >= 1; k--) {
    let p = k - 1;
    while (p + 1 < prev && choose(p + 1, k) <= rest) p++;
    q[k - 1] = p;
    rest -= choose(p, k);
    prev = p;
  }
  for (let j = 0; j < 4; j++) slots[j] = 11 - q[3 - j];
}

/** Factorial-number-system rank of a permutation of 0..n-1. */
function permRank(p: number[]): number {
  let r = 0;
  for (let i = 0; i < p.length; i++) {
    let smaller = 0;
    for (let j = i + 1; j < p.length; j++) if (p[j] < p[i]) smaller++;
    r += smaller * FACT[p.length - 1 - i];
  }
  return r;
}
function permUnrank(r: number, n: number, out: number[]): void {
  const pool = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].slice(0, n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (r / f) | 0;
    out[i] = pool[q];
    pool.splice(q, 1);
    r -= q * f;
  }
}

/** Parity of a permutation (0 even, 1 odd), by inversion count. */
function permParity(p: number[]): number {
  let inv = 0;
  for (let i = 0; i < p.length; i++) for (let j = i + 1; j < p.length; j++) if (p[j] < p[i]) inv++;
  return inv % 2;
}

/** Phase-2 coordinates of a cube already inside subgroup H. */
function phase2Coords(c: Cubie): { corn: number; edge: number; slicePerm: number; parity: number } {
  const corn = permRank(c.cp);
  const ud: number[] = [];
  const sl: number[] = [];
  for (let i = 0; i < 12; i++) {
    if (c.ep[i] < 8) ud.push(c.ep[i]);
    else sl.push(c.ep[i] - 8);
  }
  return { corn, edge: permRank(ud), slicePerm: permRank(sl), parity: permParity(c.cp) };
}

// ---------------------------------------------------------------- move tables
//
// For every coordinate and every move, the coordinate the move leads to.
// Built once at start-up by decoding the coordinate into a cubie state,
// applying the move, and encoding it back. Phase 1 uses all 18 moves;
// phase 2 uses only its 10 moves.

let TWIST_MOVE: Uint16Array;
let FLIP_MOVE: Uint16Array;
let SLICE_MOVE: Uint16Array;
let CORN_MOVE: Uint16Array; // phase-2 moves only: [coord * 10 + k]
let EDGE_MOVE: Uint16Array;
let SLICE_PERM_MOVE: Uint8Array;

// A quarter turn flips the parity of the corner (and edge) permutation; a
// half turn does not. Phase-2 move k of the ten flips parity exactly when
// it is a quarter turn of U or D.
const PARITY_FLIP = [1, 0, 1, 1, 0, 1, 0, 0, 0, 0];

function buildMoveTables(): void {
  TWIST_MOVE = new Uint16Array(N_TWIST * 18);
  FLIP_MOVE = new Uint16Array(N_FLIP * 18);
  SLICE_MOVE = new Uint16Array(N_SLICE * 18);
  CORN_MOVE = new Uint16Array(N_CORN * 10);
  EDGE_MOVE = new Uint16Array(N_EDGE * 10);
  SLICE_PERM_MOVE = new Uint8Array(N_SLICE_PERM * 10);

  const co = new Array<number>(8);
  const eo = new Array<number>(12);
  const slots = new Array<number>(4);
  const perm = new Array<number>(12);

  for (let t = 0; t < N_TWIST; t++) {
    twistToCo(t, co);
    for (let m = 0; m < 18; m++) {
      const c = solvedCube();
      c.co = co.slice();
      applyMove(c, m);
      TWIST_MOVE[t * 18 + m] = twistOf(c.co);
    }
  }
  for (let f = 0; f < N_FLIP; f++) {
    flipToEo(f, eo);
    for (let m = 0; m < 18; m++) {
      const c = solvedCube();
      c.eo = eo.slice();
      applyMove(c, m);
      FLIP_MOVE[f * 18 + m] = flipOf(c.eo);
    }
  }
  for (let s = 0; s < N_SLICE; s++) {
    sliceToSlots(s, slots);
    for (let m = 0; m < 18; m++) {
      const c = solvedCube();
      const inSlice = new Set(slots);
      let u = 0;
      let v = 8;
      for (let i = 0; i < 12; i++) c.ep[i] = inSlice.has(i) ? v++ : u++;
      applyMove(c, m);
      SLICE_MOVE[s * 18 + m] = sliceOf(c.ep);
    }
  }
  for (let p = 0; p < N_CORN; p++) {
    permUnrank(p, 8, perm);
    for (let k = 0; k < 10; k++) {
      const c = solvedCube();
      c.cp = perm.slice(0, 8);
      applyMove(c, PHASE2_MOVES[k]);
      CORN_MOVE[p * 10 + k] = permRank(c.cp);
    }
  }
  for (let p = 0; p < N_EDGE; p++) {
    permUnrank(p, 8, perm);
    for (let k = 0; k < 10; k++) {
      const c = solvedCube();
      // Upper/lower edges in their home slots, slice edges home too.
      let u = 0;
      for (let i = 0; i < 12; i++) c.ep[i] = i < 8 ? perm[i] : i;
      applyMove(c, PHASE2_MOVES[k]);
      const ud: number[] = [];
      for (let i = 0; i < 12; i++) if (c.ep[i] < 8) ud.push(c.ep[i]);
      EDGE_MOVE[p * 10 + k] = permRank(ud);
    }
  }
  for (let p = 0; p < N_SLICE_PERM; p++) {
    permUnrank(p, 4, perm);
    for (let k = 0; k < 10; k++) {
      const c = solvedCube();
      for (let i = 0; i < 4; i++) c.ep[8 + i] = 8 + perm[i];
      applyMove(c, PHASE2_MOVES[k]);
      const sl: number[] = [];
      for (let i = 0; i < 12; i++) if (c.ep[i] >= 8) sl.push(c.ep[i] - 8);
      SLICE_PERM_MOVE[p * 10 + k] = permRank(sl);
    }
  }
}

// -------------------------------------------------------------- pruning tables
//
// Breadth-first distances to the solved coordinate, over combined spaces:
// phase 1 pairs (twist, slice) and (flip, slice); phase 2 triples
// (corner perm, slice perm, parity) and (edge perm, slice perm, parity).
// The search's heuristic is the larger of the two tables of its phase.

let PRUN_TWIST_SLICE: Uint8Array;
let PRUN_FLIP_SLICE: Uint8Array;
let PRUN_CORN_SLICE: Uint8Array;
let PRUN_EDGE_SLICE: Uint8Array;

/** Breadth-first fill of `table` from index 0, using `next(index, move)`. */
function bfsFill(table: Uint8Array, size: number, moves: number, next: (i: number, m: number) => number): void {
  table.fill(UNKNOWN);
  const queue = new Int32Array(size);
  let head = 0;
  let tail = 0;
  table[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const cur = queue[head++];
    const d = table[cur] + 1;
    for (let m = 0; m < moves; m++) {
      const nxt = next(cur, m);
      if (table[nxt] === UNKNOWN) {
        table[nxt] = d;
        queue[tail++] = nxt;
      }
    }
  }
}

function buildPruningTables(): void {
  PRUN_TWIST_SLICE = new Uint8Array(N_TWIST * N_SLICE);
  bfsFill(PRUN_TWIST_SLICE, N_TWIST * N_SLICE, 18, (i, m) => {
    const twist = (i / N_SLICE) | 0;
    const slice = i % N_SLICE;
    return TWIST_MOVE[twist * 18 + m] * N_SLICE + SLICE_MOVE[slice * 18 + m];
  });
  PRUN_FLIP_SLICE = new Uint8Array(N_FLIP * N_SLICE);
  bfsFill(PRUN_FLIP_SLICE, N_FLIP * N_SLICE, 18, (i, m) => {
    const flip = (i / N_SLICE) | 0;
    const slice = i % N_SLICE;
    return FLIP_MOVE[flip * 18 + m] * N_SLICE + SLICE_MOVE[slice * 18 + m];
  });
  const P2 = N_CORN * N_SLICE_PERM * 2;
  PRUN_CORN_SLICE = new Uint8Array(P2);
  bfsFill(PRUN_CORN_SLICE, P2, 10, (i, k) => {
    const parity = i % 2;
    const rest = (i / 2) | 0;
    const slicePerm = rest % N_SLICE_PERM;
    const corn = (rest / N_SLICE_PERM) | 0;
    return (CORN_MOVE[corn * 10 + k] * N_SLICE_PERM + SLICE_PERM_MOVE[slicePerm * 10 + k]) * 2
      + (parity ^ PARITY_FLIP[k]);
  });
  PRUN_EDGE_SLICE = new Uint8Array(P2);
  bfsFill(PRUN_EDGE_SLICE, P2, 10, (i, k) => {
    const parity = i % 2;
    const rest = (i / 2) | 0;
    const slicePerm = rest % N_SLICE_PERM;
    const edge = (rest / N_SLICE_PERM) | 0;
    return (EDGE_MOVE[edge * 10 + k] * N_SLICE_PERM + SLICE_PERM_MOVE[slicePerm * 10 + k]) * 2
      + (parity ^ PARITY_FLIP[k]);
  });
}

function heuristic1(twist: number, flip: number, slice: number): number {
  const a = PRUN_TWIST_SLICE[twist * N_SLICE + slice];
  const b = PRUN_FLIP_SLICE[flip * N_SLICE + slice];
  return a > b ? a : b;
}
function heuristic2(corn: number, edge: number, slicePerm: number, parity: number): number {
  const a = PRUN_CORN_SLICE[(corn * N_SLICE_PERM + slicePerm) * 2 + parity];
  const b = PRUN_EDGE_SLICE[(edge * N_SLICE_PERM + slicePerm) * 2 + parity];
  return a > b ? a : b;
}

// --------------------------------------------------------------------- search
//
// Two-phase search in the standard Kociemba shape: phase 1 by iterative
// deepening over its own depth d1 (a tight limit, so the pruning table
// guides the search instead of letting it wander), and for each phase-1
// solution found at depth d1, phase 2 by iterative deepening over its own
// depth d2, from its heuristic lower bound upward. The outer loop runs d1
// upward, so the first solution found is the shortest the search reaches
// at that phase-1 depth; with stopAtFirst off, the search keeps going for
// shorter totals until the node budget is spent. The node counter is the
// only budget: no clock is read anywhere, so the program's answers are
// byte-identical on every execution.
//
// A phase-1 path that ends with a phase-2 move is skipped: the cube was
// already inside H before that move, so the same solution is found at a
// shorter phase-1 depth. Move-order pruning (both phases): a move never
// repeats the face of the previous move, and on the same axis only the
// larger face may follow the smaller one (U then D is kept, D then U is
// the same cube and is skipped).

interface SearchState {
  nodes: number;
  limit: number;
  aborted: boolean;
  stopAtFirst: boolean;
  path: number[];
  best: number[] | null;
  bestLen: number;
}

function isPhase2Move(m: number): boolean {
  return PHASE2_MOVES.indexOf(m) >= 0;
}

/** The axis a face turns on: U/D 0, R/L 1, F/B 2. */
function axisOf(face: number): number {
  return face === 0 || face === 3 ? 0 : face === 1 || face === 4 ? 1 : 2;
}

/** Phase-2 search of exactly `togo` moves from the given coordinates. */
function dfsPhase2(
  st: SearchState,
  corn: number,
  edge: number,
  slicePerm: number,
  parity: number,
  depth: number,
  togo: number,
  lastFace: number,
): boolean {
  if (st.aborted) return false;
  if (++st.nodes > st.limit) {
    st.aborted = true;
    return false;
  }
  if (togo === 0) return corn === 0 && edge === 0 && slicePerm === 0;
  if (heuristic2(corn, edge, slicePerm, parity) > togo) return false;
  for (let k = 0; k < 10; k++) {
    const m = PHASE2_MOVES[k];
    const face = (m / 3) | 0;
    if (lastFace >= 0) {
      if (face === lastFace) continue;
      if (axisOf(face) === axisOf(lastFace) && face <= lastFace) continue;
    }
    st.path[depth] = m;
    if (
      dfsPhase2(
        st,
        CORN_MOVE[corn * 10 + k],
        EDGE_MOVE[edge * 10 + k],
        SLICE_PERM_MOVE[slicePerm * 10 + k],
        parity ^ PARITY_FLIP[k],
        depth + 1,
        togo - 1,
        face,
      )
    ) {
      return true;
    }
    if (st.aborted) return false;
  }
  return false;
}

/** Tries phase 2 from the subgroup state reached by `d1` phase-1 moves. */
function tryPhase2(st: SearchState, start: Cubie, d1: number): void {
  const mid = solvedCube();
  mid.cp = start.cp.slice();
  mid.co = start.co.slice();
  mid.ep = start.ep.slice();
  mid.eo = start.eo.slice();
  for (let i = 0; i < d1; i++) applyMove(mid, st.path[i]);
  const p2 = phase2Coords(mid);
  const d2min = heuristic2(p2.corn, p2.edge, p2.slicePerm, p2.parity);
  const lastFace = d1 === 0 ? -1 : (st.path[d1 - 1] / 3) | 0;
  for (let d2 = d2min; d1 + d2 < st.bestLen; d2++) {
    if (dfsPhase2(st, p2.corn, p2.edge, p2.slicePerm, p2.parity, d1, d2, lastFace)) {
      st.best = st.path.slice(0, d1 + d2);
      st.bestLen = d1 + d2;
      return;
    }
    if (st.aborted || (st.stopAtFirst && st.best !== null)) return;
  }
}

/** Phase-1 search of exactly `togo` more moves toward subgroup H. */
function dfsPhase1(
  st: SearchState,
  start: Cubie,
  twist: number,
  flip: number,
  slice: number,
  depth: number,
  togo: number,
  lastFace: number,
): void {
  if (st.aborted || (st.stopAtFirst && st.best !== null)) return;
  if (++st.nodes > st.limit) {
    st.aborted = true;
    return;
  }
  if (togo === 0) {
    if (
      twist === 0 && flip === 0 && slice === 0 &&
      (depth === 0 || !isPhase2Move(st.path[depth - 1]))
    ) {
      tryPhase2(st, start, depth);
    }
    return;
  }
  if (heuristic1(twist, flip, slice) > togo) return;
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (lastFace >= 0) {
      if (face === lastFace) continue;
      if (axisOf(face) === axisOf(lastFace) && face <= lastFace) continue;
    }
    st.path[depth] = m;
    dfsPhase1(
      st, start,
      TWIST_MOVE[twist * 18 + m],
      FLIP_MOVE[flip * 18 + m],
      SLICE_MOVE[slice * 18 + m],
      depth + 1, togo - 1, face,
    );
    if (st.aborted || (st.stopAtFirst && st.best !== null)) return;
  }
}

/**
 * Full two-phase search for the shortest solution of at most `maxLen`
 * moves, within `nodeLimit` nodes. With stopAtFirst it returns the first
 * solution found; otherwise it keeps searching for shorter ones until the
 * budget is spent or no shorter total is possible.
 */
function searchCube(start: Cubie, maxLen: number, nodeLimit: number, stopAtFirst: boolean): number[] | null {
  const st: SearchState = {
    nodes: 0,
    limit: nodeLimit,
    aborted: false,
    stopAtFirst,
    path: new Array<number>(64),
    best: null,
    bestLen: maxLen + 1,
  };
  const t0 = twistOf(start.co);
  const f0 = flipOf(start.eo);
  const s0 = sliceOf(start.ep);
  for (let d1 = 0; d1 <= PHASE1_MAX && d1 < st.bestLen && !st.aborted; d1++) {
    dfsPhase1(st, start, t0, f0, s0, 0, d1, -1);
  }
  return st.best;
}

/**
 * Solves one cube: first guarantee a solution of at most 22 moves, then
 * spend the improvement budget looking for a shorter one.
 */
function solveCube(start: Cubie): number[] {
  let best = searchCube(start, 22, GUARANTEE_BUDGET, true);
  if (best === null) {
    // Longer totals are barely pruned, so a first solution comes fast.
    for (const total of [23, 24, 25, 26]) {
      best = searchCube(start, total, GUARANTEE_BUDGET * 2, true);
      if (best !== null) break;
    }
  }
  if (best === null) return []; // No solution found: answer empty, never crash.
  const shorter = searchCube(start, best.length - 1, IMPROVE_BUDGET, false);
  if (shorter !== null) best = shorter;
  return best;
}

// ---------------------------------------------------------------------- driver

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

buildMoveTables();
buildPruningTables();

for (const id of readdirSync(INPUT_DIR).sort()) {
  const facelets = readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim();
  const cube = cubeFromFacelets(facelets);
  const moves = cube === null ? [] : solveCube(cube);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), moves.map((m) => MOVE_NAMES[m]).join(' ') + '\n');
}
