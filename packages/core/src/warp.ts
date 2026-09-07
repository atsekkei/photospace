import type { RasterF32 } from "./upsample.ts";

/**
 * 深度から水平カメラ変位の見えを再構成する参照実装(CPU)。
 *
 * GPU描画の代わりではなく、A/B比較画像(§7.3)と幾何カットの挙動を、
 * WebGLコンテキスト無しで再現・検証できるようにするためのもの。
 * 1行ごとに独立した1次元のフォワードワープなので、平行移動は水平方向のみ扱う
 * (パララックスの破綻は水平変位でいちばん素直に出る)。
 *
 * 各行で隣接画素の対 (i, i+1) を、変位後の位置へ張る1つのスパンとして塗る。
 * これはメッシュの三角形1枚に相当し、cut を指定するとその対が深度の不連続を
 * またぐ場合にスパンを捨てる — depthbake-runtime の GLSL_SNIPPETS.boundaryCut と
 * 同じ「幾何を切る」判断をCPUで行うもの。
 */
export interface WarpOptions {
  fovDeg: number;
  farRange: number;
  aspect: number;
  /** ワールド単位の水平カメラ変位 */
  translate: number;
  /**
   * 幾何カットのしきい値(正規化視差)。隣接画素の視差差がこれを超える対を捨てる。
   * 省略時はカットしない(素の displacement = 引き伸ばされた面がそのまま残る)。
   */
  cut?: number;
  /** 穴(どのスパンにも覆われなかった画素)の色。既定は黒 */
  holeColor?: [number, number, number];
}

export interface WarpResult {
  /** RGBA。depth と同解像度 */
  rgba: Uint8ClampedArray<ArrayBuffer>;
  width: number;
  height: number;
  /** 穴になった画素の割合。カットを入れると増える(埋めない方針のため) */
  holeRatio: number;
}

/** 写真(任意解像度)を深度解像度の格子で水平バイリニアサンプリングする */
function samplePhoto(
  photo: ArrayLike<number>,
  photoW: number,
  photoH: number,
  srcX: number,
  row: number,
  depthW: number,
  depthH: number,
  out: [number, number, number],
): void {
  const fx = Math.min(Math.max(((srcX + 0.5) * photoW) / depthW - 0.5, 0), photoW - 1);
  const fy = Math.min(Math.max(((row + 0.5) * photoH) / depthH - 0.5, 0), photoH - 1);
  const x0 = Math.floor(fx);
  const x1 = Math.min(x0 + 1, photoW - 1);
  const y0 = Math.round(fy);
  const t = fx - x0;
  const ia = (y0 * photoW + x0) * 4;
  const ib = (y0 * photoW + x1) * 4;
  for (let c = 0; c < 3; c++) {
    out[c] = photo[ia + c] + (photo[ib + c] - photo[ia + c]) * t;
  }
}

export function warpPhoto(
  photo: ArrayLike<number>,
  photoWidth: number,
  photoHeight: number,
  depth: RasterF32,
  options: WarpOptions,
): WarpResult {
  const { width: w, height: h, data } = depth;
  const tanHalfFov = Math.tan((options.fovDeg * Math.PI) / 360);
  // カメラをt動かしたとき、視差dispの画素が動く量(px)
  const k = (w / (2 * options.aspect * tanHalfFov)) * options.translate;
  const invFar = 1 / options.farRange;

  const rgba = new Uint8ClampedArray(w * h * 4);
  const [hr, hg, hb] = options.holeColor ?? [0, 0, 0];
  const zbuf = new Float32Array(w);
  const srcBuf = new Float32Array(w);
  const color: [number, number, number] = [0, 0, 0];
  let holes = 0;

  for (let y = 0; y < h; y++) {
    zbuf.fill(-Infinity);
    srcBuf.fill(-1);
    for (let i = 0; i < w - 1; i++) {
      const d0 = data[y * w + i];
      const d1 = data[y * w + i + 1];
      if (options.cut !== undefined && Math.abs(d0 - d1) > options.cut) continue;
      const disp0 = invFar + (1 - invFar) * d0;
      const disp1 = invFar + (1 - invFar) * d1;
      const x0 = i - k * disp0;
      const x1 = i + 1 - k * disp1;
      const lo = Math.min(x0, x1);
      const hi = Math.max(x0, x1);
      const start = Math.max(0, Math.ceil(lo));
      const end = Math.min(w - 1, Math.floor(hi));
      const span = x1 - x0;
      for (let x = start; x <= end; x++) {
        const t = Math.abs(span) < 1e-9 ? 0 : (x - x0) / span;
        const disp = disp0 + (disp1 - disp0) * t;
        if (disp <= zbuf[x]) continue;
        zbuf[x] = disp;
        srcBuf[x] = i + t;
      }
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      rgba[o + 3] = 255;
      if (srcBuf[x] < 0) {
        rgba[o] = hr;
        rgba[o + 1] = hg;
        rgba[o + 2] = hb;
        holes++;
        continue;
      }
      samplePhoto(photo, photoWidth, photoHeight, srcBuf[x], y, w, h, color);
      rgba[o] = color[0];
      rgba[o + 1] = color[1];
      rgba[o + 2] = color[2];
    }
  }

  return { rgba, width: w, height: h, holeRatio: holes / (w * h) };
}
