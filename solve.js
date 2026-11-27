// A faster drop-in for makefun-diff 1.0.0: run(input) returns exactly makefun-diff's
// patch of input { old, new }, but computed on interned line ids with a
// typed-array Myers search instead of jsdiff's allocation-heavy path objects.
//
// The rule reproduced here, line for line, is makefun-diff 1.0.0's (see the
// house baseline's vendor/makefun-diff/index.js header):
//  - lines are cut after every "\n" ("\r" is part of a line); a last line with
//    no "\n" is a line too; two lines are equal only as the same code units,
//    newline or its absence included;
//  - the common prefix is kept, then the common suffix of what is left;
//  - between them Myers's greedy search: for d = 0, 1, 2, ... and each diagonal
//    k = x - y from -d to d in steps of 2, the furthest point a path of d edits
//    reaches on k is one old line past the furthest (d-1)-point on k-1 (a
//    deletion) or one new line past the furthest (d-1)-point on k+1 (an
//    insertion), whichever lies further into the old text, the deletion when
//    both reach the same point; a move past either text's end is no candidate,
//    no edge diagonal is pruned, and from that point the path follows every run
//    of equal lines as far as it goes; the first path to reach both ends wins;
//  - the patch: "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I",
//    then per hunk "@ os ol ns nl" and one line per line it covers ("=" kept,
//    "-" deleted, "+" inserted); each change run lists deletions before
//    insertions, shows up to 3 kept lines before and after it, and two runs at
//    most 6 kept lines apart share a hunk; a line ending its text with no
//    newline is written with one and followed by a line "%"; identical texts
//    are the first line alone.
//
// Speed comes from: lines interned once to small integer ids (so the search
// compares ints, not strings); the search kept in one reusable flat Int32Array
// of V-vectors, V[d] at offsets [d*d, d*d + 2d] (no object per diagonal step,
// no linked-list history, no per-case allocation or zero-fill of the vectors);
// the insertion candidate carried from one diagonal to the next instead of
// re-read; snakes run over the id arrays; and the patch built straight from
// the backtracked runs. Nothing is cached between cases.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * The Myers V-vectors, one flat reusable store: V[d] lives at offsets
 * [d*d, d*d + 2d] (V[d][j] is the furthest old-lines count reached on diagonal
 * k = j - d after d edits and its snake, or -1 when that diagonal is dead).
 * Only even j are ever written or read. The store is grown geometrically and
 * reused across the cases of one process, so the search never allocates or
 * zero-fills tens of megabytes of vectors per case.
 */
let vBuf = new Int32Array(0);
let vCap = 0;

/** Grow the store to hold `need` entries, carrying `keep` valid entries over. */
function vGrow(need, keep) {
  let cap = vCap === 0 ? 1024 : vCap * 2;
  while ((cap + 1) * (cap + 1) < need) cap *= 2;
  const next = new Int32Array((cap + 1) * (cap + 1));
  if (keep > 0) next.set(vBuf.subarray(0, keep));
  vBuf = next;
  vCap = cap;
}

/** How many lines a text has: newlines, plus one more unless it ends in one (or is empty). */
function lineCount(text) {
  if (text.length === 0) return 0;
  let n = 0;
  let at = -1;
  for (;;) {
    at = text.indexOf('\n', at + 1);
    if (at === -1) break;
    n++;
  }
  return text.endsWith('\n') ? n : n + 1;
}

/**
 * A text's lines as integer ids, plus the raw parts for output.
 * Lines are the text cut after every "\n"; the last line may lack one.
 * `map` interns lines that end with "\n", `bareMap` the one last line that
 * does not, so "abc\n" and a trailing "abc" never share an id. Both maps are
 * shared between the two texts of a case, so equal lines get equal ids.
 * Returns { parts, count,
 * bare, ids } where parts[i] is line i without its "\n" and line i is bare
 * exactly when bare && i === count - 1.
 */
function tokenize(text, map, bareMap, next) {
  const parts = text.split('\n');
  let count;
  let bare = false;
  if (parts[parts.length - 1] === '') count = parts.length - 1;
  else {
    count = parts.length;
    bare = true;
  }
  const ids = new Int32Array(count);
  const last = count - 1;
  for (let i = 0; i < count; i++) {
    const part = parts[i];
    let id;
    if (i === last && bare) {
      id = bareMap.get(part);
      if (id === undefined) {
        id = next.value++;
        bareMap.set(part, id);
      }
    } else {
      id = map.get(part);
      if (id === undefined) {
        id = next.value++;
        map.set(part, id);
      }
    }
    ids[i] = id;
  }
  return { parts, count, bare, ids };
}

/**
 * The edit script of a[a0 .. a0+N) into b[b0 .. b0+M), as runs
 * [kind, count] in order (kind 0 keep, 1 delete, 2 insert), by makefun-diff's
 * rule: the greedy forward search with V-vectors, then a backtrack that
 * re-applies the forward choice at every step, so the path is the same one
 * the reference finds.
 */
function myersRuns(a, a0, N, b, b0, M) {
  const A = a.subarray(a0, a0 + N);
  const B = b.subarray(b0, b0 + M);
  if (vBuf.length === 0) vGrow(1, 0);
  let V = vBuf;
  // d = 0: the snake from the first lines along diagonal 0.
  let x = 0;
  while (x < N && x < M && A[x] === B[x]) x++;
  V[0] = x;
  if (x === N && x === M) return [];
  let D = -1;
  let kD = 0;
  for (let d = 1; ; d++) {
    const need = d * d + 2 * d + 1;
    if (need > V.length) {
      vGrow(need, d * d);
      V = vBuf;
    }
    const prevBase = (d - 1) * (d - 1);
    const curBase = d * d;
    const lim = 2 * d;
    // The candidates for diagonal k (j = k + d): the deletion's from k-1,
    // read at prevBase + j - 2, and the insertion's from k+1, at prevBase + j.
    // As j grows by 2, the insertion's value becomes the next step's
    // deletion's, so it is carried forward instead of re-read.
    let pvI = V[prevBase];
    let pvD = -1;
    let done = false;
    for (let j = 0; j <= lim; j += 2) {
      const k = j - d;
      // The deletion, when the line it takes exists; the insertion, when the
      // line it takes exists; the deletion wins when both reach one point.
      let xx = -1;
      if (pvD >= 0 && pvD < N) {
        const xDel = pvD + 1;
        if (pvI < 0 || pvI - k > M || xDel >= pvI) xx = xDel;
      }
      if (xx < 0 && pvI >= 0 && pvI - k <= M) xx = pvI;
      // Carry the candidates on to the next diagonal before anything else.
      const nextPvD = pvI;
      const nextPvI = j + 2 <= lim - 2 ? V[prevBase + j + 2] : -1;
      pvD = nextPvD;
      pvI = nextPvI;
      if (xx < 0) {
        V[curBase + j] = -1;
        continue;
      }
      // The snake: follow every run of equal lines as far as it goes.
      let y = xx - k;
      while (xx < N && y < M && A[xx] === B[y]) {
        xx++;
        y++;
      }
      V[curBase + j] = xx;
      if (xx === N && y === M) {
        D = d;
        kD = k;
        done = true;
        break;
      }
    }
    if (done) break;
  }
  // Backtrack from (D, kD): re-apply the forward choice at each step, so the
  // path is the reference's own, then the snakes it took.
  const rev = [];
  let k = kD;
  x = N;
  for (let d = D; d >= 1; d--) {
    const prevBase = (d - 1) * (d - 1);
    const j = k + d;
    const pvD = j >= 2 ? V[prevBase + j - 2] : -1;
    const pvI = j <= 2 * d - 2 ? V[prevBase + j] : -1;
    let x0;
    let edit;
    let prevK;
    if (pvD >= 0 && pvD < N) {
      const xDel = pvD + 1;
      if (pvI < 0 || pvI - k > M || xDel >= pvI) {
        x0 = xDel;
        edit = DELETE;
        prevK = k - 1;
      } else {
        x0 = pvI;
        edit = INSERT;
        prevK = k + 1;
      }
    } else {
      x0 = pvI;
      edit = INSERT;
      prevK = k + 1;
    }
    const snake = x - x0;
    if (snake > 0) rev.push([KEEP, snake]);
    rev.push([edit, 1]);
    x = V[prevBase + prevK + (d - 1)];
    k = prevK;
  }
  if (V[0] > 0) rev.push([KEEP, V[0]]);
  rev.reverse();
  // Merge runs of one kind (consecutive edits of a kind, with no kept line
  // between them, are one run in the reference's component list).
  const runs = [];
  for (const r of rev) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === r[0]) last[1] += r[1];
    else runs.push([r[0], r[1]]);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, part, bare) {
  return bare ? `${op}${part}\n%\n` : `${op}${part}\n`;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  if (oldText === newText) {
    const n = lineCount(oldText);
    return `${FORMAT} old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }
  const map = new Map();
  const bareMap = new Map();
  const next = { value: 0 };
  const a = tokenize(oldText, map, bareMap, next);
  const b = tokenize(newText, map, bareMap, next);
  const n = a.count;
  const m = b.count;
  const aIds = a.ids;
  const bIds = b.ids;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  runs.push(...myersRuns(aIds, prefix, n - prefix - suffix, bIds, prefix, m - prefix - suffix));
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    const kind = r[0];
    const count = r[1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  const aParts = a.parts;
  const bParts = b.parts;
  const aBare = a.bare;
  const bBare = b.bare;
  const aLast = n - 1;
  const bLast = m - 1;
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aParts[at], aBare && at === aLast));
      for (let i = 0; i < c.dels; i++) {
        const idx = c.o + i;
        out.push(written('-', aParts[idx], aBare && idx === aLast));
      }
      for (let i = 0; i < c.ins; i++) {
        const idx = c.p + i;
        out.push(written('+', bParts[idx], bBare && idx === bLast));
      }
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aParts[at], aBare && at === aLast));
  }
  return out.join('');
}
