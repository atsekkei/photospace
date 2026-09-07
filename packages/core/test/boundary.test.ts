import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveBoundaries, detectDiscontinuities, computeSafeExcursion } from "../src/boundary.ts";
import { measureBoundaryOffset, measureStretch } from "../src/metrics.ts";
import type { RasterF32 } from "../src/upsample.ts";

const W = 64;
const H = 32;
const EDGE = 32;

/** 深度は境界で5px幅ににじみ、写真は同じ位置に硬いエッジを持つ — 破綻の典型例 */
function smearedBoundary(rampHalfWidth: number): { depth: RasterF32; guide: RasterF32 } {
  const depth = new Float32Array(W * H);
  const guide = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const t = Math.min(1, Math.max(0, (x - (EDGE - rampHalfWidth)) / (2 * rampHalfWidth)));
      depth[y * W + x] = 0.9 + (0.2 - 0.9) * t;
      guide[y * W + x] = x < EDGE ? 0.85 : 0.15;
    }
  }
  return { depth: { width: W, height: H, data: depth }, guide: { width: W, height: H, data: guide } };
}

test("resolveBoundaries leaves no intermediate depth inside the band", () => {
  const { depth, guide } = smearedBoundary(5);
  const result = resolveBoundaries(depth, guide, { bandWidthPx: 6 });
  for (let i = 0; i < result.depth.data.length; i++) {
    if (!result.band[i]) continue;
    const v = result.depth.data[i];
    assert.ok(
      Math.abs(v - 0.9) < 1e-5 || Math.abs(v - 0.2) < 1e-5,
      `帯内の画素が中間値を持っています: ${v}`,
    );
  }
});

test("resolveBoundaries snaps the depth discontinuity onto the photo edge", () => {
  const { depth, guide } = smearedBoundary(5);
  const before = measureBoundaryOffset(depth, guide);
  const after = measureBoundaryOffset(resolveBoundaries(depth, guide, { bandWidthPx: 6 }).depth, guide);
  assert.ok(before.medianPx > 0, `前提が崩れています (before.medianPx=${before.medianPx})`);
  assert.ok(after.medianPx <= before.medianPx, `境界ズレが改善していません: ${before.medianPx} -> ${after.medianPx}`);
  assert.ok(after.p95Px < before.p95Px, `p95が改善していません: ${before.p95Px} -> ${after.p95Px}`);
});

test("resolveBoundaries reports coverage of 1 outside the band", () => {
  const { depth, guide } = smearedBoundary(5);
  const result = resolveBoundaries(depth, guide, { bandWidthPx: 6 });
  for (let i = 0; i < result.alpha.length; i++) {
    if (result.band[i]) continue;
    assert.equal(result.alpha[i], 1);
  }
});

test("resolveBoundaries does not cut a flat, textured surface (negative case)", () => {
  const depth: RasterF32 = { width: W, height: H, data: new Float32Array(W * H).fill(0.5) };
  const guide: RasterF32 = { width: W, height: H, data: new Float32Array(W * H) };
  for (let i = 0; i < guide.data.length; i++) guide.data[i] = ((i % 7) / 7) * 0.4 + 0.3;
  const result = resolveBoundaries(depth, guide, { bandWidthPx: 6 });
  assert.equal(result.bandPixelRatio, 0);
  assert.deepEqual([...result.depth.data], [...depth.data]);
});

test("detectDiscontinuities scales with the depth dynamic range, not absolute values", () => {
  const wide = new Float32Array(W * H);
  const narrow = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      wide[y * W + x] = x < EDGE ? 1 : 0;
      narrow[y * W + x] = x < EDGE ? 0.51 : 0.5;
    }
  }
  const a = detectDiscontinuities({ width: W, height: H, data: wide }, 0.05);
  const b = detectDiscontinuities({ width: W, height: H, data: narrow }, 0.05);
  assert.deepEqual([...a], [...b]);
});

test("computeSafeExcursion shrinks as the disparity jump grows", () => {
  const base = {
    backgroundExtendPx: 6,
    mapWidth: 1024,
    aspect: 1.5,
    fovDeg: 55,
    farRange: 12,
    pivotZ: 3,
  };
  const small = computeSafeExcursion({ ...base, disparityJumpP99: 0.2 });
  const large = computeSafeExcursion({ ...base, disparityJumpP99: 0.8 });
  assert.ok(large.maxTranslate < small.maxTranslate);
  assert.ok(large.maxRotateDeg < small.maxRotateDeg);
});

test("computeSafeExcursion is unbounded when no discontinuity was found", () => {
  const result = computeSafeExcursion({
    disparityJumpP99: 0,
    backgroundExtendPx: 6,
    mapWidth: 1024,
    aspect: 1.5,
    fovDeg: 55,
    farRange: 12,
    pivotZ: 3,
  });
  assert.equal(result.maxTranslate, Infinity);
});

test("safeExcursion keeps stretch bounded at the declared translate", () => {
  const { depth, guide } = smearedBoundary(5);
  const resolved = resolveBoundaries(depth, guide, { bandWidthPx: 6, backgroundExtendPx: 6 });
  const camera = { fovDeg: 55, farRange: 12, aspect: W / H };
  const safe = computeSafeExcursion({
    disparityJumpP99: resolved.disparityJumpP99,
    backgroundExtendPx: resolved.backgroundExtendPx,
    mapWidth: W,
    pivotZ: 3,
    ...camera,
  });
  // 幾何カットが捨てる対を除いた伸長率。カットと同じ条件で測る
  const stretch = measureStretch(resolved.depth, { ...camera, translate: safe.maxTranslate, cut: 0.02 });
  assert.ok(stretch.cutPairs > 0, "カットされる対が1つも無いのは前提が崩れています");
  assert.ok(stretch.max <= 1.05, `残った幾何が伸びています: ${stretch.max}`);
});

test("boundary resolution lowers stretch, each map measured as it is actually rendered", () => {
  const { depth, guide } = smearedBoundary(5);
  const camera = { fovDeg: 55, farRange: 12, aspect: W / H, translate: 0.3 };
  // 素の深度はカットしない(帯全体が中間値なので、カットすると帯ごと消える)。
  // 境界確定済みの深度だけが、カットして成立する状態になっている。
  const before = measureStretch(depth, camera);
  const after = measureStretch(resolveBoundaries(depth, guide, { bandWidthPx: 6 }).depth, {
    ...camera,
    cut: 0.02,
  });
  assert.ok(before.max > 1.05, `前提が崩れています (before.max=${before.max})`);
  assert.ok(after.max < before.max, `伸長率が改善していません: ${before.max} -> ${after.max}`);
});
