import { type DepthModel, MODEL_NAME, MODEL_REVISION } from "./depth.ts";
import { createTransformersEstimator, type DepthEstimator } from "./estimator.ts";
import { normalizeDisparity } from "./normalize.ts";
import { bilinearResizeF32, guidedFilter, resizeRgbaToGrayF32, type RasterF32 } from "./upsample.ts";
import { computeSkyMask, computeEdgeMask } from "./masks.ts";
import { computeNormals } from "./normals.ts";
import { computeSafeExcursion, resolveBoundaries, type BoundaryResult } from "./boundary.ts";
import { packDepthRG16, packMask, packNormal, computeSourceHash, type DepthbakeConfig, type DepthbakeMeta } from "./pack.ts";

export interface SourcePhoto {
  /** パッケージ名やmeta.jsonのsource.fileに使うファイル名 */
  fileName: string;
  /** 元画像のバイト列(ハッシュ計算とphoto.avif生成に使用) */
  bytes: Uint8Array;
  /** モデル推論への入力(ブラウザ: data URL、Node CLI: 正規化済み画像Blob) */
  input: string | URL | Blob;
  width: number;
  height: number;
  /** 元解像度のRGBAピクセル(ガイド画像に使用) */
  rgba: Uint8ClampedArray | Uint8Array;
}

export interface BakedPackage {
  meta: DepthbakeMeta;
  /** RG16パック済み深度 (RGBA raster, depth.width x depth.height) */
  depthRgba: Uint8ClampedArray<ArrayBuffer>;
  /** R=空マスク, G=エッジマスク (RGBA raster, depth解像度)。config.maps.mask有効時のみ */
  maskRgba?: Uint8ClampedArray<ArrayBuffer>;
  /** 法線 (RGBA raster, depth解像度)。config.maps.normal有効時のみ */
  normalRgba?: Uint8ClampedArray<ArrayBuffer>;
  depthWidth: number;
  depthHeight: number;
  /** 境界確定の結果。config.boundary.enabled時のみ。計測やデバッグ出力に使う */
  boundary?: BoundaryResult;
}

export interface BakeOptions {
  /** transformers.jsのパイプライン。estimatorを渡す場合は不要 */
  model?: DepthModel;
  /** 任意の深度推定器。省略時はmodelをDepth Anything V2として包む */
  estimator?: DepthEstimator;
  config: DepthbakeConfig;
  guidedFilter?: { radius?: number; eps?: number };
}

export interface BakeFromDisparityOptions {
  config: DepthbakeConfig;
  guidedFilter?: { radius?: number; eps?: number };
  /**
   * 深度を出したモデルの素性。meta.model と meta.depth.kind に記録される。
   * 省略時は現行の Depth Anything V2 (relative) とみなす。
   */
  estimator?: Pick<DepthEstimator, "id" | "revision" | "kind" | "nativeResolution">;
  /**
   * 計算済みのsourceHash(computeSourceHashの結果)。容量キャップ超過時の再試行のように
   * 同一写真へ繰り返し呼ぶ場合、写真バイト列のSHA-256再計算を省くため呼び出し元から渡せる。
   * 省略時は内部で計算する。
   */
  sourceHash?: string;
}

/** 長辺がmaxSizeになるようリサイズ後の(width,height)を計算する */
function fitLongEdge(width: number, height: number, maxSize: number): [number, number] {
  const scale = maxSize / Math.max(width, height);
  if (scale >= 1) return [width, height];
  return [Math.round(width * scale), Math.round(height * scale)];
}

/**
 * 正規化済み(0..1)の低解像度disparityから、エッジ整合アップサンプリングと
 * (config.maps で有効な場合のみ)マスク・法線の生成を行い、
 * 写真候補を除くラスタデータと meta.json を返す。
 * 推論自体(estimateDepth)はこの関数の外で行う想定 — ビューワのようにdisparityを
 * 既に持っている呼び出し元が、モデル推論を再実行せずに済むようbakePhotoから切り出したもの。
 */
export async function bakeFromDisparity(
  photo: SourcePhoto,
  lowRes: RasterF32,
  normalization: { min: number; max: number },
  opts: BakeFromDisparityOptions,
): Promise<BakedPackage> {
  const { config } = opts;

  const [depthW, depthH] = fitLongEdge(photo.width, photo.height, config.depth.maxSize);
  // ガイド(写真の輝度)はアップサンプリングと境界確定の両方で使うため一度だけ作る
  const guide = resizeRgbaToGrayF32(photo.rgba, photo.width, photo.height, depthW, depthH);
  const upsampled = guidedFilter(guide, bilinearResizeF32(lowRes, depthW, depthH), opts.guidedFilter);

  // 境界確定。有効時のみ深度が置き換わり、カバレッジがmask.pngのBチャンネルへ入る
  const boundary = config.boundary.enabled
    ? resolveBoundaries(upsampled, guide, {
        bandWidthPx: config.boundary.bandWidthPx || undefined,
        gradientThreshold: config.boundary.gradientThreshold,
        backgroundExtendPx: config.boundary.backgroundExtendPx || undefined,
      })
    : undefined;
  const depthRaster = boundary?.depth ?? upsampled;

  // マスク・法線はオプトイン。無効時は計算自体をスキップする(最大でdepth解像度分の処理が省ける)。
  // 境界確定を行った場合はカバレッジの置き場所としてmask.pngが必須になる。
  let maskRgba: Uint8ClampedArray<ArrayBuffer> | undefined;
  if (config.maps.mask || boundary) {
    const sky = computeSkyMask(depthRaster, config.sky.threshold);
    const edge = computeEdgeMask(depthRaster);
    maskRgba = packMask(sky, edge, boundary?.alpha);
  }
  let normalRgba: Uint8ClampedArray<ArrayBuffer> | undefined;
  if (config.maps.normal) {
    const normals = computeNormals(depthRaster, config.camera.fovDeg, config.camera.farRange);
    normalRgba = packNormal(normals.nx, normals.ny, normals.nz);
  }

  const safeExcursion = boundary
    ? computeSafeExcursion({
        disparityJumpP99: boundary.disparityJumpP99,
        backgroundExtendPx: boundary.backgroundExtendPx,
        mapWidth: depthW,
        aspect: photo.width / photo.height,
        fovDeg: config.camera.fovDeg,
        farRange: config.camera.farRange,
        pivotZ: pivotDepthZ(depthRaster.data, config.camera.farRange),
      })
    : undefined;

  const sourceHash = opts.sourceHash ?? (await computeSourceHash(photo.bytes, config));

  const estimator = opts.estimator;
  const meta: DepthbakeMeta = {
    version: 2,
    source: { file: photo.fileName, width: photo.width, height: photo.height },
    depth: {
      width: depthW,
      height: depthH,
      space: "disparity",
      orientation: "near=1",
      normalization,
      ...(estimator && estimator.kind !== "relative" ? { kind: estimator.kind, unit: "m" as const } : {}),
    },
    ...(boundary
      ? {
          boundary: {
            resolved: true,
            bandWidthPx: boundary.bandWidthPx,
            backgroundExtendPx: boundary.backgroundExtendPx,
            method: boundary.method,
            alpha: { file: "mask.png", channel: "b" as const, semantics: "boundary-coverage" as const },
          },
        }
      : {}),
    ...(safeExcursion ? { safeExcursion } : {}),
    ...(maskRgba ? { mask: { file: "mask.png" } } : {}),
    ...(normalRgba ? { normal: { file: "normal.png" } } : {}),
    camera: { fovDeg: config.camera.fovDeg, farRange: config.camera.farRange },
    sky: { threshold: config.sky.threshold },
    model: {
      name: estimator?.id ?? MODEL_NAME,
      revision: estimator?.revision ?? MODEL_REVISION,
      ...(estimator ? { nativeResolution: estimator.nativeResolution } : {}),
    },
    bakedAt: new Date().toISOString(),
    sourceHash,
  };

  return {
    meta,
    depthRgba: packDepthRG16(depthRaster.data),
    maskRgba,
    normalRgba,
    depthWidth: depthW,
    depthHeight: depthH,
    boundary,
  };
}

/**
 * 注視深度(手前から10%分位)のz。safeExcursionの旋回角換算に使う。
 * depthbake-three の DepthbakeCamera.pivotZ と同じ定義。
 */
function pivotDepthZ(depth: Float32Array, farRange: number): number {
  const sorted = Float32Array.from(depth).sort();
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * 0.9)));
  const d = sorted[index];
  return 1 / ((1 - d) / farRange + d);
}

/** 推論→正規化→bakeFromDisparity の一連の処理を行う(CLIなど推論から自前で行う呼び出し元向け) */
export async function bakePhoto(photo: SourcePhoto, opts: BakeOptions): Promise<BakedPackage> {
  const estimator =
    opts.estimator ??
    (opts.model
      ? createTransformersEstimator(opts.model)
      : undefined);
  if (!estimator) throw new Error("bakePhotoにはmodelまたはestimatorが必要です。");
  const { width: rawW, height: rawH, data: raw } = await estimator.estimate(photo.input);
  const { data, min, max } = normalizeDisparity(raw);
  const lowRes: RasterF32 = { width: rawW, height: rawH, data };
  return bakeFromDisparity(photo, lowRes, { min, max }, { ...opts, estimator });
}
