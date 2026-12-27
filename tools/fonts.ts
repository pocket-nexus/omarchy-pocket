#!/usr/bin/env bun
// The system font of each device (host/src/font.rs): two font packs that lie
// beside the shell's package and hold the glyphs of whole character sets.
//
//   bun tools/fonts.ts <density>    bakes both and prints where they are
//
// `shell.font` is the shell's: Latin, Greek, Cyrillic and the icons from
// JetBrainsMono Nerd Font, as the package's own text. `apps.font` is the
// applets': the same scripts from Inter. Ideographs, kana, hangul and emoji are
// Noto's in both. PocketJS fetches the fonts and keeps each pack in the user's
// cache (vendor/pocketjs/tools/system-font.ts).
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { systemFont, systemFontLicense } from "../vendor/pocketjs/tools/system-font.ts";

const SHELL_FONTS = resolve(import.meta.dir, "../shell/src/fonts.json");
/** Chinese in both scripts and Japanese; `all` adds hangul and the rare ones. */
const HAN = "latin,gb2312,big5,jis1";
/** Sizes in points. A text of another size is scaled from the nearest. */
const SHELL = [["12", "regular", "all,icons"], ["14", "regular", HAN]] as const;
const APPS = [
  ["12", "regular", "all"], ["12", "bold", HAN], ["14", "regular", HAN], ["14", "bold", HAN],
  ["16", "regular", "latin,gb2312-1"], ["16", "bold", "latin,gb2312-1"], ["20", "bold", "latin,gb2312-1"],
] as const;

/** The files that go beside the shell's package on a device of this density. */
export async function fonts(density: number): Promise<Record<"shell.font" | "apps.font", string>> {
  if (!existsSync(SHELL_FONTS)) throw new Error("no shell/src/fonts.json; run: bun tools/omarchy-assets.ts");
  // the faces the shell's package takes its icons from; Omarchy's own, which
  // that file names first, has a few letters of its wordmark, so it is last here
  const { fallback } = JSON.parse(readFileSync(SHELL_FONTS, "utf8")) as { fallback: string[] };
  const own = fallback.map((path) => resolve(dirname(SHELL_FONTS), path)).reverse();
  const strikes = (list: typeof SHELL | typeof APPS) => list.map(([px, weight, sets]) => `${Number(px) * density}:${weight}:${sets}`);
  return { "shell.font": await systemFont(strikes(SHELL), { regular: own }), "apps.font": await systemFont(strikes(APPS)) };
}

/** What `putFonts` writes, and a device keeps beside the shell's package. */
export const FONT_FILES = ["shell.font", "apps.font", "LICENSE-fonts.txt"] as const;

/** Puts both packs and their licence beside the shell's package in `dir`. */
export async function putFonts(density: number, dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  for (const [name, pack] of Object.entries(await fonts(density))) copyFileSync(pack, join(dir, name));
  writeFileSync(join(dir, "LICENSE-fonts.txt"), systemFontLicense("program", [
    "JetBrains Mono: Copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono)",
    "Nerd Fonts: Copyright 2014 Ryan L McIntyre; its icon sets' licences are at https://github.com/ryanoasis/nerd-fonts",
  ]));
}

if (import.meta.main) {
  const density = Number(process.argv[2]);
  if (density !== 2 && density !== 3) throw new Error("usage: bun tools/fonts.ts 2|3");
  for (const [name, pack] of Object.entries(await fonts(density))) console.log(`${name}: ${pack} (${(Bun.file(pack).size / 1e6).toFixed(1)} MB)`);
}
