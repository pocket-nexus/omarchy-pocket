// The applets as this repository compiles them: a copy of an applet's source
// tree with its imports pointed at this repository's one PocketJS
// (vendor/pocketjs), and the compile of a list of applets for one host
// contract. tools/build.ts, tools/android.ts and tools/uconsole.ts share it.
//
// The applets import `@pocketjs/framework`, `solid-js` and
// `@pocket-shell/runtime` from node_modules, and the kit as `../ui`, a link
// into vendor/pocket-shell. pocket-nexus/applets sets those up against the
// Pocket Shell and PocketJS it vendors. Here they are compiled with the
// PocketJS the host program is built from, so a copy is laid out instead:
// Pocket Shell's kit and runtime modules, which vendor/applets pins, and links
// to vendor/pocketjs and the packages it installed.
import { $ } from "bun";
import { cpSync, existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { compileLegacyApplet } from "./applet-config.ts";

const ROOT = resolve(import.meta.dir, "..");
const POCKETJS = join(ROOT, "vendor", "pocketjs");
const APPLETS = join(ROOT, "vendor", "applets");
const POCKET_SHELL = join(APPLETS, "vendor", "pocket-shell");
const LODY = join(ROOT, "vendor", "pocket-lody");

const link = (target: string, path: string) => {
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { recursive: true, force: true });
  symlinkSync(target, path);
};

/** node_modules and vendor/pocket-shell of a source tree at `dir`. */
function wire(dir: string) {
  if (!existsSync(join(POCKET_SHELL, "ui"))) throw new Error("no kit: git submodule update --init vendor/applets && git -C vendor/applets submodule update --init vendor/pocket-shell");
  if (!existsSync(join(POCKETJS, "node_modules", "solid-js"))) throw new Error("vendor/pocketjs has no packages: bun install --cwd vendor/pocketjs --frozen-lockfile");
  rmSync(join(dir, "node_modules"), { recursive: true, force: true });
  link(POCKETJS, join(dir, "node_modules", "@pocketjs", "framework"));
  for (const name of ["solid-js", "bun-types", "typescript", "opentype.js", "@napi-rs/canvas", "@types/bun"]) link(join(POCKETJS, "node_modules", name), join(dir, "node_modules", name));
  const shell = join(dir, "vendor", "pocket-shell");
  rmSync(shell, { recursive: true, force: true });
  for (const part of ["ui", "runtime"]) cpSync(join(POCKET_SHELL, part), join(shell, part), { recursive: true });
  link(POCKETJS, join(shell, "vendor", "pocketjs"));
  link(join(shell, "runtime"), join(dir, "node_modules", "@pocket-shell", "runtime"));
}

/** pocket-nexus/applets (vendor/applets) laid out at `dir`. */
export async function appletSources(dir: string): Promise<string> {
  mkdirSync(dir, { recursive: true });
  await $`rsync -a --delete --exclude /vendor --exclude /node_modules --exclude /store/site --exclude dist --exclude .pocket --exclude .git ${APPLETS}/ ${dir}/`;
  wire(dir);
  return dir;
}

/** Pocket Lody (vendor/pocket-lody) laid out at `dir`, with the network layer
 *  of vendor/applets and `layers`, the system layers its bundle carries. */
export function lodySources(dir: string, layers: readonly string[]): { dir: string; layers: string[] } {
  if (!existsSync(join(LODY, "pocket.app.json"))) throw new Error("no vendor/pocket-lody: git submodule update --init vendor/pocket-lody");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const part of ["app", "pocket.app.json", "icon.png", "service/protocol.ts"]) cpSync(join(LODY, part), join(dir, part), { recursive: true });
  cpSync(join(APPLETS, "lib"), join(dir, "vendor", "applets", "lib"), { recursive: true });
  const inside = layers.map((layer) => {
    const path = join("layers", layer.slice(layer.lastIndexOf("/") + 1));
    cpSync(layer, join(dir, path), { recursive: true });
    return path;
  });
  wire(dir);
  return { dir, layers: inside };
}

export interface CompileApplets {
  /** the laid-out tree (appletSources) */
  sources: string;
  /** the applets, by directory name */
  names: readonly string[];
  /** the host contract, pocket.host.json */
  host: string;
  /** the primary viewport to compile for, where the contracts' own do not name the host's */
  stage?: [number, number];
  /** intermediate files */
  work: string;
  /** the bundle an applet becomes */
  output: (name: string) => string;
  /** put before each line printed */
  label?: string;
}

/** Compiles the applets into `.pkb` bundles. An applet the host contract does
 *  not admit is left out and named; one that fails is reported and the rest
 *  are compiled, then it throws. */
export async function compileApplets(options: CompileApplets): Promise<void> {
  const label = options.label ? `${options.label}: ` : "";
  const failed: string[] = [];
  for (const name of options.names) {
    const output = options.output(name);
    mkdirSync(dirname(output), { recursive: true });
    const result = await compileLegacyApplet({
      manifestPath: join(options.sources, name, "pocket.app.json"),
      projectRoot: options.sources,
      hostJsonPath: options.host,
      configPath: join(options.sources, `.pocket.${name}.host.config.ts`),
      frameworkRoot: POCKETJS,
      ...(options.stage ? { logicalViewport: options.stage } : {}),
      outdir: join(options.work, "build", name),
      planDir: join(options.work, "plans", name),
      output,
    });
    if (result.ok) console.log(`applet: ${label}${name}: ${output}`);
    else if (result.refused) console.log(`applet: ${label}${name} left out: ${result.refused}`);
    else {
      failed.push(name);
      console.error(`${label}${name}: ${result.stderr.split("\n").filter((line) => /error|Error/.test(line)).slice(0, 6).join("\n") || result.stderr.slice(-800)}`);
    }
  }
  if (failed.length) throw new Error(`${label}applets that did not compile: ${failed.join(" ")}`);
}

/** Pocket Lody compiled for one host contract. */
export async function compileLody(options: { sources: string; layers: readonly string[]; host: string; stage?: [number, number]; work: string; output: string }): Promise<string> {
  mkdirSync(dirname(options.output), { recursive: true });
  const result = await compileLegacyApplet({
    manifestPath: join(options.sources, "pocket.app.json"),
    projectRoot: options.sources,
    hostJsonPath: options.host,
    configPath: join(options.sources, ".pocket.lody.host.config.ts"),
    frameworkRoot: POCKETJS,
    layers: options.layers,
    ...(options.stage ? { logicalViewport: options.stage } : {}),
    outdir: join(options.work, "build"),
    planDir: join(options.work, "plan"),
    output: options.output,
  });
  if (!result.ok) throw new Error(`lody: ${result.refused ?? result.stderr}`);
  return result.path;
}
