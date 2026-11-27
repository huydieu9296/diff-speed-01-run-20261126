# Faster makefun-diff

[![make.fun](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![Rank](https://make.fun/badge/diff-speed-01-run-20261126/huydieu9296/diff-speed-01-run-20261126/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![Reward](https://make.fun/badge/diff-speed-01-run-20261126/huydieu9296/diff-speed-01-run-20261126/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)

A faster drop-in for make.fun's own makefun-diff 1.0.0: `solve.js` answers every
case exactly as makefun-diff does — same patch, byte for byte, on every input,
including its Myers tie-break (deletion before insertion when both reach one
point), its no-prune edge diagonals, its 3-line hunk context, and its `%`
marker for lines with no trailing newline — but runs the search on interned
line ids with typed-array V-vectors instead of jsdiff's allocation-heavy path
objects.

## Layout

- `solve.js` — the entry: `run(input)` returns makefun-diff's patch for
  `{old, new}`. No dependencies. Lines are interned once to small integer ids
  (a bare last line never shares an id with the same text ending in `\n`);
  the common prefix and suffix are trimmed on ids; the Myers greedy search
  runs on one reusable flat `Int32Array` of V-vectors (`V[d]` at offsets
  `[d*d, d*d + 2d]`, the insertion candidate carried from one diagonal to the
  next), then a backtrack re-applies the forward choice at every step so the
  path is the reference's own; the patch is built straight from the
  backtracked runs.
- `main.ts` — the harness driver: reads `/input/cases.json`, answers each case
  with `run`, writes `/output/answers.json`. Turns V8's incremental marking
  off, as the house baseline does.
- `package.json` — `{"type": "module"}` so Node treats the entry as ESM
  without a reparse.

## Results on the practice set (local, this machine)

- Correctness: 4/4 practice cases identical to makefun-diff 1.0.0, byte for
  byte; `grade-local` says `passed: 1`.
- Fuzz: 87 crafted + random checks against the reference (identical/empty
  texts, bare last lines, CRLF, `\r` inside lines, repeated-line runs grown
  and shrunk, swapped blocks, moved blocks, generator-scale 20k–40k-line
  cases), 0 failures; plus 12/12 cases drawn fresh from the kit's own
  generator on three new seeds, all identical to the oracle.
- Speed (solve only, median of 8 runs over the 4 practice cases, ~4.1M
  chars): ~290 ms vs makefun-diff's ~1350 ms — about 4.7x.
