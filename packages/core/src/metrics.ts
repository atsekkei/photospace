import type { RasterF32 } from "./upsample.ts";
import { detectDiscontinuities } from "./boundary.ts";

/**
 * 計測(§7.1)。「見栄えが良くなった」を「計測して改善した」に変えるための指標。
 * ここに置く関数はベイク済みパッケージからも再計算できる(モデル推論を必要としない)。
 */

/** 輝度勾配がしきい値を超えた画素を写真のエッジとみなす */
function detectPhotoEdges(guide: RasterF32, threshold: number): Uint8Array {
  const { width: w, height: h, data } = guide;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const xr = Math.min(x + 1, w - 1);
      const xl = Math.max(x - 1, 0);
      const yd = Math.min(y + 1, h - 1);
      const yu = Math.max(y - 1, 0);
      const dx = (data[y * w + xr] - data[y * w + xl]) * 0.5;
      const dy = (data[yd * w + x] - data[yu * w + x]) * 0.5;
      if (Math.sqrt(dx * dx + dy * dy) > threshold) out[y * w + x] = 1;
    }
  }
  return out;
}

/** seedからのチェビシェフ距離を返す。到達しない画素は Infinity */
function distanceField(seed: Uint8Array, width: number, height: number, maxDistance: number): Float32Array {
  const dist = new Float32Array(width * height).fill(Infinity);
  let frontier: number[] = [];
  for (let i = 0; i < seed.length; i++) {
    if (seed[i]) {
      dist[i] = 0;
      frontier.push(i);
    }
  }
  for (let step = 1; step <= maxDistance && frontier.length > 0; step++) {
    const next: number[] = [];
    for (const i of frontier) {
      const x = i % width;
      const y = (i / width) | 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const j = ny * width + nx;
          if (dist[j] !== Infinity) continue;
          dist[j] = step;
          next.push(j);
        }
      }
    }
    frontier = next;
  }
  return dist;
}

function quantileOf(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * q)));
  return sorted[index];
}

export interface BoundaryOffsetOptions {
  /** 深度の不連続とみなす相対勾配。resolveBoundaries と同じ既定値 */
  depthThreshold?: number;
  /** 写真のエッジとみなす輝度勾配(0..1スケール) */
  photoThreshold?: number;
  /** 探索の打ち切り距離(px)。これを超えるものは対応する写真エッジ無しとして除外する */
  maxDistancePx?: number;
}

export interface BoundaryOffsetResult {
  /** 深度の不連続画素から最も近い写真エッジまでの距離(px)の中央値 */
  medianPx: number;
  p95Px: number;
  /** 評価に使えた不連続画素数 */
  samples: number;
  /** 打ち切り距離内に写真エッジが見つからなかった不連続画素数(過検出の指標) */
  unmatched: number;
}

/**
 * 境界ズレ。深度の不連続位置と写真のエッジ位置の距離(px)。
 * 深度が写真の輪郭にどれだけ乗っているかを測るもので、境界確定の効果はここに出る。
 */
export function measureBoundaryOffset(
  depth: RasterF32,
  guide: RasterF32,
  options: BoundaryOffsetOptions = {},
): BoundaryOffsetResult {
  if (guide.width !== depth.width || guide.height !== depth.height) {
    throw new Error("guideはdepthと同解像度である必要があります。");
  }
  const maxDistance = options.maxDistancePx ?? 16;
  const depthEdges = detectDiscontinuities(depth, options.depthThreshold ?? 0.05);
  const photoEdges = detectPhotoEdges(guide, options.photoThreshold ?? 0.06);
  const dist = distanceField(photoEdges, depth.width, depth.height, maxDistance);

  const distances: number[] = [];
  let unmatched = 0;
  for (let i = 0; i < depthEdges.length; i++) {
    if (!depthEdges[i]) continue;
    if (dist[i] === Infinity) unmatched++;
    else distances.push(dist[i]);
  }
  return {
    medianPx: quantileOf(distances, 0.5),
    p95Px: quantileOf(distances, 0.95),
    samples: distances.length,
    unmatched,
  };
}

export interface StretchOptions {
  fovDeg: number;
  farRange: number;
  aspect: number;
  /** ワールド単位のカメラ平行移動量 */
  translate: number;
  /**
   * 幾何カットのしきい値(正規化視差)。これを超える視差差を持つ隣接対は
   * 描画時に捨てられるため、伸長率の対象から外す。
   *
   * 指定しないと境界確定済みの深度が不利に出る — 確定後は不連続が1画素対に
   * 集中するので、その対だけが極端な伸長比を持つ。実際にはその対こそが
   * カットされる対なので、カットと同じ条件で測らないと意味が合わない。
   */
  cut?: number;
}

export interface StretchResult {
  /** 隣接テクセル間隔の最大伸長比(1 = 伸びない) */
  max: number;
  p99: number;
  /** カットされた(伸長率の対象から外した)隣接対の数 */
  cutPairs: number;
}

/**
 * 伸長率。規定のカメラ変位で、隣接テクセル間隔が何倍に伸びるか。
 *
 * カメラをx方向にt動かすと、視差dの画素は (W / (2*aspect*tan(fov/2))) * t * (1/z) px 動く。
 * 隣接画素の 1/z の差がそのまま間隔の変化になるので、伸長比は
 * |1 + k*t*(1/z_i - 1/z_{i+1})| で求まる (k = 画素/ワールド単位)。
 */
export function measureStretch(depth: RasterF32, options: StretchOptions): StretchResult {
  const { width: w, height: h, data } = depth;
  const tanHalfFov = Math.tan((options.fovDeg * Math.PI) / 360);
  const k = w / (2 * options.aspect * tanHalfFov);
  const scale = k * options.translate * (1 - 1 / options.farRange);

  const ratios: number[] = [];
  let max = 1;
  let cutPairs = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w - 1; x++) {
      const i = y * w + x;
      if (options.cut !== undefined && Math.abs(data[i] - data[i + 1]) > options.cut) {
        cutPairs++;
        continue;
      }
      const ratio = Math.abs(1 + scale * (data[i] - data[i + 1]));
      ratios.push(ratio);
      if (ratio > max) max = ratio;
    }
  }
  return { max, p99: quantileOf(ratios, 0.99), cutPairs };
}
