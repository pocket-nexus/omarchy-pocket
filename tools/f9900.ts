#!/usr/bin/env bun
// Omarchy Pocket on the f9900 phone (Droidian, Phosh): the shell full screen
// in the phone's own desktop, its daemon beside it, both as units of the
// user's service manager.
//
//   bun tools/f9900.ts libs <ssh-host>      copy libEGL and libGLESv2 from the phone for the linker
//   bun tools/f9900.ts build [part...]      host, shell, daemon, themes, applets, phosh (all of them at once)
//   bun tools/f9900.ts bun <version>        the official Bun for the phone, checked against its release's sums
//   bun tools/f9900.ts install <ssh-host>   copy what changed and make it the default desktop
//                                           (--copy-only: only bring the files over; the next install is then quick)
//   bun tools/f9900.ts remove <ssh-host>    take it off again; the phone's own home screen is back
//
// Output goes to .cache/f9900. The cross build needs zig and cargo-zigbuild;
// themes come from tools/omarchy-assets.ts's packages. Everything on the phone
// sits under the user's home and no root access is used:
//
//   ~/.local/share/omarchy-pocket           programs, shell, commands (bin/), Omarchy's themes
//   ~/.config/systemd/user/omarchy-pocket*  the two units
//   ~/.config/systemd/user/mobi.phosh.Shell.service.d/50-omarchy.conf   Phosh with Omarchy in it (f9900/phosh)
//   ~/.local/share/applications/dev.omarchy.pocket.desktop and its icon
//   links that put Phone and Messages in the place of Calls and Chats (f9900/telephony;
//                                           omarchy-pocket-session sets and removes them)
//   ~/.local/share/fonts/omarchy            JetBrainsMono Nerd Font, for the lock screen
//   ~/.local/bin/omarchy-pocket-session     on, off, status (f9900/bin)
import { $ } from "bun";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { appletSources, compileApplets } from "./applets.ts";
import { putFonts } from "./fonts.ts";

const ROOT = resolve(import.meta.dir, "..");
const POCKET = join(ROOT, "vendor", "pocketjs", "tools", "pocket.ts");
const OUT = join(ROOT, ".cache", "f9900");
const GL = join(OUT, "gl");
const TARGET = "aarch64-unknown-linux-gnu";
const PROGRAM = join(OUT, "phone", TARGET, "release", "omarchy-pocket-host");
const DAEMON = join(OUT, "daemon");
const THEMES = join(OUT, "omarchy");
const BUN = join(OUT, "bun", "bun");
const HOME = ".local/share/omarchy-pocket";
/** The commands daemon/f9900-cli.ts answers to; f9900/bin/run is linked under each. */
const COMMANDS = [
  "omarchy-shell", "omarchy-theme-list", "omarchy-theme-current", "omarchy-theme-switcher", "omarchy-theme-set", "omarchy-theme-bg-set",
  "omarchy-theme-bg-next", "omarchy-theme-bg-switcher", "omarchy-bar", "omarchy-toggle-bar", "omarchy-toggle-screensaver",
  "omarchy-launch-screensaver", "omarchy-capture-screenshot", "omarchy-pocket-term", "omarchy-pocket-dress",
];

async function libs(host: string) {
  mkdirSync(GL, { recursive: true });
  for (const [name, link] of [["libEGL.so.1", "libEGL.so"], ["libGLESv2.so.2", "libGLESv2.so"]] as const) {
    await $`scp -q ${host}:/usr/lib/aarch64-linux-gnu/${name} ${join(GL, name)}`;
    rmSync(join(GL, link), { force: true });
    symlinkSync(name, join(GL, link));
  }
}

async function host() {
  if (!existsSync(join(GL, "libEGL.so"))) throw new Error("no graphics libraries; run: bun tools/f9900.ts libs <ssh-host>");
  const profile = join(OUT, "profile");
  await $`bun ${POCKET} host export --config f9900/pocket.host.config.ts --out ${profile}`.cwd(ROOT).quiet();
  await $`cargo zigbuild --release -p omarchy-pocket-host --bin omarchy-pocket-host --features mesa,wayland --target ${TARGET}.2.36 --target-dir ${join(OUT, "phone")}`
    .cwd(ROOT)
    .env({ ...process.env, POCKETJS_PROFILE_RS: join(profile, "pocket_profile.rs"), OMARCHY_POCKET_GL_LIBS: GL, POCKET_WORKER_CARGO_MANIFEST: join(ROOT, "Cargo.toml") });
  // the phone's GPU driver writes into the words before it (host/src/window.rs, Clear)
  if (tlsAlignment(PROGRAM) < 256) throw new Error(`${PROGRAM}: its thread-local block is aligned to ${tlsAlignment(PROGRAM)}, not 256: the GPU driver would write over it`);
}

/** The alignment of a 64-bit ELF program's thread-local block (PT_TLS). */
function tlsAlignment(path: string): number {
  const elf = readFileSync(path);
  const [at, size, count] = [Number(elf.readBigUInt64LE(32)), elf.readUInt16LE(54), elf.readUInt16LE(56)];
  for (let i = 0; i < count; i++) if (elf.readUInt32LE(at + i * size) === 7) return Number(elf.readBigUInt64LE(at + i * size + 48));
  return Infinity; // it has none
}

async function shell() {
  // the shell imports solid-js from the project root, where the compiler resolves it
  const solid = join(ROOT, "node_modules", "solid-js");
  if (!existsSync(join(ROOT, "vendor", "pocketjs", "node_modules", "solid-js"))) throw new Error("no solid-js in vendor/pocketjs; run bun install there");
  if (!existsSync(solid)) {
    mkdirSync(join(ROOT, "node_modules"), { recursive: true });
    symlinkSync(join("..", "vendor", "pocketjs", "node_modules", "solid-js"), solid);
  }
  await $`bun ${POCKET} compile --config pocket.host.config.ts --target f9900 --project-root . --plan-dir ${join(OUT, "shell-plan")} --output ${join(OUT, "omarchy-pocket.pkb")}`.cwd(ROOT);
  if (!existsSync(join(OUT, "shell.font"))) await putFonts(2, OUT);
}

async function daemon() {
  mkdirSync(DAEMON, { recursive: true });
  const built = await Bun.build({
    entrypoints: [join(ROOT, "daemon", "main.ts")],
    target: "bun",
    plugins: [{
      name: "f9900",
      setup(build) {
        // the services behind the store's applets are not in the public repositories
        build.onResolve({ filter: /^\.\/companion\.ts$/ }, () => ({ path: join(ROOT, "daemon", "companion-f9900.ts") }));
        // dbus-next does without these two. Left to be found on the phone, Bun
        // fetches them from npm as the daemon starts, and no call comes through meanwhile.
        build.onResolve({ filter: /^(usocket|x11)$/ }, ({ path }) => ({ path, namespace: "absent" }));
        build.onLoad({ filter: /.*/, namespace: "absent" }, ({ path }) => ({ contents: `throw new Error("no ${path} here");`, loader: "js" }));
      },
    }],
  });
  if (!built.success) throw new Error(built.logs.map(String).join("\n"));
  writeFileSync(join(DAEMON, "omarchy-pocketd.js"), await built.outputs[0]!.text());
  const cli = await Bun.build({ entrypoints: [join(ROOT, "daemon", "f9900-cli.ts")], target: "bun" });
  if (!cli.success) throw new Error(cli.logs.map(String).join("\n"));
  writeFileSync(join(DAEMON, "cli.js"), await cli.outputs[0]!.text());
  copyFileSync(join(ROOT, "daemon", "node_modules", "@wterm", "ghostty", "wasm", "ghostty-vt.wasm"), join(DAEMON, "ghostty-vt.wasm"));
}

/** Omarchy's themes as the phone needs them: every small file as it is, the
 *  backgrounds as JPEGs that still cover the 720 x 540 panel. */
async function themes() {
  const packages = join(ROOT, ".cache", "omarchy");
  const named = (name: RegExp) => readdirSync(packages).filter((d) => name.test(d)).map((d) => join(packages, d, "usr", "share", "omarchy"))[0];
  const [main, settings] = [named(/^omarchy-\d.*-aarch64$/), named(/^omarchy-settings-.*-aarch64$/)];
  if (!main || !settings) throw new Error("no Omarchy packages; run: bun tools/omarchy-assets.ts");
  rmSync(THEMES, { recursive: true, force: true });
  const jobs: (() => Promise<unknown>)[] = [];
  for (const name of readdirSync(join(main, "themes"))) {
    const from = join(main, "themes", name);
    const to = join(THEMES, "themes", name);
    mkdirSync(join(to, "backgrounds"), { recursive: true });
    for (const file of readdirSync(from)) {
      const path = join(from, file);
      if (statSync(path).isFile() && statSync(path).size < 100_000 && !/\.(png|webp|jpe?g)$/i.test(file)) copyFileSync(path, join(to, file));
    }
    const pictures = join(from, "backgrounds");
    if (!existsSync(pictures)) continue;
    for (const file of readdirSync(pictures)) {
      const out = join(to, "backgrounds", file.replace(/\.\w+$/, ".jpg"));
      jobs.push(() => $`magick ${`${join(pictures, file)}[0]`} -auto-orient -resize ${"1080x810^>"} -strip -quality 88 ${out}`.quiet());
    }
  }
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let job = jobs.pop(); job; job = jobs.pop()) await job();
  }));
  for (const file of ["logo.txt", "icon.txt"]) copyFileSync(join(settings, file), join(THEMES, file));
}

async function bun(version: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("bun <version>: like 1.4.5");
  const work = join(OUT, "bun");
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const at = `https://github.com/oven-sh/bun/releases/download/bun-v${version}`;
  const zip = join(work, "bun.zip");
  await $`curl -fsSL -o ${zip} ${at}/bun-linux-aarch64.zip`;
  const sums = await $`curl -fsSL ${at}/SHASUMS256.txt`.text();
  const want = /^([0-9a-f]{64})\s+bun-linux-aarch64\.zip$/m.exec(sums)?.[1];
  if (!want || new Bun.CryptoHasher("sha256").update(readFileSync(zip)).digest("hex") !== want) throw new Error("the download does not match its release's checksum");
  await $`unzip -q -j ${zip} bun-linux-aarch64/bun -d ${work}`;
  rmSync(zip);
}

/** The applets that need no service the phone lacks (daemon/companion-f9900.ts). */
const APPLETS = ["weather", "hn", "maps", "github"];
async function applets() {
  const contract = join(ROOT, "f9900", "pocket.host.json");
  await compileApplets({
    sources: await appletSources(join(OUT, "applets-src")),
    names: APPLETS,
    host: contract,
    stage: JSON.parse(readFileSync(contract, "utf8")).display.logicalViewports[0],
    work: join(OUT, "applets-work"),
    output: (name) => join(OUT, "applets", `${name}.pkb`),
  });
}

/** The library omarchy-phosh loads into Phosh. What it uses of GTK, GLib and libwayland is Phosh's, so those names stay open here. */
async function phosh() {
  mkdirSync(join(OUT, "phosh"), { recursive: true });
  await $`zig cc -target aarch64-linux-gnu.2.36 -std=gnu11 -O2 -Wall -Wextra -Wno-unused-parameter -Werror -shared -fPIC -fvisibility=hidden -Wl,-z,undefs -Wl,-soname,omarchy-phosh.so -s -o ${join(OUT, "phosh", "omarchy-phosh.so")} ${join(ROOT, "f9900", "phosh", "omarchy-phosh.c")}`;
}

const PARTS: Record<string, () => Promise<unknown>> = { host, shell, daemon, themes, applets, phosh };

/** Everything as it will lie under the phone's home. */
function stage(home: string): string {
  const dir = join(OUT, "stage");
  rmSync(dir, { recursive: true, force: true });
  const app = join(dir, HOME);
  const put = (from: string, to: string, mode = 0o644) => {
    if (!existsSync(from)) throw new Error(`no ${from}; run: bun tools/f9900.ts build (and bun <version>)`);
    mkdirSync(join(to, ".."), { recursive: true });
    copyFileSync(from, to);
    chmodSync(to, mode);
  };
  // f9900-: a memory watchdog on the phone this was made on spares programs by that name
  put(PROGRAM, join(app, "f9900-omarchy"), 0o755);
  put(BUN, join(app, "f9900-pocketd"), 0o755);
  for (const file of ["omarchy-pocket.pkb", "shell.font", "apps.font", "LICENSE-fonts.txt"]) put(join(OUT, file), join(app, file));
  for (const name of APPLETS) put(join(OUT, "applets", `${name}.pkb`), join(app, "applets", `${name}.pkb`));
  for (const file of ["omarchy-pocketd.js", "cli.js", "ghostty-vt.wasm"]) put(join(DAEMON, file), join(app, file));
  for (const file of readdirSync(join(ROOT, "f9900", "bin"))) put(join(ROOT, "f9900", "bin", file), join(app, "bin", file), 0o755);
  for (const name of COMMANDS) symlinkSync("run", join(app, "bin", name));
  put(join(OUT, "phosh", "omarchy-phosh.so"), join(app, "phosh", "omarchy-phosh.so"), 0o755);
  put(join(ROOT, "f9900", "phosh", "omarchy-phosh"), join(app, "phosh", "omarchy-phosh"), 0o755);
  for (const file of readdirSync(join(ROOT, "f9900", "telephony"))) put(join(ROOT, "f9900", "telephony", file), join(app, "telephony", file));
  for (const file of ["lockscreen.ui", "50-omarchy.conf"]) put(join(ROOT, "f9900", "phosh", file), join(app, "phosh", file));
  const packages = join(ROOT, ".cache", "omarchy");
  const nerd = readdirSync(packages).find((d) => /^ttf-jetbrains-mono-nerd-basic-.*-any$/.test(d));
  if (!nerd) throw new Error("no JetBrainsMono Nerd Font; run: bun tools/omarchy-assets.ts");
  for (const face of ["Regular", "Bold"]) put(join(packages, nerd, "usr/share/fonts/TTF", `JetBrainsMonoNerdFont-${face}.ttf`), join(dir, ".local/share/fonts/omarchy", `JetBrainsMonoNerdFont-${face}.ttf`));
  for (const file of readdirSync(join(ROOT, "f9900", "units"))) put(join(ROOT, "f9900", "units", file), join(dir, ".config/systemd/user", file));
  const desktop = join(dir, ".local/share/applications/dev.omarchy.pocket.desktop");
  put(join(ROOT, "f9900", "dev.omarchy.pocket.desktop"), desktop);
  writeFileSync(desktop, readFileSync(desktop, "utf8").replaceAll("@HOME@", home));
  put(join(ROOT, "site", "public", "favicon.svg"), join(dir, ".local/share/icons/hicolor/scalable/apps/dev.omarchy.pocket.svg"));
  mkdirSync(join(dir, ".local/bin"), { recursive: true });
  symlinkSync(`../share/omarchy-pocket/bin/omarchy-pocket-session`, join(dir, ".local/bin/omarchy-pocket-session"));
  return dir;
}

/** ssh that gives up on a connection that stands still, as the phone's Wi-Fi lets it when its screen is off. */
const SSH = ["ssh", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=3"];

/** Runs a command that may run twice, until it did well over one connection that lasted to its end. */
async function ask(ssh: string, command: string, input = ""): Promise<string> {
  for (let attempt = 0; attempt < 12; attempt++) {
    const out = await $`${SSH} ${ssh} ${`{ ${command}; } && echo && echo whole`} < ${new Response(input)}`.nothrow().text();
    if (out.trimEnd().endsWith("whole")) return out.trimEnd().slice(0, -"whole".length).trim();
  }
  throw new Error(`${ssh}: no connection that lasts, or this fails there: ${command}`);
}

async function install(ssh: string, enable: boolean, copyOnly = false) {
  const home = await ask(ssh, "pwd");
  const dir = stage(home);
  if (!existsSync(join(THEMES, "themes"))) throw new Error("no themes; run: bun tools/f9900.ts build themes");
  await $`cp -R ${THEMES} ${join(dir, HOME, "omarchy")}`;
  // only what differs from the phone's files crosses its slow link
  const files = (await $`find . \( -type f -o -type l \) -print`.cwd(dir).text()).trim().split("\n");
  const sums = (await $`find . -type f -print0 | xargs -0 shasum -a 256`.cwd(dir).text()).trim().split("\n");
  // compressed: a longer list is one more chance for the connection to break
  const list64 = Buffer.from(Bun.gzipSync(sums.join("\n") + "\n")).toString("base64");
  const there = new Set((await ask(ssh, `base64 -d | gzip -d > .cache/omarchy-pocket.sums && [ $(wc -l < .cache/omarchy-pocket.sums) = ${sums.length} ] && sha256sum --quiet -c .cache/omarchy-pocket.sums 2>/dev/null | sed -n 's/: FAILED.*//p'`, list64)).split("\n"));
  const real = new Set(sums.map((l) => l.slice(66)));
  const changed = files.filter((f) => !real.has(f) || there.has(f));
  const list = join(OUT, "changed.txt");
  writeFileSync(list, changed.join("\n") + "\n");
  console.log(`f9900: ${changed.filter((f) => real.has(f)).length} of ${real.size} files to copy`);
  const archive = join(OUT, "install.tar.xz");
  // the same files again: the same archive, for a copy that broke off to go on
  const made = join(OUT, "install.sums");
  const what = [...changed, ...sums.filter((l) => there.has(l.slice(66)))].join("\n");
  if (!existsSync(archive) || !existsSync(made) || readFileSync(made, "utf8") !== what) {
    await $`COPYFILE_DISABLE=1 tar --no-xattrs --uid 0 --gid 0 -cf - -T ${list} | xz -T0 -6 > ${archive}`.cwd(dir);
    writeFileSync(made, what);
  }
  const sum = new Bun.CryptoHasher("sha256").update(readFileSync(archive)).digest("hex");
  // resumes where a dropped connection left it
  const cache = `.cache/omarchy-pocket-install/${sum.slice(0, 16)}.tar.xz`;
  const size = statSync(archive).size;
  for (let attempt = 0; ; attempt++) {
    // what a broken connection still wrote may overlap: whole means the right sum too
    const state = await ask(ssh, `f=${cache}; n=$(stat -c %s $f 2>/dev/null || echo 0); if [ $n -ge ${size} ]; then echo '${sum}  '$f | sha256sum --status -c - && echo all || { rm $f; echo 0; }; else echo $n; fi`);
    if (state === "all") break;
    if (attempt === 12) throw new Error("the copy kept breaking off; run install again to go on");
    const have = Number(state);
    await $`tail -c +${have + 1} ${archive} | ${SSH} ${ssh} ${`mkdir -p .cache/omarchy-pocket-install && touch ${cache} && truncate -s ${have} ${cache} && cat >> ${cache}`}`.nothrow();
  }
  if (copyOnly) return;
  const session = `${HOME}/bin/omarchy-pocket-session`;
  // the running shell keeps its open files: new ones are written beside them and moved over
  const script = `set -e
echo '${sum}  ${cache}' | sha256sum --quiet -c -
new=.cache/omarchy-pocket-install/new
rm -rf $new && mkdir -p $new && tar --no-same-owner -xJf ${cache} -C $new
(cd $new && find . \\( -type f -o -type l \\) -print0) | while IFS= read -r -d '' f; do mkdir -p "$(dirname "$f")"; mv -fT "$new/$f" "$f"; done
rm -rf $new ${cache}
mkdir -p .config/omarchy # the daemon watches shell.json there
systemctl --user daemon-reload
fc-cache .local/share/fonts
[ -e .local/state/omarchy/current/theme.name ] || ${HOME}/bin/omarchy-theme-set tokyo-night
${enable ? `${session} on\n${session} renew` : ""}
`;
  // the phone does it by itself, so a connection that breaks does not leave it half done
  const job = `.cache/omarchy-pocket-install/${sum.slice(0, 16)}.sh`;
  await ask(ssh, `cat > ${job}.new && [ $(wc -c < ${job}.new) = ${Buffer.byteLength(script)} ] && mv ${job}.new ${job}`, script);
  const unit = `omarchy-pocket-install-${Date.now()}`;
  await ask(ssh, `systemctl --user is-active -q ${unit} || systemctl --user is-failed -q ${unit} || [ -e ${job}.done ] || systemd-run --user -q --unit=${unit} --working-directory=$HOME bash -c 'bash ${job} && touch ${job}.done'`);
  for (;;) {
    const state = await ask(ssh, `[ -e ${job}.done ] && { rm -f ${job} ${job}.done; echo done; } || { systemctl --user is-failed -q ${unit} && { echo failed; journalctl --user -u ${unit} -n 20 --no-pager -o cat; systemctl --user reset-failed ${unit}; } || echo running; }`);
    if (state === "done") break;
    if (state.startsWith("failed")) throw new Error(`the phone could not install it: ${state}`);
    await Bun.sleep(1500);
  }
  console.log("f9900: installed");
}

async function remove(ssh: string) {
  await $`ssh ${ssh} ${`${HOME}/bin/omarchy-pocket-session off; rm -rf ${HOME} .local/share/fonts/omarchy .cache/omarchy-pocket .cache/omarchy-pocket-install .config/systemd/user/omarchy-pocket.service .config/systemd/user/omarchy-pocketd.service .local/share/applications/dev.omarchy.pocket.desktop .local/share/icons/hicolor/scalable/apps/dev.omarchy.pocket.svg .local/bin/omarchy-pocket-session; systemctl --user daemon-reload; gsettings reset org.gnome.desktop.interface color-scheme`}`;
}

const [command, ...args] = process.argv.slice(2);
const need = () => args[0] ?? (console.error(`f9900.ts ${command}: which?`), process.exit(2));
if (command === "libs") await libs(need());
else if (command === "build") await Promise.all((args.length ? args : Object.keys(PARTS)).map((part) => (PARTS[part] ?? (() => Promise.reject(new Error(`no part ${part}; one of ${Object.keys(PARTS).join(", ")}`))))()));
else if (command === "bun") await bun(need());
else if (command === "install") await install(need(), !args.includes("--files-only"), args.includes("--copy-only"));
else if (command === "remove") await remove(need());
else {
  console.error(readFileSync(import.meta.path, "utf8").split("\n").slice(1, 24).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(2);
}
