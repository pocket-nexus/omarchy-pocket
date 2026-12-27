// Builds a pocket.host.config.ts for compiling a legacy pocket.app.json applet
// against a PocketJS host contract into a `.pkb` bundle.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { POCKET_CAPABILITIES } from "../vendor/pocketjs/contracts/spec/capabilities.ts";
import { APP_OUTPUT_PATTERN, type AppConfig } from "../vendor/pocketjs/contracts/spec/app-config.ts";
import type { PocketProfile } from "../vendor/pocketjs/framework/src/profile.ts";

const KNOWN_CAPABILITIES = new Set<string>(POCKET_CAPABILITIES);
const COMPANION_NAME = new RegExp(APP_OUTPUT_PATTERN);

interface LegacyAppManifest {
  id?: string;
  title?: string;
  version?: string;
  author?: string;
  icon?: string;
  applet?: {
    services?: string[];
    hosts?: string[];
    summary?: string;
  };
  engine?: {
    capabilities?: {
      requires?: string[];
      enhances?: string[];
    };
  };
  app: {
    entry: string;
    output?: string;
    framework: AppConfig["framework"];
    viewport: AppConfig["viewport"];
    surfaces?: AppConfig["surfaces"];
    theme?: AppConfig["theme"];
    fonts?: AppConfig["fonts"];
    alias?: AppConfig["alias"];
    aot?: boolean;
    model?: AppConfig["model"];
    recursionLimit?: number;
    tickHz?: number;
  };
  domains?: {
    worker?: AppConfig["worker"];
  };
}

export interface AppletConfigOptions {
  /** Path to the applet's pocket.app.json. */
  manifestPath: string;
  /** Project root the applet's entry and worker entry are relative to. */
  projectRoot: string;
  /** Path to the target host contract (pocket.host.json). */
  hostJsonPath: string;
  /** Path to the generated pocket.host.config.ts (must live at projectRoot). */
  configPath: string;
  /** The PocketJS the applet is compiled with. */
  frameworkRoot: string;
  /** Override fixed viewport logical size when targeting a different host display. */
  logicalViewport?: [number, number];
  /** System layers (@pocketjs/framework/system-layers) the bundle carries,
   *  relative to projectRoot: an entry written beside the config imports them
   *  ahead of the applet's own. */
  layers?: readonly string[];
}

export type AppletConfigResult =
  | { ok: true; configPath: string; app: AppConfig }
  | { ok: false; refused: string };

/** Translates a pocket.app.json manifest into a pocket.host.config.ts file for
 *  `pocket compile --config ... --output <name>.pkb`. */
export function writeAppletHostConfig(options: AppletConfigOptions): AppletConfigResult {
  const manifest = JSON.parse(readFileSync(options.manifestPath, "utf8")) as LegacyAppManifest;
  const host = JSON.parse(readFileSync(options.hostJsonPath, "utf8")) as PocketProfile;
  const provided = new Set<string>(host.capabilities);
  const requires = manifest.engine?.capabilities?.requires ?? [];
  const missing = requires.filter((cap) => !provided.has(cap));
  if (missing.length > 0) {
    return { ok: false, refused: `missing required capabilities: ${missing.join(", ")}` };
  }
  const declaredFeatures = [...new Set([...requires, ...(manifest.engine?.capabilities?.enhances ?? [])])]
    .filter((cap) => KNOWN_CAPABILITIES.has(cap) || provided.has(cap));

  const baseViewport = structuredClone(manifest.app.viewport);
  const viewport: AppConfig["viewport"] =
    options.logicalViewport && "fixed" in baseViewport && baseViewport.fixed
      ? { ...baseViewport, fixed: { ...baseViewport.fixed, logical: options.logicalViewport } }
      : baseViewport;

  let icon: string | undefined;
  if (manifest.icon) {
    const resolvedIcon = resolve(dirname(options.manifestPath), manifest.icon);
    const relIcon = relative(options.projectRoot, resolvedIcon).replaceAll("\\", "/");
    if (existsSync(resolvedIcon) && relIcon.endsWith(".png") && !relIcon.startsWith("..") && !relIcon.startsWith("/")) {
      icon = relIcon;
    }
  }

  const companions = [...new Set((manifest.applet?.services ?? []).filter((name) => COMPANION_NAME.test(name)))];
  let entry = manifest.app.entry;
  if (options.layers?.length) {
    entry = relative(options.projectRoot, options.configPath.replace(/\.host\.config\.ts$/, ".entry.ts")).replaceAll("\\", "/");
    writeFileSync(join(options.projectRoot, entry), [...options.layers, manifest.app.entry].map((file) => `import ${JSON.stringify(`./${relative(dirname(entry), file).replaceAll("\\", "/")}`)};\n`).join(""));
  }

  const app: AppConfig = {
    entry,
    framework: manifest.app.framework,
    viewport,
    ...(manifest.app.output ? { output: manifest.app.output } : {}),
    ...(manifest.id ? { id: manifest.id } : {}),
    ...(manifest.title ? { title: manifest.title } : {}),
    ...(manifest.version ? { version: manifest.version } : {}),
    ...(manifest.author ? { author: manifest.author } : {}),
    ...(icon ? { icon } : {}),
    ...(declaredFeatures.length ? { features: declaredFeatures } : {}),
    ...(manifest.app.surfaces ? { surfaces: manifest.app.surfaces } : {}),
    ...(manifest.app.theme ? { theme: manifest.app.theme } : {}),
    ...(manifest.app.fonts ? { fonts: manifest.app.fonts } : {}),
    ...(manifest.app.alias ? { alias: manifest.app.alias } : {}),
    ...(manifest.app.aot !== undefined ? { aot: manifest.app.aot } : {}),
    ...(manifest.app.model ? { model: manifest.app.model } : {}),
    ...(manifest.app.recursionLimit !== undefined ? { recursionLimit: manifest.app.recursionLimit } : {}),
    ...(manifest.app.tickHz !== undefined ? { tickHz: manifest.app.tickHz } : {}),
    ...(manifest.domains?.worker ? { worker: manifest.domains.worker } : {}),
    ...(companions.length ? { companions } : {}),
  };

  const configDir = dirname(options.configPath);
  const hostRel = relative(configDir, options.hostJsonPath).replaceAll("\\", "/");
  const modRel = relative(configDir, join(options.frameworkRoot, "framework", "src", "host-config.ts")).replaceAll("\\", "/");
  const importPath = modRel.startsWith(".") ? modRel : `./${modRel}`;
  const hostPath = hostRel.startsWith(".") ? hostRel : `./${hostRel}`;
  const source = [
    `import { defineHostConfig } from ${JSON.stringify(importPath)};`,
    `export default defineHostConfig(${JSON.stringify({ host: hostPath, app }, null, 2)});`,
    "",
  ].join("\n");
  writeFileSync(options.configPath, source);
  return { ok: true, configPath: options.configPath, app };
}

/** Compiles one legacy applet manifest into a `.pkb` bundle. */
export async function compileLegacyApplet(options: AppletConfigOptions & {
  outdir: string;
  planDir: string;
  output: string;
}): Promise<{ ok: true; path: string } | { ok: false; refused?: string; stderr: string }> {
  const generated = writeAppletHostConfig(options);
  if (!generated.ok) return { ok: false, refused: generated.refused, stderr: generated.refused };
  const child = Bun.spawn(
    [
      process.execPath,
      join(options.frameworkRoot, "tools", "pocket.ts"),
      "compile",
      "--config",
      generated.configPath,
      "--project-root",
      options.projectRoot,
      "--outdir",
      options.outdir,
      "--plan-dir",
      options.planDir,
      "--output",
      options.output,
    ],
    {
      cwd: options.projectRoot,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, POCKETJS_FRAMEWORK_ROOT: options.frameworkRoot },
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    const text = `${stdout}${stderr}`;
    const refusal = /(missing required capabilit[^\n]*|does not (?:provide|admit)[^\n]*|capabilit[^\n]*not (?:offered|available)[^\n]*|the pak is \d+ bytes; the budget is \d+)/i.exec(text);
    return { ok: false, refused: refusal?.[1], stderr: text };
  }
  return { ok: true, path: options.output };
}
