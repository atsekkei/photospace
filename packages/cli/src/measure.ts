import path from "node:path";
import { readFile } from "node:fs/promises";
import { stat } from "node:fs/promises";
import sharp from "sharp";
import {
  measureBoundaryOffset,
  measureStretch,
  unpackDepthRG16,
  warpPhoto,
  type DepthbakeMeta,
  type RasterF32,
} from "depthbake-core";

/**
 * 計測(§7)。ベイク済みパッケージだけを入力にするため、モデル推論を必要としない。
 * 「見栄えが良くなった」ではなく「境界ズレが何px縮んだか」を出すのがこのコマンドの目的。
 */

/** 幾何カットの既定しきい値。depthbake-three の uCut と揃えている */
export const DEFAULT_CUT = 0.02;

export interface LoadedPackage {
  path: string;
  meta: DepthbakeMeta;
  depth: RasterF32;
  /** 写真の輝度を深度解像度へ落としたガイド */
  guide: RasterF32;
  /** 深度解像度の写真RGBA */
  photoRgba: Uint8Array;
  /** mask.pngのBチャンネル(境界カバレッジ)。境界確定済みパッケージのみ */
  boundaryAlpha?: Float32Array;
  bytes: number;
}

async function readMeta(dir: string): Promise<DepthbakeMeta> {
  return JSON.parse(await readFile(path.join(dir, "meta.json"), "utf-8")) as DepthbakeMeta;
}

async function directoryBytes(dir: string, meta: DepthbakeMeta): Promise<number> {
  const files = new Set<string>(["meta.json", "depth.png"]);
  for (const source of meta.photo?.sources ?? []) files.add(source.file);
  if (meta.photo?.file) files.add(meta.photo.file);
  if (meta.mask?.file) files.add(meta.mask.file);
  if (meta.normal?.file) files.add(meta.normal.file);
  let total = 0;
  for (const file of files) {
    try {
      total += (await stat(path.join(dir, file))).size;
    } catch {
      // 宣言されていないファイルは数えない(validateの仕事)
    }
  }
  return total;
}

/** RGBAをグレースケール輝度のFloat32へ落とす */
function toGray(rgba: Uint8Array, width: number, height: number): RasterF32 {
  const data = new Float32Array(width * height);
  for (let i = 0; i < data.length; i++) {
    data[i] = (0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2]) / 255;
  }
  return { width, height, data };
}

export async function loadPackageForMeasurement(dir: string): Promise<LoadedPackage> {
  const meta = await readMeta(dir);
  const { width, height } = meta.depth;

  const depthRaw = await sharp(path.join(dir, "depth.png")).ensureAlpha().raw().toBuffer();
  const depth: RasterF32 = { width, height, data: unpackDepthRG16(depthRaw) };

  // 写真候補は宣言順に試す。最後の砦のphoto.jpgはv2では必ずある
  const candidates = [...(meta.photo?.sources?.map((s) => s.file) ?? []), meta.photo?.file, "photo.jpg"];
  let photoRgba: Uint8Array | undefined;
  for (const file of candidates) {
    if (!file) continue;
    try {
      photoRgba = await sharp(path.join(dir, file))
        .resize(width, height, { fit: "fill" })
        .ensureAlpha()
        .raw()
        .toBuffer();
      break;
    } catch {
      // 次の候補へ
    }
  }
  if (!photoRgba) throw new Error(`写真をデコードできませんでした: ${dir}`);

  let boundaryAlpha: Float32Array | undefined;
  if (meta.boundary?.resolved && meta.mask?.file) {
    const maskRaw = await sharp(path.join(dir, meta.mask.file)).ensureAlpha().raw().toBuffer();
    boundaryAlpha = new Float32Array(width * height);
    for (let i = 0; i < boundaryAlpha.length; i++) boundaryAlpha[i] = maskRaw[i * 4 + 2] / 255;
  }

  return {
    path: dir,
    meta,
    depth,
    guide: toGray(photoRgba, width, height),
    photoRgba,
    boundaryAlpha,
    bytes: await directoryBytes(dir, meta),
  };
}

export interface MeasureResult {
  path: string;
  resolved: boolean;
  boundaryOffset: { medianPx: number; p95Px: number; samples: number; unmatched: number };
  stretch: { translate: number; max: number; p99: number; cutPairs: number };
  /** 幾何カット後に覆われずに残る画素の割合。埋めない方針の代償がここに出る */
  holeRatio: number;
  bandPixelRatio?: number;
  bytes: number;
  depth: { width: number; height: number; kind: string };
  safeExcursion?: { maxTranslate: number; maxRotateDeg: number };
}

export interface MeasureOptions {
  /** 伸長率・穴率を測るカメラ変位。省略時は meta.safeExcursion.maxTranslate */
  translate?: number;
}

export async function measurePackage(dir: string, options: MeasureOptions = {}): Promise<MeasureResult> {
  const pkg = await loadPackageForMeasurement(dir);
  const resolved = pkg.meta.boundary?.resolved === true;
  const aspect = pkg.meta.source.width / pkg.meta.source.height;
  const declared = pkg.meta.safeExcursion?.maxTranslate;
  const translate =
    options.translate ?? (declared !== undefined && Number.isFinite(declared) ? declared : 0.035);
  // 素の深度をカットすると、中間値だらけの帯ごと消える。実際に描かれる形で測る
  const cut = resolved ? DEFAULT_CUT : undefined;
  const camera = {
    fovDeg: pkg.meta.camera.fovDeg,
    farRange: pkg.meta.camera.farRange,
    aspect,
    translate,
  };

  const stretch = measureStretch(pkg.depth, { ...camera, cut });
  const warp = warpPhoto(pkg.photoRgba, pkg.depth.width, pkg.depth.height, pkg.depth, { ...camera, cut });

  let bandPixelRatio: number | undefined;
  if (pkg.boundaryAlpha) {
    let band = 0;
    for (const a of pkg.boundaryAlpha) if (a < 1) band++;
    bandPixelRatio = band / pkg.boundaryAlpha.length;
  }

  return {
    path: dir,
    resolved,
    boundaryOffset: measureBoundaryOffset(pkg.depth, pkg.guide),
    stretch: { translate, ...stretch },
    holeRatio: warp.holeRatio,
    bandPixelRatio,
    bytes: pkg.bytes,
    depth: { width: pkg.depth.width, height: pkg.depth.height, kind: pkg.meta.depth.kind ?? "relative" },
    safeExcursion: pkg.meta.safeExcursion,
  };
}

export function formatMeasureHuman(results: MeasureResult[]): string {
  const lines: string[] = [];
  for (const r of results) {
    lines.push(`${r.path}${r.resolved ? "  [boundary resolved]" : ""}`);
    lines.push(`  boundary offset   median ${r.boundaryOffset.medianPx}px / p95 ${r.boundaryOffset.p95Px}px  (n=${r.boundaryOffset.samples}, unmatched=${r.boundaryOffset.unmatched})`);
    lines.push(`  stretch @${r.stretch.translate.toFixed(4)}  max ${r.stretch.max.toFixed(3)} / p99 ${r.stretch.p99.toFixed(3)}  (cut ${r.stretch.cutPairs} pairs)`);
    lines.push(`  hole ratio        ${(r.holeRatio * 100).toFixed(2)}%`);
    if (r.bandPixelRatio !== undefined) lines.push(`  band pixels       ${(r.bandPixelRatio * 100).toFixed(2)}%`);
    if (r.safeExcursion) {
      lines.push(`  safe excursion    translate ${r.safeExcursion.maxTranslate.toFixed(4)} / rotate ${r.safeExcursion.maxRotateDeg.toFixed(2)}deg`);
    }
    lines.push(`  package           ${(r.bytes / 1024).toFixed(0)}KB  depth ${r.depth.width}x${r.depth.height} (${r.depth.kind})`);
  }
  return lines.join("\n");
}

export interface CompareOptions {
  /** 出力PNGのパス */
  out: string;
  /** カメラ変位。省略時は右側パッケージの safeExcursion.maxTranslate */
  translate?: number;
}

export interface CompareResult {
  out: string;
  translate: number;
  panels: Array<{ path: string; resolved: boolean; holeRatio: number }>;
}

/**
 * A/B比較画像(§7.3)を書き出す。同一写真・同一カメラ変位で2つのパッケージを
 * 左右に並べる。左が素の深度 + 単純displacement、右が境界確定ありという使い方を想定。
 * それぞれ「実際に描かれる形」で描く — 境界確定済みのものだけ幾何カットを適用する。
 */
export async function comparePackages(dirs: string[], options: CompareOptions): Promise<CompareResult> {
  if (dirs.length < 2) throw new Error("compareには2つ以上のpackage directoryが必要です。");
  const packages = await Promise.all(dirs.map(loadPackageForMeasurement));
  const [first] = packages;
  for (const pkg of packages) {
    if (pkg.depth.width !== first.depth.width || pkg.depth.height !== first.depth.height) {
      throw new Error("比較するpackageの深度解像度が一致していません。同じ写真・同じ設定でベイクしてください。");
    }
  }
  const resolvedTranslate =
    options.translate ??
    packages
      .map((pkg) => pkg.meta.safeExcursion?.maxTranslate)
      .find((value): value is number => value !== undefined && Number.isFinite(value)) ??
    0.035;

  const panels = packages.map((pkg) => {
    const resolved = pkg.meta.boundary?.resolved === true;
    const warp = warpPhoto(pkg.photoRgba, pkg.depth.width, pkg.depth.height, pkg.depth, {
      fovDeg: pkg.meta.camera.fovDeg,
      farRange: pkg.meta.camera.farRange,
      aspect: pkg.meta.source.width / pkg.meta.source.height,
      translate: resolvedTranslate,
      cut: resolved ? DEFAULT_CUT : undefined,
    });
    return { pkg, resolved, warp };
  });

  const { width, height } = first.depth;
  const gap = 8;
  const totalWidth = width * panels.length + gap * (panels.length - 1);
  const composite = panels.map((panel, index) => ({
    input: Buffer.from(panel.warp.rgba.buffer, panel.warp.rgba.byteOffset, panel.warp.rgba.byteLength),
    raw: { width, height, channels: 4 as const },
    left: index * (width + gap),
    top: 0,
  }));

  await sharp({
    create: { width: totalWidth, height, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
  })
    .composite(composite)
    .png()
    .toFile(options.out);

  return {
    out: options.out,
    translate: resolvedTranslate,
    panels: panels.map((panel) => ({
      path: panel.pkg.path,
      resolved: panel.resolved,
      holeRatio: panel.warp.holeRatio,
    })),
  };
}
