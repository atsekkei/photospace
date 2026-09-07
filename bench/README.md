# Benchmark set

A fixed set of deliberately hostile photos, used to keep boundary resolution honest.
The images are not committed to this repository — drop your own into the directories
below, keep the set fixed once chosen, and re-run the same commands each time.

```
bench/
├── hair/        # 髪 / 毛皮
├── foliage/     # 樹木の枝葉、逆光のシルエット
├── mesh/        # 金網、手すり、格子
├── translucent/ # ガラス、水面
├── blur/        # モーションブラー
└── flat/        # 平坦な壁 — ネガティブケース
```

`flat/` is not optional. Discontinuity detection that over-fires puts cuts into flat
surfaces, and without a negative case in the set that failure is invisible. A run whose
`flat/` packages report a non-trivial `band pixels` percentage is a regression, however
good the rest of the numbers look.

## Running it

Bake each subject twice — once plain, once with boundaries resolved — so the two can be
measured and shown side by side:

```bash
pnpm build:cli
node packages/cli/dist/index.js bake 'bench/*/*.jpg' --out bench/out/raw
node packages/cli/dist/index.js bake 'bench/*/*.jpg' --out bench/out/resolved --boundary
```

Numbers (§7.1 of the alpha spec — boundary offset, stretch, hole ratio, package size):

```bash
node packages/cli/dist/index.js measure bench/out/raw/* bench/out/resolved/*
```

The A/B image (§7.3), same photo, same camera translation, left raw and right resolved:

```bash
node packages/cli/dist/index.js compare bench/out/raw/hair bench/out/resolved/hair --out bench/ab-hair.png
```

Each panel is rendered the way it is actually drawn: the raw package with plain
displacement, the resolved package with the geometry cut. That is the honest comparison —
applying the cut to a raw depth map would delete the whole smeared band, and skipping it
on a resolved map would throw away the point of resolving.

## Reading the numbers

- **Boundary offset** is the headline. It is the distance in pixels from each depth
  discontinuity to the nearest photo edge, reported as median and p95. `unmatched`
  counts discontinuities with no photo edge within the search radius — a large
  `unmatched` means the two edge thresholds do not suit the photo, and the median
  should not be quoted from that run.
- **Hole ratio** goes *up* after resolution. That is the trade being made: the rubber
  sheet is gone and a bounded gap is there instead. What keeps the gap invisible is
  `safeExcursion`, not the fill.
- **Band pixels** is the over-detection check. Compare `flat/` against the others.
