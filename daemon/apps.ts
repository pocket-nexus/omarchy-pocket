// The Apps menu's rows: PocketJS bundles (.pkb) built for this device's profile
// (in /usr/share/omarchy-pocket/applets or ~/.local/share/omarchy-pocket/
// applets), which open in a window of the shell, and desktop entries that run in a terminal (Terminal=true, or an
// Exec through xdg-terminal-exec), which xdg-terminal-exec opens in Pocket Term.
import { closeSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import {
  BUNDLE_EXTENSION,
  BUNDLE_HEADER_SIZE,
  BUNDLE_LAYOUT,
  BUNDLE_MAGIC,
  BUNDLE_SECTION,
  BUNDLE_SECTION_SIZE,
  BUNDLE_VERSION,
} from "../vendor/pocketjs/contracts/spec/bundle.ts";
import type { ResolvedBuildPlan } from "../vendor/pocketjs/framework/compiler/plan.ts";
import type { App } from "./protocol.ts";
import { F9900, phoneApps } from "./f9900.ts";

/** Desktop entry field codes (%f %U %i ...) carry nothing for a terminal launch. */
const stripCodes = (exec: string) => exec.replace(/\s+%[a-zA-Z]/g, "").trim();

/** "pocket-motions.pkb" -> "Pocket Motions" */
const fileTitle = (file: string) =>
  file
    .replace(/\.pkb$/, "")
    .split(/[-_]/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");

export interface AppletMetadata {
  services?: string[];
  hosts?: string[];
  summary?: string;
}

export interface BundlePlan extends Partial<ResolvedBuildPlan> {
  applet?: AppletMetadata;
}

export interface BundleHeaderInfo {
  profile: string;
  plan: BundlePlan;
}

export interface AppManifest {
  id?: string;
  title?: string;
  version?: string;
  companions?: readonly string[];
  applet?: AppletMetadata;
  features?: Readonly<Record<string, boolean>>;
  surfaces?: { auxiliary?: unknown };
  modality?: { buttons?: boolean };
  hasWorker?: boolean;
  target?: string;
  profile?: string;
}

export interface BundleFacts {
  id: string;
  title: string;
  version: string;
  services: string[];
  hosts: string[];
  target: string;
  profile: string;
  variants: { target: string; profile: string }[];
  applet: boolean;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

const hexOf = (bytes: Uint8Array): string =>
  [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Reads the profile hash and plan section (section kind 2) from an open `.pkb`
 *  bundle without loading the entire file into memory. */
export function readBundlePlan(path: string): BundleHeaderInfo | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const head = Buffer.alloc(BUNDLE_HEADER_SIZE);
    if (readSync(fd, head, 0, BUNDLE_HEADER_SIZE, 0) < BUNDLE_HEADER_SIZE) return null;
    if (head.readUInt32LE(BUNDLE_LAYOUT.header.magic) !== BUNDLE_MAGIC) return null;
    if (head.readUInt32LE(BUNDLE_LAYOUT.header.version) !== BUNDLE_VERSION) return null;
    const sectionCount = head.readUInt32LE(BUNDLE_LAYOUT.header.sectionCount);
    if (sectionCount < 1 || sectionCount > 64) return null;
    const profile = hexOf(head.subarray(BUNDLE_LAYOUT.header.profileHash, BUNDLE_LAYOUT.header.profileHash + 32));
    const tableBytes = sectionCount * BUNDLE_SECTION_SIZE;
    const table = Buffer.alloc(tableBytes);
    if (readSync(fd, table, 0, tableBytes, BUNDLE_HEADER_SIZE) < tableBytes) return null;
    for (let i = 0; i < sectionCount; i++) {
      const entry = i * BUNDLE_SECTION_SIZE;
      const kind = table.readUInt32LE(entry + BUNDLE_LAYOUT.section.kind);
      if (kind !== BUNDLE_SECTION.plan) continue;
      const offset = table.readUInt32LE(entry + BUNDLE_LAYOUT.section.offset);
      const size = table.readUInt32LE(entry + BUNDLE_LAYOUT.section.size);
      if (size === 0 || size > 1 << 20) return null;
      const payload = Buffer.alloc(size);
      if (readSync(fd, payload, 0, size, offset) < size) return null;
      const plan = JSON.parse(payload.toString("utf8")) as BundlePlan;
      return { profile, plan };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

/** Reads the profile hash and plan section from an in-memory `.pkb` bundle. */
export function parseBundlePlan(bytes: Uint8Array): BundleHeaderInfo | string {
  if (bytes.length < BUNDLE_HEADER_SIZE) return "the bundle is too short";
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(BUNDLE_LAYOUT.header.magic, true) !== BUNDLE_MAGIC) return "not a .pkb bundle";
  if (view.getUint32(BUNDLE_LAYOUT.header.version, true) !== BUNDLE_VERSION) return "the bundle is not format version 1";
  const sectionCount = view.getUint32(BUNDLE_LAYOUT.header.sectionCount, true);
  if (sectionCount < 1 || sectionCount > 64) return "the bundle's section count is out of range";
  const tableEnd = BUNDLE_HEADER_SIZE + sectionCount * BUNDLE_SECTION_SIZE;
  if (tableEnd > bytes.length) return "the bundle's section table is truncated";
  const profile = hexOf(bytes.subarray(BUNDLE_LAYOUT.header.profileHash, BUNDLE_LAYOUT.header.profileHash + 32));
  for (let i = 0; i < sectionCount; i++) {
    const entry = BUNDLE_HEADER_SIZE + i * BUNDLE_SECTION_SIZE;
    if (view.getUint32(entry + BUNDLE_LAYOUT.section.kind, true) !== BUNDLE_SECTION.plan) continue;
    const offset = view.getUint32(entry + BUNDLE_LAYOUT.section.offset, true);
    const size = view.getUint32(entry + BUNDLE_LAYOUT.section.size, true);
    if (size === 0 || size > 1 << 20 || offset + size > bytes.length) return "the bundle's plan section is out of range";
    try {
      const plan = JSON.parse(new TextDecoder().decode(bytes.subarray(offset, offset + size))) as BundlePlan;
      return { profile, plan };
    } catch {
      return "the bundle's plan section is not JSON";
    }
  }
  return "the bundle has no plan section";
}

function appletMetaOf(plan: BundlePlan): AppletMetadata | undefined {
  if (plan.applet && typeof plan.applet === "object") return plan.applet;
  const ext = plan.hostExtension as { payload?: { applet?: AppletMetadata; services?: string[]; hosts?: string[] } } | undefined;
  if (ext?.payload?.applet && typeof ext.payload.applet === "object") return ext.payload.applet;
  if (ext?.payload && (Array.isArray(ext.payload.services) || Array.isArray(ext.payload.hosts))) {
    return { services: strings(ext.payload.services), hosts: strings(ext.payload.hosts) };
  }
  return undefined;
}

function factsFromHeader(info: BundleHeaderInfo): BundleFacts | string {
  const { plan, profile } = info;
  const id = plan.app?.id;
  const title = plan.app?.title;
  const version = plan.app?.version;
  const target = plan.target?.id;
  if (!id || !title || !version || !target) return "the bundle's plan is missing identity or target";
  const applet = appletMetaOf(plan);
  const services = [...new Set([...strings(plan.companions), ...strings(applet?.services)])];
  const hosts = strings(applet?.hosts);
  const profileHex = plan.profileHash?.replace(/^sha256:/, "") || profile;
  return {
    id,
    title,
    version,
    services,
    hosts,
    target,
    profile: profileHex,
    variants: [{ target, profile: profileHex }],
    applet: applet !== undefined || services.length > 0 || plan.domains?.worker !== undefined,
  };
}

/** Extracts store-relevant facts from an in-memory `.pkb` bundle. */
export function bundleFacts(bytes: Uint8Array): BundleFacts | string {
  const parsed = parseBundlePlan(bytes);
  return typeof parsed === "string" ? parsed : factsFromHeader(parsed);
}

/** Extracts store-relevant facts from a `.pkb` bundle on disk. */
export function bundleFactsFromFile(path: string): BundleFacts | string {
  const parsed = readBundlePlan(path);
  return parsed ? factsFromHeader(parsed) : "not a readable .pkb bundle";
}

/** Whether an applet asks to be told where the pointer rests over its
 *  window: `input.pointer` among its enabled features, or `pointer` among its
 *  declared companion services. */
function readsPointer(m: AppManifest): boolean {
  if (m.features?.["input.pointer"] === true) return true;
  if (m.companions?.includes("pointer")) return true;
  return m.applet?.services?.includes("pointer") === true;
}

/** Reads an application's plan metadata from its `.pkb` bundle. */
export function manifest(path: string): AppManifest {
  const info = readBundlePlan(path);
  if (!info) return {};
  const { plan, profile } = info;
  const applet = appletMetaOf(plan);
  return {
    id: plan.app?.id,
    title: plan.app?.title,
    version: plan.app?.version,
    companions: plan.companions,
    applet,
    features: plan.features,
    surfaces: plan.surfaces,
    modality: plan.modality,
    hasWorker: plan.domains?.worker !== undefined,
    target: plan.target?.id,
    profile: plan.profileHash?.replace(/^sha256:/, "") || profile,
  };
}

function applets(home: string): App[] {
  const out: App[] = [];
  for (const dir of [join(home, ".local", "share", "omarchy-pocket", "applets"), "/usr/share/omarchy-pocket/applets"]) {
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(BUNDLE_EXTENSION));
    } catch {
      continue;
    }
    for (const file of files) {
      if (out.some((a) => a.id === file)) continue;
      const m = manifest(join(dir, file));
      // "PocketJS: " prefixes the pocketjs apps' titles and says nothing in this list
      const name = m.title?.replace(/^PocketJS:\s*/, "") || fileTitle(file);
      const appletSurface = m.applet !== undefined || (m.companions?.length ?? 0) > 0 || m.hasWorker === true;
      out.push({
        id: file,
        name,
        command: "",
        applet: join(dir, file),
        aux: m.surfaces?.auxiliary !== undefined,
        appletSurface,
        pad: m.features?.["input.buttons"] === true,
        hover: readsPointer(m),
      });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function apps(home: string): App[] {
  // the f9900 opens its own desktop's apps too, over the shell
  if (F9900) {
    const own = applets(home);
    const taken = new Set(own.map((a) => a.name));
    return [...phoneApps(home).map((a) => (taken.has(a.name) ? { ...a, name: `${a.name} (phone)` } : a)), ...own];
  }
  return [...applets(home), ...terminalApps(home)];
}

function terminalApps(home: string): App[] {
  const dirs = [join(home, ".local", "share", "applications"), "/usr/share/applications"];
  const seen = new Map<string, App>();
  for (const dir of dirs) {
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".desktop"));
    } catch {
      continue;
    }
    for (const file of files) {
      if (seen.has(file)) continue; // the user's entry overrides the system's
      const fields = new Map<string, string>();
      let inEntry = false;
      for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
        if (line.startsWith("[")) inEntry = line.trim() === "[Desktop Entry]";
        else if (inEntry) {
          const at = line.indexOf("=");
          if (at > 0 && !fields.has(line.slice(0, at))) fields.set(line.slice(0, at), line.slice(at + 1).trim());
        }
      }
      if (fields.get("Type") !== "Application" || fields.get("NoDisplay") === "true" || fields.get("Hidden") === "true") continue;
      const exec = stripCodes(fields.get("Exec") ?? "");
      const terminal = fields.get("Terminal") === "true";
      if (!exec || (!terminal && !/\bxdg-terminal-exec\b/.test(exec))) continue;
      const id = file.slice(0, -".desktop".length);
      seen.set(file, { id, name: fields.get("Name") ?? id, command: terminal ? `xdg-terminal-exec ${exec}` : exec });
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}
