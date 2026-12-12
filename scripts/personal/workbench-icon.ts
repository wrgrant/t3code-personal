#!/usr/bin/env node
// Personal fork: draws the Workbench app icon in code and writes every size the apps use.
//   node scripts/personal/workbench-icon.ts [--option bench|pegboard|monogram] [--compare <dir>]
// Writes assets/personal/workbench/: the macOS icns (build-personal-app.ts swaps it into the
// bundle), the iOS 1024 (no alpha, the system rounds it; Expo makes the smaller sizes from it)
// and the web mark. Upstream's trademark policy asks forks for their own name and icon, so nothing
// here borrows a T3 shape. --compare also renders every option at Dock sizes for review.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- a bare-node asset script.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const repoRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../..",
);
export const WORKBENCH_ASSETS = NodePath.join(repoRoot, "assets/personal/workbench");

interface IconOption {
  readonly background: string;
  readonly backgroundEnd: string;
  /** Artwork on a 100x100 grid. */
  readonly glyph: string;
}

export const ICON_OPTIONS = {
  // A workbench seen side on: top, legs, stretcher, one block of work on it.
  bench: {
    background: "#1d2733",
    backgroundEnd: "#121921",
    glyph: `
      <rect x="14" y="40" width="72" height="10" rx="2" fill="#f0a33c"/>
      <rect x="21" y="50" width="8" height="32" rx="1.5" fill="#f0a33c"/>
      <rect x="71" y="50" width="8" height="32" rx="1.5" fill="#f0a33c"/>
      <rect x="29" y="66" width="42" height="5" fill="#c9832a"/>
      <rect x="55" y="26" width="17" height="14" rx="1.5" fill="#e8edf2"/>`,
  },
  // A W drawn on pegboard, the wall above a bench.
  pegboard: {
    background: "#f1e6d2",
    backgroundEnd: "#e4d4b6",
    glyph: `
      ${[20, 35, 50, 65, 80]
        .flatMap((x) =>
          [20, 35, 50, 65, 80].map((y) => `<circle cx="${x}" cy="${y}" r="2.2" fill="#c8b48f"/>`),
        )
        .join("")}
      <polyline points="22,30 36,72 50,42 64,72 78,30" fill="none" stroke="#1f2a36"
        stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>`,
  },
  // A W resting on a bench top.
  monogram: {
    background: "#1d2733",
    backgroundEnd: "#121921",
    glyph: `
      <polyline points="24,24 37,60 50,34 63,60 76,24" fill="none" stroke="#f0a33c"
        stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>
      <rect x="16" y="70" width="68" height="8" rx="2" fill="#e8edf2"/>`,
  },
} satisfies Record<string, IconOption>;

export type IconOptionName = keyof typeof ICON_OPTIONS;
export const DEFAULT_ICON: IconOptionName = "bench";

const gradient = (option: IconOption) =>
  `<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="${option.background}"/>
    <stop offset="1" stop-color="${option.backgroundEnd}"/></linearGradient></defs>`;

/** macOS: Apple's grid puts an 824pt rounded square on the 1024 canvas, with a soft shadow. */
export function macSvg(option: IconOption): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  ${gradient(option)}
  <defs><filter id="shadow" x="-10%" y="-10%" width="120%" height="130%">
    <feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#000" flood-opacity="0.3"/></filter></defs>
  <rect x="100" y="100" width="824" height="824" rx="185" fill="url(#bg)" filter="url(#shadow)"/>
  <g transform="translate(100 100) scale(8.24)">${option.glyph}</g>
</svg>`;
}

/** iOS: a full-bleed square; the system applies the mask. */
export function iosSvg(option: IconOption): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  ${gradient(option)}
  <rect width="1024" height="1024" fill="url(#bg)"/>
  <g transform="scale(10.24)">${option.glyph}</g>
</svg>`;
}

type Sharp = (input: Buffer) => {
  resize: (w: number, h: number) => ReturnType<Sharp>;
  flatten: (o: { background: string }) => ReturnType<Sharp>;
  removeAlpha: () => ReturnType<Sharp>;
  png: () => ReturnType<Sharp>;
  toFile: (path: string) => Promise<unknown>;
};

function loadSharp(): Sharp {
  const require = NodeModule.createRequire(NodePath.join(repoRoot, "apps/desktop/package.json"));
  try {
    return require("sharp") as Sharp;
  } catch {
    return NodeModule.createRequire(require.resolve("electron-builder"))("sharp") as Sharp;
  }
}

async function writeMacIcns(sharp: Sharp, svg: string, outFile: string) {
  const iconset = `${outFile.replace(/\.icns$/u, "")}.iconset`;
  NodeFS.rmSync(iconset, { recursive: true, force: true });
  NodeFS.mkdirSync(iconset, { recursive: true });
  const source = Buffer.from(svg);
  for (const size of [16, 32, 128, 256, 512]) {
    await sharp(source).resize(size, size).png().toFile(`${iconset}/icon_${size}x${size}.png`);
    await sharp(source)
      .resize(size * 2, size * 2)
      .png()
      .toFile(`${iconset}/icon_${size}x${size}@2x.png`);
  }
  NodeChildProcess.execFileSync("iconutil", ["-c", "icns", iconset, "-o", outFile]);
  NodeFS.rmSync(iconset, { recursive: true, force: true });
}

export async function writeWorkbenchAssets(name: IconOptionName = DEFAULT_ICON) {
  const sharp = loadSharp();
  const option = ICON_OPTIONS[name];
  NodeFS.mkdirSync(WORKBENCH_ASSETS, { recursive: true });
  const mac = macSvg(option);
  NodeFS.writeFileSync(NodePath.join(WORKBENCH_ASSETS, "icon-macos.svg"), mac);
  await sharp(Buffer.from(mac))
    .png()
    .toFile(NodePath.join(WORKBENCH_ASSETS, "icon-macos-1024.png"));
  await writeMacIcns(sharp, mac, NodePath.join(WORKBENCH_ASSETS, "icon.icns"));
  const ios = iosSvg(option);
  NodeFS.writeFileSync(NodePath.join(WORKBENCH_ASSETS, "icon-ios.svg"), ios);
  // The App Store rejects an icon with an alpha channel.
  await sharp(Buffer.from(ios))
    .flatten({ background: option.backgroundEnd })
    .removeAlpha()
    .png()
    .toFile(NodePath.join(WORKBENCH_ASSETS, "icon-ios-1024.png"));
}

/** Every option at review sizes: 1024, Dock (128), menu-size (32), and the iOS square. */
export async function writeComparison(dir: string) {
  const sharp = loadSharp();
  NodeFS.mkdirSync(dir, { recursive: true });
  for (const [name, option] of Object.entries(ICON_OPTIONS)) {
    const mac = Buffer.from(macSvg(option));
    for (const size of [1024, 128, 32]) {
      await sharp(mac).resize(size, size).png().toFile(`${dir}/${name}-macos-${size}.png`);
    }
    await sharp(Buffer.from(iosSvg(option)))
      .resize(180, 180)
      .png()
      .toFile(`${dir}/${name}-ios-180.png`);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const optionIndex = args.indexOf("--option");
  const name = (optionIndex >= 0 ? args[optionIndex + 1] : DEFAULT_ICON) as IconOptionName;
  if (!(name in ICON_OPTIONS)) throw new Error(`unknown icon option ${name}`);
  await writeWorkbenchAssets(name);
  const compareIndex = args.indexOf("--compare");
  if (compareIndex >= 0) await writeComparison(NodePath.resolve(args[compareIndex + 1]!));
  console.log(`[workbench-icon] wrote ${WORKBENCH_ASSETS} (${name})`);
}
