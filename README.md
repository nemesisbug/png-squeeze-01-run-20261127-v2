# SqueezeShot v2 — Adaptive PNG Re-encoder

[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/nemesisbug/png-squeeze-01-run-20261127-v2/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/nemesisbug/png-squeeze-01-run-20261127-v2/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Entry for make.fun **"Squeeze screenshots into the smallest PNG, 27 November 2026"**
(`png-squeeze-01-run-20261127`). Re-encodes each 1280×720 screenshot losslessly
into the smallest PNG it can, inside the 60-second wall for the whole set of 8.

Practice set (kit scorer): **718,983** — 8/8 exact, ~43 s wall.

## How it works

1. **Decode** the input PNG to RGBA (any accepted colour type: grey, RGB,
   palette, grey+alpha, RGBA, with PLTE/tRNS).
2. **Screen** the forms the kit's scale compressor tries — palette by count and
   by luminance; grey / grey+alpha / RGB / RGBA, with a tRNS key when the image
   has exactly one fully transparent value — and their filter choices (fixed
   0/1/2/4, minsum, pairs, brute force) at zlib level 6, first on a tie.
3. **Recompress** the winner's filtered data with an optimal DEFLATE
   (zopfli-style, written from scratch in this repo):
   - hash-chain LZ77 match finder returning both the longest match and a
     best-scoring match per position (bits saved under a fixed-cost model, so a
     slightly shorter match at a near distance can win);
   - DP optimal parse over the length-code boundary candidates;
   - iteratively refined dynamic Huffman tables (3 iterations), with a
     fixed-Huffman fallback per block.
   - Falls back to zlib-9 / the screen's zlib-6 stream whenever either is
     smaller, so no instance ever does worse than plain zlib.
4. **Write** the PNG: IHDR, PLTE, tRNS (when the form has them), one IDAT with
   the chosen zlib stream, IEND. No other chunks.

Deterministic: no clock, no randomness — two runs produce byte-identical output.

Tuning: the match-finder chain is 384. Longer chains (512–1024) gain a few
thousand more practice points but push the wall toward 60 s on a contended
machine; 384 keeps ~16 s of margin at a cost of ~5–7k points.

## Run

```sh
node main.ts
```

Reads `MAKEFUN_INPUT_DIR` (default `/input`), writes `MAKEFUN_OUTPUT_DIR`
(default `/output`), one `image.png` per instance id.

## Layout

- `main.ts` — the whole entry (PNG codec, forms/filters/screen, optimal DEFLATE, driver).
- `LICENSE` — MIT.

## Score notes

- v1 ("SqueezeShot", submission `01a21bf8`) scored 704,293 on the practice set.
- v2 scores 718,983 on the same set (+14,690), with every instance beating
  its zlib-9 recompression of the same filtered data.
