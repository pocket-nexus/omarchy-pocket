#!/usr/bin/env bun
// Puts what tools/build.ts built, and device/rootfs/, on a running Omarchy
// Pocket over SSH, then restarts what changed:
//
//   bun tools/deploy.ts <ssh-host> [host] [shell] [daemon] [spotify] [applets] [files] [asr]
//
// With no parts named, all but asr go; asr (voice input's runtime and model,
// 120 MB) goes when named. `files` copies every file under
// device/rootfs/ (not directories) to the same path on the device, reloads
// systemd and enables omarchy-pocketd and omarchy-voice-key for every user.
// The device keeps its own copies of the stock firmware's modules and its
// NetworkManager profiles; this touches neither. SSH_OPTS adds options to ssh (e.g. -o HostKeyAlias=...).
import { $ } from "bun";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { OUTPUTS, SHIM_NAMES } from "./build.ts";
import { FONT_FILES } from "./fonts.ts";

const ROOT = resolve(import.meta.dir, "..");
const ROOTFS = join(ROOT, "device", "rootfs");
const PARTS = ["host", "shell", "daemon", "spotify", "applets", "sdk", "files", "asr"] as const;
type Part = (typeof PARTS)[number];

const [target, ...named] = process.argv.slice(2);
if (!target || named.some((p) => !PARTS.includes(p as Part))) {
  console.error(`usage: bun tools/deploy.ts <ssh-host> [${PARTS.join("] [")}]`);
  process.exit(2);
}
const parts = new Set<Part>(named.length ? (named as Part[]) : PARTS.filter((p) => p !== "asr"));
const user = process.env.OMARCHY_POCKET_USER ?? "omarchy";

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [relative(ROOTFS, path)];
  });
}

const uploads: [string, string, string][] = []; // local, remote, mode
if (parts.has("host")) uploads.push([OUTPUTS.host, "/usr/bin/omarchy-pocket-host", "755"]);
if (parts.has("shell")) {
  uploads.push([OUTPUTS.shell, "/usr/share/pocketjs/omarchy-pocket.pkb", "644"]);
  for (const name of FONT_FILES) uploads.push([join(OUTPUTS.shell, "..", name), `/usr/share/pocketjs/${name}`, "644"]);
}
if (parts.has("daemon")) {
  uploads.push([OUTPUTS.daemon, "/usr/lib/omarchy-pocket/omarchy-pocketd.js", "644"]);
  uploads.push([OUTPUTS.wasm, "/usr/lib/omarchy-pocket/ghostty-vt.wasm", "644"]);
  for (const name of SHIM_NAMES) uploads.push([OUTPUTS.shim, `/usr/local/bin/${name}`, "755"]);
}
if (parts.has("spotify")) uploads.push([OUTPUTS.spotify, "/usr/lib/omarchy-pocket/omarchy-pocket-spotify", "755"]);
if (parts.has("applets")) {
  const built = join(ROOT, ".cache", "applets");
  for (const file of existsSync(built) ? readdirSync(built).filter((f) => f.endsWith(".pkb")) : []) {
    uploads.push([join(built, file), `/usr/share/omarchy-pocket/applets/${file}`, "644"]);
  }
}
for (const [local] of uploads) if (!existsSync(local)) throw new Error(`${local} is missing; run: bun tools/build.ts`);

// one tar stream: each upload under its remote path, then device/rootfs/
const stage = join(ROOT, ".cache", "deploy");
await $`rm -rf ${stage} && mkdir -p ${stage}`;
for (const [local, remote, mode] of uploads) await $`mkdir -p ${join(stage, remote, "..")} && install -m ${mode} ${local} ${join(stage, remote)}`;
if (parts.has("files")) for (const file of files(ROOTFS)) await $`mkdir -p ${join(stage, file, "..")} && cp -p ${join(ROOTFS, file)} ${join(stage, file)}`;
const list = (await $`cd ${stage} && find . -type f`.text()).trim().split("\n").filter(Boolean);
console.log(list.map((f) => `  ${f.slice(1)}`).join("\n"));

const restart: string[] = [];
if (parts.has("files")) restart.push("systemctl daemon-reload", "systemctl --global enable omarchy-pocketd.service", "systemctl --global enable omarchy-voice-key.service", `loginctl enable-linger ${user}`);
if (parts.has("daemon") || parts.has("files")) restart.push(`systemctl --user -M ${user}@ daemon-reload`, `systemctl --user -M ${user}@ restart omarchy-pocketd.service`);
if (parts.has("files")) restart.push(`systemctl --user -M ${user}@ restart omarchy-voice-key.service`);
if (parts.has("host") || parts.has("shell") || parts.has("files")) restart.push("systemctl restart omarchy-pocket.service");
// omarchy-pocketd starts the new one; pidof by its path, since its name and the host's share 15 characters
if (parts.has("spotify") && !parts.has("daemon")) restart.push("{ kill $(pidof /usr/lib/omarchy-pocket/omarchy-pocket-spotify) 2>/dev/null || true; }");

const ssh = (process.env.SSH_OPTS ?? "").split(" ").filter(Boolean);
const remote = ["tar -C / -xpf -", ...restart].join(" && ");
if (list.length) await $`cd ${stage} && COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata --uid 0 --gid 0 -cf - ${list} | ssh ${ssh} ${target} ${remote}`;
// the SDK whole: it has symlinks, and what it no longer holds must go
if (parts.has("sdk")) {
  const sdk = join(ROOT, ".cache", "sdk");
  if (!existsSync(sdk)) throw new Error(`${sdk} is missing; run: bun tools/build.ts sdk`);
  const install = "rm -rf /usr/share/omarchy-pocket/sdk && mkdir -p /usr/share/omarchy-pocket/sdk && tar -C /usr/share/omarchy-pocket/sdk -xpf - && ln -sfn /usr/share/omarchy-pocket/sdk/sdk/pocket-applet.ts /usr/local/bin/pocket-applet";
  await $`COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata --uid 0 --gid 0 -cf - -C ${sdk} . | ssh ${ssh} ${target} ${install}`;
}
if (parts.has("asr")) {
  const asr = join(ROOT, ".cache", "asr", "out");
  if (!existsSync(asr)) throw new Error(`${asr} is missing; run: bun tools/build.ts asr`);
  await $`COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata --uid 0 --gid 0 -cf - -C ${asr} . | ssh ${ssh} ${target} ${"mkdir -p /usr/lib/omarchy-pocket/asr && tar -C /usr/lib/omarchy-pocket/asr -xpf -"}`;
}
console.log(`deployed ${[...parts].join(", ")} to ${target}`);
