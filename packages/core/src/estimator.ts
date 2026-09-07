import {
  estimateDepth,
  loadDepthModel,
  MODEL_NAME,
  MODEL_REVISION,
  type DepthModel,
  type ModelDtype,
  type ProgressEvent,
} from "./depth.ts";

/** 推論への入力。ブラウザはdata URL、Node(CLI)は正規化済み画像Blobを渡す */
export type ImageSource = string | URL | Blob;

/**
 * 深度推定の種別。
 * - relative: モデル固有のスケール。パッケージごとに正規化され、絶対量に意味はない
 * - metric: メートル単位の絶対スケール。複数パッケージ間で視差量が共通になる
 */
export type DepthKind = "relative" | "metric";

export interface DepthResult {
  /** 視差または深度の生値(正規化前)。kindによって意味が変わる */
  data: Float32Array;
  width: number;
  height: number;
  kind: DepthKind;
  /** kind === "metric" のとき。現状メートルのみ */
  unit?: "m";
  /** モデルが焦点距離を推定する場合のみ */
  focalPx?: number;
}

/**
 * 深度推定器。ブラウザ実装とNode実装、および将来のmetricモデルが共有する境界面。
 *
 * この境界面を切る目的は、パイプラインの残り(アップサンプリング・境界確定・パッキング)を
 * モデルから独立させること。差し替えの手順は docs/model-selection.md を参照。
 */
export interface DepthEstimator {
  /** モデル識別子。meta.model.name として記録される */
  readonly id: string;
  /** モデルの版。meta.model.revision として記録される */
  readonly revision: string;
  readonly kind: DepthKind;
  /** モデルが内部で扱う入力長辺(px)。アップサンプリング量の見積りに使う */
  readonly nativeResolution: number;
  estimate(image: ImageSource): Promise<DepthResult>;
}

/** Depth Anything V2 (small) が内部で扱う入力長辺 */
const DEPTH_ANYTHING_V2_RESOLUTION = 518;

/** 読み込み済みのtransformers.jsパイプラインを DepthEstimator として包む */
export function createTransformersEstimator(
  model: DepthModel,
  options: { id?: string; revision?: string; nativeResolution?: number } = {},
): DepthEstimator {
  return {
    id: options.id ?? MODEL_NAME,
    revision: options.revision ?? MODEL_REVISION,
    // Depth Anything V2 は相対視差(near=大)を返す。絶対スケールは持たない
    kind: "relative",
    nativeResolution: options.nativeResolution ?? DEPTH_ANYTHING_V2_RESOLUTION,
    async estimate(image) {
      const { width, height, raw } = await estimateDepth(model, image);
      return { data: raw, width, height, kind: "relative" };
    },
  };
}

/** 既定の深度推定器(Depth Anything V2 small)を読み込む */
export async function loadDefaultEstimator(opts?: {
  onProgress?: (p: ProgressEvent) => void;
  dtype?: ModelDtype;
}): Promise<DepthEstimator> {
  return createTransformersEstimator(await loadDepthModel(opts));
}
