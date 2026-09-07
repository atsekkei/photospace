#!/usr/bin/env node
import { Command } from "commander";
import { runBake } from "./bake.ts";
import { formatInspectionHuman, inspectPackage, validatePackages } from "./package.ts";
import { comparePackages, formatMeasureHuman, measurePackage } from "./measure.ts";

const program = new Command();
program.name("depthbake").description("Depthbake CLI — 深度推定パッケージの一括ベイク");

program
  .command("bake")
  .description("写真候補とdepth.png/meta.json(+オプションのmask/normal)を含むパッケージを一括生成する")
  .argument("<patterns...>", "入力画像のパス・globパターン・ディレクトリ")
  .option("--config <path>", "depthbake.config.json のパス")
  .option("--out <dir>", "出力先ディレクトリ", "out")
  .option("--mask", "mask.png(空マスク+エッジマスク)を同梱する")
  .option("--normal", "normal.png(ワールド法線)を同梱する")
  .option("--boundary", "境界確定を行う(深度の不連続帯でアルファを解き、mask.pngのBへ格納する)")
  .option("--force", "source hashが一致しても再ベイクする")
  .option("--dry-run", "入力・出力先・設定を解決し、モデルを読み込まずに終了する")
  .option("--json", "機械可読JSONだけをstdoutへ出力する")
  .option("--quiet", "通常の進捗出力を抑制する")
  .action(async (patterns: string[], options: { config?: string; out: string; mask?: boolean; normal?: boolean; boundary?: boolean; force?: boolean; dryRun?: boolean; json?: boolean; quiet?: boolean }) => {
    const result = await runBake(patterns, options);
    if (options.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
    if (result.failed > 0) process.exitCode = 1;
  });

program
  .command("validate")
  .description("Depthbake package のファイルとmeta.json整合性を検証する")
  .argument("<packages...>", "検証する package directory")
  .option("--max-bytes <bytes>", "package size budget", (value) => Number.parseInt(value, 10))
  .option("--json", "機械可読JSONだけをstdoutへ出力する")
  .action(async (packages: string[], options: { maxBytes?: number; json?: boolean }) => {
    const results = await validatePackages(packages, { maxBytes: options.maxBytes });
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ valid: results.every((result) => result.valid), packages: results }, null, 2)}\n`);
    } else {
      for (const result of results) {
        const line = result.valid ? `OK    ${result.path}` : `FAIL  ${result.path}`;
        (result.valid ? console.log : console.error)(line);
        for (const error of result.errors) console.error(`      ${error}`);
      }
    }
    if (results.some((result) => !result.valid)) process.exitCode = 1;
  });

program
  .command("inspect")
  .description("Depthbake package の要約を表示する")
  .argument("<package>", "inspectする package directory")
  .option("--json", "機械可読JSONだけをstdoutへ出力する")
  .action(async (packagePath: string, options: { json?: boolean }) => {
    const result = await inspectPackage(packagePath);
    if (options.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      console.log(formatInspectionHuman(result));
    }
    if (!result.valid) process.exitCode = 1;
  });

program
  .command("measure")
  .description("境界ズレ・伸長率・穴率を計測する(モデル推論は不要)")
  .argument("<packages...>", "計測する package directory")
  .option("--translate <units>", "伸長率・穴率を測るカメラ変位(既定: meta.safeExcursion.maxTranslate)", (value) => Number.parseFloat(value))
  .option("--json", "機械可読JSONだけをstdoutへ出力する")
  .action(async (packages: string[], options: { translate?: number; json?: boolean }) => {
    const results = [];
    for (const dir of packages) results.push(await measurePackage(dir, { translate: options.translate }));
    if (options.json) {
      process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
    } else {
      console.log(formatMeasureHuman(results));
    }
  });

program
  .command("compare")
  .description("同一カメラ変位でのA/B比較画像を書き出す(左: 素の深度、右: 境界確定あり など)")
  .argument("<packages...>", "並べる package directory(2つ以上)")
  .requiredOption("--out <file>", "出力PNGのパス")
  .option("--translate <units>", "カメラ変位(既定: 宣言されたsafeExcursion.maxTranslate)", (value) => Number.parseFloat(value))
  .option("--json", "機械可読JSONだけをstdoutへ出力する")
  .action(async (packages: string[], options: { out: string; translate?: number; json?: boolean }) => {
    const result = await comparePackages(packages, { out: options.out, translate: options.translate });
    if (options.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      console.log(`${result.out}  (translate ${result.translate.toFixed(4)})`);
      for (const panel of result.panels) {
        console.log(`  ${panel.resolved ? "resolved" : "raw     "}  hole ${(panel.holeRatio * 100).toFixed(2)}%  ${panel.path}`);
      }
    }
  });

program.parseAsync(process.argv);
