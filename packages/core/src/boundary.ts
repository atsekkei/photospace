import type { RasterF32 } from "./upsample.ts";

/**
 * 境界確定(boundary resolution)。
 *
 * 単眼深度推定は、1画素に前景と背景が混在する境界画素で単一の深度値を定義できず、
 * 滑らかな中間値を返す。この中間値をdisplacementに流すと前景と背景をつなぐ
 * 「引き伸ばされた面」が生成される — 深度パララックスで最も目立つ破綻がこれ。
 *
 * ここで行うのは、深度の不連続から境界帯を検出し(1)、帯内をtrimapの未確定領域とし(2)、
 * 写真をガイドにしたエッジ保存フィルタで帯内のアルファを解き(3)、
 * そのアルファで各画素を前景側/背景側の深度へ確定させる(4)、という4段。
 * 帯の外側には一切触れない。
 *
 * 一般的なマッティングモデルを画像全体にかけないのは、それらが「顕著な前景被写体が
 * 1つある」ことを前提にしているため。風景・街並み・室内には前景が存在しないことが多い。
 */

/** 帯内アルファの解法。学習ベースを足す場合はここに識別子が増える */
export type BoundaryMethod = "guided-filter";

export interface BoundaryOptions {
  /**
   * 境界帯の片側幅(px)。省略時はマップ長辺から算出する。
   * 帯幅は「1画素に前景と背景が混ざりうる範囲」なので解像度に比例させる。
   */
  bandWidthPx?: number;
  /**
   * 不連続とみなす深度勾配。深度のダイナミックレンジ(p1..p99)に対する1px当たりの相対値。
   * metric深度では絶対値基準へ切り替えられるが、relative深度ではレンジ相対しか意味を持たない。
   */
  gradientThreshold?: number;
  /**
   * 背景延長の幅(px)。省略時は bandWidthPx。
   * 幾何カットで開く穴を隣接背景画素で何px分覆えるか = 安全カメラ変位の根拠になる。
   */
  backgroundExtendPx?: number;
  /** 帯内マッティングのガイデッドフィルタ設定 */
  guidedFilter?: { radius?: number; eps?: number };
}

export interface BoundaryResult {
  /** 境界確定済みの深度。帯内に中間値を持つ画素は残らない */
  depth: RasterF32;
  /**
   * 各画素が割り当てられた層のカバレッジ(0..1)。帯の外は常に1。
   * 前景へ確定した画素は前景カバレッジ、背景へ確定した画素は背景カバレッジを持つ。
   * つまり「その画素をどれだけ不透明に描いてよいか」であり、1未満は帯内であることを示す。
   */
  alpha: Float32Array;
  /** 1 = 境界帯内(未確定だった画素) */
  band: Uint8Array;
  bandWidthPx: number;
  backgroundExtendPx: number;
  method: BoundaryMethod;
  /** 帯が画像に占める割合。過検出の検知に使う(平坦な壁でこれが大きければ閾値が緩い) */
  bandPixelRatio: number;
  /**
   * 帯内で観測された前景と背景の視差差(d_fg - d_bg)のp99。
   * カメラ変位あたりのディスオクルージョン量に比例するため、safeExcursionの算出に使う。
   * 帯が空の場合は0。
   */
  disparityJumpP99: number;
}

/** 長辺からの既定帯幅。1024pxで6px相当 */
function defaultBandWidth(width: number, height: number): number {
  return Math.max(2, Math.round(Math.max(width, height) / 170));
}

/** 指定分位の値を返す(入力は破壊しない) */
function quantile(values: Float32Array, q: number): number {
  if (values.length === 0) return 0;
  const sorted = Float32Array.from(values).sort();
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * q)));
  return sorted[index];
}

/**
 * [1] 不連続検出。中心差分の勾配がしきい値を超えた画素を不連続候補とする。
 * しきい値は深度のダイナミックレンジ(p1..p99)に対する相対値で決めるため、
 * 正規化のかかり方が写真ごとに違っても同じ感度で効く。
 */
export function detectDiscontinuities(depth: RasterF32, relativeThreshold: number): Uint8Array {
  const { width: w, height: h, data } = depth;
  const range = Math.max(quantile(data, 0.99) - quantile(data, 0.01), 1e-6);
  const limit = relativeThreshold * range;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const xr = Math.min(x + 1, w - 1);
      const xl = Math.max(x - 1, 0);
      const yd = Math.min(y + 1, h - 1);
      const yu = Math.max(y - 1, 0);
      const dx = (data[y * w + xr] - data[y * w + xl]) * 0.5;
      const dy = (data[yd * w + x] - data[yu * w + x]) * 0.5;
      if (Math.sqrt(dx * dx + dy * dy) > limit) out[y * w + x] = 1;
    }
  }
  return out;
}

/**
 * seedからのチェビシェフ距離をBFSで求め、radius以内を1にした帯を返す。
 * 帯幅は数px程度なので、正確なユークリッド距離変換より単純さを取る
 * (斜めの境界で帯がわずかに広がるが、帯は広い方が安全側)。
 */
export function dilate(seed: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  const out = Uint8Array.from(seed);
  if (radius <= 0) return out;
  let frontier: number[] = [];
  for (let i = 0; i < seed.length; i++) if (seed[i]) frontier.push(i);
  for (let step = 0; step < radius && frontier.length > 0; step++) {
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
          if (out[j]) continue;
          out[j] = 1;
          next.push(j);
        }
      }
    }
    frontier = next;
  }
  return out;
}

interface LocalLayers {
  /** 近傍の確定画素のうち最も手前の視差(前景側の深度) */
  fg: Float32Array;
  /** 近傍の確定画素のうち最も奥の視差(背景側の深度) */
  bg: Float32Array;
  /** 前景と背景が分離できたか(近傍に確定画素が無い/差が無い場合は0) */
  valid: Uint8Array;
}

/** 探索窓の上限。帯が異常に厚いときに計算量が発散するのを防ぐ(超えた画素は未確定のまま残す) */
const MAX_LAYER_RADIUS = 32;

/**
 * [2] trimap生成の実体。帯内の各画素について、近傍にある「確定画素」の
 * 最大視差(前景)と最小視差(背景)を取る。全体を前景/背景の2値に分けないのは、
 * 1枚の写真に深度レベルが何段もあるため — 帯ごとの局所的な2層分解にとどめる。
 *
 * 探索窓は画素ごとに広げる。固定半径だと、深度のにじみが広い(=帯が厚い)箇所で
 * 窓が帯を抜けられなかったり、抜けても片側の層しか掴めなかったりする。
 * minJump(不連続とみなす最小の視差差)に達するまで広げ、上限に達しても
 * 2層に分離できない画素は未確定のまま残す(触らない方が安全なため)。
 * 窓が大きく育った箇所では、層の代表値が同じ被写体とは限らない点に注意。
 *
 * 帯の外側(サポート領域)の確定画素は、最も近い帯画素の層をそのまま引き継ぐ。
 * 自分の窓から探すと、帯に遮られて片側の層しか見えないことがあるため。
 */
function localLayers(depth: RasterF32, band: Uint8Array, support: Uint8Array, minJump: number): LocalLayers {
  const { width: w, height: h, data } = depth;
  const fg = new Float32Array(w * h);
  const bg = new Float32Array(w * h);
  const valid = new Uint8Array(w * h);

  // 帯内の各画素から最も近い確定画素までの距離
  const distToKnown = new Int32Array(w * h).fill(-1);
  let frontier: number[] = [];
  for (let i = 0; i < band.length; i++) {
    if (!band[i]) {
      distToKnown[i] = 0;
      frontier.push(i);
    }
  }
  for (let step = 1; frontier.length > 0; step++) {
    const next: number[] = [];
    for (const i of frontier) {
      forEachNeighbor(i, w, h, (j) => {
        if (distToKnown[j] !== -1) return;
        distToKnown[j] = step;
        next.push(j);
      });
    }
    frontier = next;
  }

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!band[i]) continue;
      // 最も近い確定画素へ届くところから始め、2層が分離できるまでリングを広げる。
      // 最近傍の確定画素だけを見ると、帯の片側しか掴めない(手前だけ/奥だけ)。
      const minRadius = distToKnown[i] < 0 ? MAX_LAYER_RADIUS : distToKnown[i] + 1;
      let max = -Infinity;
      let min = Infinity;
      for (let radius = 1; radius <= MAX_LAYER_RADIUS; radius++) {
        const y0 = y - radius;
        const y1 = y + radius;
        const x0 = x - radius;
        const x1 = x + radius;
        for (let ny = Math.max(0, y0); ny <= Math.min(h - 1, y1); ny++) {
          const edgeRow = ny === y0 || ny === y1;
          for (let nx = Math.max(0, x0); nx <= Math.min(w - 1, x1); nx++) {
            // 前の半径で見た内側は飛ばし、増えたリングだけを走査する
            if (!edgeRow && nx !== x0 && nx !== x1) continue;
            const j = ny * w + nx;
            if (band[j]) continue; // 帯内は未確定なので層の代表値には使わない
            const v = data[j];
            if (v > max) max = v;
            if (v < min) min = v;
          }
        }
        if (radius >= minRadius && max - min >= minJump) break;
      }
      if (max === -Infinity || max - min < minJump) continue;
      fg[i] = max;
      bg[i] = min;
      valid[i] = 1;
    }
  }

  // 帯の外側の確定画素へ、最も近い帯画素の層を広げる
  frontier = [];
  for (let i = 0; i < valid.length; i++) if (valid[i]) frontier.push(i);
  while (frontier.length > 0) {
    const next: number[] = [];
    for (const i of frontier) {
      forEachNeighbor(i, w, h, (j) => {
        if (valid[j] || band[j] || !support[j]) return;
        fg[j] = fg[i];
        bg[j] = bg[i];
        valid[j] = 1;
        next.push(j);
      });
    }
    frontier = next;
  }

  return { fg, bg, valid };
}

/** 8近傍を走査する */
function forEachNeighbor(index: number, width: number, height: number, visit: (j: number) => void): void {
  const x = index % width;
  const y = (index / width) | 0;
  for (let dy = -1; dy <= 1; dy++) {
    const ny = y + dy;
    if (ny < 0 || ny >= height) continue;
    for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx;
      if (nx < 0 || nx >= width) continue;
      if (dx === 0 && dy === 0) continue;
      visit(ny * width + nx);
    }
  }
}

/** maskが1の画素だけを使った box sum。SATでO(wh) */
function maskedBoxSum(values: Float64Array, mask: Uint8Array, w: number, h: number, radius: number): Float64Array {
  const sat = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    for (let x = 0; x < w; x++) {
      rowSum += mask[y * w + x] ? values[y * w + x] : 0;
      sat[(y + 1) * (w + 1) + (x + 1)] = sat[y * (w + 1) + (x + 1)] + rowSum;
    }
  }
  const out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      out[y * w + x] =
        sat[(y1 + 1) * (w + 1) + (x1 + 1)] -
        sat[y0 * (w + 1) + (x1 + 1)] -
        sat[(y1 + 1) * (w + 1) + x0] +
        sat[y0 * (w + 1) + x0];
    }
  }
  return out;
}

/**
 * [3] 帯内マッティング。maskが1の画素だけから局所線形モデル(a,b)を推定する
 * ガイデッドフィルタ。通常のガイデッドフィルタを画像全体にかけると、帯から遠い
 * 無関係な画素が線形モデルを汚染するため、統計をマスク内に限定している。
 *
 * 学習ベースのマッティングモデルへ差し替える場合も、境界面はこの関数と同じ
 * (guide, input, mask) → alpha でよい。
 */
export function maskedGuidedFilter(
  guide: RasterF32,
  input: Float32Array,
  mask: Uint8Array,
  opts: { radius?: number; eps?: number } = {},
): Float32Array {
  const { width: w, height: h } = guide;
  const radius = opts.radius ?? 4;
  const eps = opts.eps ?? 1e-4;
  const I = guide.data;

  const ones = new Float64Array(w * h).fill(1);
  const vI = new Float64Array(w * h);
  const vP = new Float64Array(w * h);
  const vII = new Float64Array(w * h);
  const vIP = new Float64Array(w * h);
  for (let i = 0; i < vI.length; i++) {
    vI[i] = I[i];
    vP[i] = input[i];
    vII[i] = I[i] * I[i];
    vIP[i] = I[i] * input[i];
  }

  const count = maskedBoxSum(ones, mask, w, h, radius);
  const sumI = maskedBoxSum(vI, mask, w, h, radius);
  const sumP = maskedBoxSum(vP, mask, w, h, radius);
  const sumII = maskedBoxSum(vII, mask, w, h, radius);
  const sumIP = maskedBoxSum(vIP, mask, w, h, radius);

  const a = new Float64Array(w * h);
  const b = new Float64Array(w * h);
  const modelled = new Uint8Array(w * h);
  for (let i = 0; i < a.length; i++) {
    const n = count[i];
    if (n < 2) continue;
    const meanI = sumI[i] / n;
    const meanP = sumP[i] / n;
    const varI = sumII[i] / n - meanI * meanI;
    const covIP = sumIP[i] / n - meanI * meanP;
    const ai = covIP / (varI + eps);
    a[i] = ai;
    b[i] = meanP - ai * meanI;
    modelled[i] = 1;
  }

  // 係数の平滑化も、係数が定義された画素だけで平均する
  const meanA = maskedBoxSum(a, modelled, w, h, radius);
  const meanB = maskedBoxSum(b, modelled, w, h, radius);
  const modelCount = maskedBoxSum(new Float64Array(w * h).fill(1), modelled, w, h, radius);

  const out = new Float32Array(w * h);
  for (let i = 0; i < out.length; i++) {
    const n = modelCount[i];
    // モデルが立たなかった画素は初期値をそのまま返す(帯外はどのみち使われない)
    out[i] = n < 1 ? input[i] : clamp01((meanA[i] / n) * I[i] + meanB[i] / n);
  }
  return out;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * 深度の境界を確定する。深度マップとガイド(写真の輝度)は同解像度であること。
 * 返る depth は入力とは別の Float32Array で、入力は破壊しない。
 */
export function resolveBoundaries(
  depth: RasterF32,
  guide: RasterF32,
  options: BoundaryOptions = {},
): BoundaryResult {
  const { width: w, height: h } = depth;
  if (guide.width !== w || guide.height !== h) {
    throw new Error("guideはdepthと同解像度である必要があります。");
  }
  const bandWidthPx = options.bandWidthPx ?? defaultBandWidth(w, h);
  const backgroundExtendPx = options.backgroundExtendPx ?? bandWidthPx;
  const gradientThreshold = options.gradientThreshold ?? 0.05;

  // [1] 不連続検出 → 境界帯
  const seeds = detectDiscontinuities(depth, gradientThreshold);
  const band = dilate(seeds, w, h, bandWidthPx);
  // 不連続とみなす最小の視差差。しきい値勾配が2px続けば不連続、という読み方
  const minJump = 2 * gradientThreshold * Math.max(quantile(depth.data, 0.99) - quantile(depth.data, 0.01), 1e-6);

  // [2] trimap。帯内=未確定、帯の外周(フィルタ半径ぶん)=確定側の拘束
  const gfRadius = options.guidedFilter?.radius ?? bandWidthPx;
  const support = dilate(band, w, h, gfRadius);
  const layers = localLayers(depth, band, support, minJump);

  // 前景カバレッジの初期値。確定画素は0/1へ丸め、帯内は深度の位置から補間する
  const initial = new Float32Array(w * h);
  for (let i = 0; i < initial.length; i++) {
    if (!support[i]) continue;
    if (!layers.valid[i]) {
      initial[i] = 1;
      continue;
    }
    const t = clamp01((depth.data[i] - layers.bg[i]) / (layers.fg[i] - layers.bg[i]));
    initial[i] = band[i] ? t : t >= 0.5 ? 1 : 0;
  }

  // [3] 帯内アルファ
  const alphaFg = maskedGuidedFilter(guide, initial, support, {
    radius: gfRadius,
    eps: options.guidedFilter?.eps ?? 1e-4,
  });

  // [4] 深度の境界確定 + 割り当て層のカバレッジ
  const resolved = Float32Array.from(depth.data);
  const alpha = new Float32Array(w * h).fill(1);
  const jumps: number[] = [];
  let bandCount = 0;
  for (let i = 0; i < resolved.length; i++) {
    if (!band[i]) continue;
    bandCount++;
    if (!layers.valid[i]) continue;
    const toForeground = alphaFg[i] >= 0.5;
    resolved[i] = toForeground ? layers.fg[i] : layers.bg[i];
    alpha[i] = toForeground ? alphaFg[i] : 1 - alphaFg[i];
    jumps.push(layers.fg[i] - layers.bg[i]);
  }

  return {
    depth: { width: w, height: h, data: resolved },
    alpha,
    band,
    bandWidthPx,
    backgroundExtendPx,
    method: "guided-filter",
    bandPixelRatio: bandCount / (w * h),
    disparityJumpP99: quantile(Float32Array.from(jumps), 0.99),
  };
}

export interface SafeExcursion {
  /** ワールド単位(z と同じ尺度)でのカメラ平行移動の上限 */
  maxTranslate: number;
  /** 注視深度まわりの旋回角の上限(度) */
  maxRotateDeg: number;
}

/**
 * 背景延長の幅から、破綻(穴の露出)が起きない最大カメラ変位を求める。
 *
 * カメラをt動かしたとき、深度zの点の像はおよそ (W / (2*aspect*tanHalfFov)) * t / z px 動く。
 * 不連続の前後で生じる差 = ディスオクルージョン幅なので、それが背景延長の幅に収まる
 * 範囲を安全域とする。1/z = mix(1/far, 1, d) より 1/z_fg - 1/z_bg = Δd * (1 - 1/far)。
 *
 * pivotZ(注視深度)まわりの旋回に読み替えたものが maxRotateDeg。
 * カメラ中心まわりの純回転は視差を生まないため、ここでの回転は常に軌道回転を指す。
 */
export function computeSafeExcursion(input: {
  disparityJumpP99: number;
  backgroundExtendPx: number;
  mapWidth: number;
  aspect: number;
  fovDeg: number;
  farRange: number;
  pivotZ: number;
}): SafeExcursion {
  const tanHalfFov = Math.tan((input.fovDeg * Math.PI) / 360);
  const inverseZJump = input.disparityJumpP99 * (1 - 1 / input.farRange);
  if (!(inverseZJump > 0)) {
    // 不連続が検出されなかった写真は、この機構の観点では動かし放題
    return { maxTranslate: Infinity, maxRotateDeg: 180 };
  }
  const pixelsPerUnitTranslate = input.mapWidth / (2 * input.aspect * tanHalfFov);
  const maxTranslate = input.backgroundExtendPx / (pixelsPerUnitTranslate * inverseZJump);
  const maxRotateDeg = (Math.atan2(maxTranslate, input.pivotZ) * 180) / Math.PI;
  return { maxTranslate, maxRotateDeg };
}
