# png-squeeze-wibumetal

[![make.fun bounty](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Multi-plan PNG squeezer for make.fun's ["Squeeze screenshots into the smallest PNG, 27 November 2026"](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty ($100 in USDC).

## How it works

`main.ts` (Node 22, built-ins only) reads each `/input/<id>/image.png` (1280×720 RGBA)
and writes the smallest lossless PNG it can find:

1. **Colour-layout reduction** — palette (≤256 colours, tried in luminance order and
   first-seen order), grey, grey+alpha, RGB, or RGBA, whichever compresses smallest.
2. **Eight whole-image filter plans** — all-Paeth, all-Up, all-Sub, min-|byte| adaptive,
   entropy-adaptive, Sub/Up/Paeth trio adaptive, all-None, all-Average.
3. **Two-stage zlib search** — all plans ranked cheaply at level 6 (level-6 ranking
   agrees with level-9 ranking on the practice set), then level 9 + strategy variants
   (filtered / Huffman-only / RLE) and memLevel 9 for the top plans only.

Deterministic (fixed comparisons, no clock, no randomness) and fast: ~11 s for all
8 images on one CPU, well under the 60 s wall.

## Practice-set score (grade-local)

| instance | points (of 1000) |
|---|---:|
| i001 | 718.370 |
| i002 | 705.539 |
| i003 | 672.079 |
| i004 | 659.559 |
| i005 | 742.215 |
| i006 | 689.951 |
| i007 | 701.871 |
| i008 | 700.754 |
| **total** | **5590.338 / 8000** |

House baseline fixed-paeth 1.0.0: 3363.194. The @fahimasl probe reference: 4995.905.

## Usage

```sh
node main.ts   # reads /input/<id>/image.png, writes /output/<id>/image.png
```

Set `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` to override the paths (handy locally).

## License

MIT — see [LICENSE](LICENSE).
