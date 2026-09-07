# Depth model selection

Status: **criteria fixed, model not yet selected.**

This file records *why* a depth model is used, so that swapping one out later is a
matter of re-running the checklist rather than re-deriving it. Nothing here should be
taken as a decision that has already been made — the "Candidates" table lists what has
to be verified, not what has been verified.

## Why the pipeline is model-agnostic

`packages/core/src/estimator.ts` defines the boundary every model has to fit through:

```ts
interface DepthEstimator {
  readonly id: string;
  readonly revision: string;
  readonly kind: "relative" | "metric";
  readonly nativeResolution: number;
  estimate(image: ImageSource): Promise<DepthResult>;
}
```

Everything downstream — guided upsampling, boundary resolution, packing — reads only
`DepthResult`. A model swap touches one file. The current Depth Anything V2 pipeline is
wrapped by `createTransformersEstimator()` and reports `kind: "relative"`.

Upstream model progress is handed to everyone for free, so it is not where this project
differentiates itself. The purpose of taking it is to stop paying for problems that the
upstream already solved (§1 of the alpha spec) — not to win on model quality.

## Selection criteria

A candidate must satisfy all of these:

1. **Absolute scale.** Outputs metres, so `depth.kind: "metric"` can be written into
   `meta.json`. This is what makes disparity amplitude comparable across packages —
   a gallery of photos stops needing per-photo hand tuning.
2. **Runs in `onnxruntime-node`.** Either an ONNX export exists, or one can be produced.
   Browser support is explicitly *not* required: the browser path is preview quality by
   design (§3 of the alpha spec), and stays on the small relative model.
3. **Commercially usable licence.** Verified against the model card itself, not against
   a summary. Depth Anything V2's Base/Large weights are CC-BY-NC-4.0 and therefore
   cannot be used commercially; the Small weights this project currently ships are the
   permissively licensed ones. Any replacement must be checked the same way, and the
   result written into the table below with a link and a date.
4. **Bake time stays reportable.** `depthbake measure` records per-photo bake time; a
   candidate that regresses it by an order of magnitude needs an explicit decision, not
   a silent merge.

## Candidates

| Model | Scale | ONNX export | Licence (verify against model card) | Notes |
| --- | --- | --- | --- | --- |
| Depth Anything V2 Small | relative | yes (`onnx-community/depth-anything-v2-small`) | **in use today** | Current default in `packages/core/src/depth.ts`. Stays as the browser preview model. |
| Depth Pro (Apple) | metric | to verify | to verify | Also estimates focal length — `DepthResult.focalPx` exists for this. |
| UniDepthV2 | metric | to verify | to verify | — |
| Metric3D v2 | metric | to verify | to verify | — |

When one is chosen, replace its row with: the exact repo and revision pinned, the licence
text and the date it was read, the ONNX export path used, and the measured bake time
delta. Leave the rejected rows in place with the reason.

## What changes in the package when a metric model lands

- `meta.depth.kind` becomes `"metric"` and `meta.depth.unit` becomes `"m"`.
- `meta.model.nativeResolution` records the model's own input long edge.
- `boundary.gradientThreshold` can move from a range-relative threshold to an absolute
  one in metres, which is the fix listed in the alpha spec's risk table for
  over-detection on flat surfaces.

Packages without `depth.kind` are read as `"relative"`, so nothing already published
breaks.
