# Omarchy Pocket on the RG DS Plus

Omarchy Pocket runs Omarchy's CLI, themes, config and Linux services on Arch Linux ARM, and draws its whole UI with one PocketJS program on the Mali-G52. There is no Hyprland, Quickshell, SDDM or uwsm on the device. Lines marked **verified** were checked on the device on 2026-10-29.

## Layers

| Layer | Where | What |
|---|---|---|
| Boot chain | `device/stock/rgds-init` on the stock rootfs (p6) | busybox PID 1: mounts p7 `omarchy`, pivots the stock root to `/mnt/stock`, execs systemd |
| System | `image/build-root.ts`, `device/rootfs/` | Arch Linux ARM + Omarchy rc packages (CLI, themes, config, services), libmali, the USB link, power and lid handling |
| Device program | `host/` (omarchy-pocket-host) | GBM/EGL/GLES on both DSI panels through libmali, evdev input, one QuickJS realm, the bridge client |
| Daemon | `daemon/` (omarchy-pocketd) | Bun, in the Omarchy user's systemd manager: runs Omarchy's CLI for the shell, serves Omarchy's `omarchy-shell` socket, reports system state |
| Shell | `shell/` | Solid app: stage on the top panel, deck on the bottom panel |

## Boot chain

```
U-Boot (p1) ─▶ kernel in boot (p3), root=PARTUUID=614e0000-0000 ─▶ stock rootfs (p6)
           ─▶ /sbin/init = rgds-init ─▶ mount p7 "omarchy", move /dev, pivot_root, exec systemd
                                     └▶ stock busybox init (rescue: sshd, Wi-Fi, USB link)
```

- The kernel, its command line and the boot partition are the stock ones. Only p6's `/sbin/init` changed; the original stays as `/sbin/init.stock`.
- The kernel matches `root=PARTUUID=614e0000-0000` as a prefix of p6's UUID, so no other partition may carry that prefix (p7 is `ac2ea4f7-…`).
- `rgds-init` boots the stock firmware once when p6 holds `/boot-stock-once` (from Omarchy: `touch /mnt/stock/boot-stock-once`), and after two Omarchy boots in a row that never reached `rgds-boot-ok.service`, which deletes `/mnt/stock/.rgds-boot-tries`. Two power cycles during a hung boot return to the stock firmware.
- Every check (partition present, mountable, systemd executable, `/mnt/stock` present) runs before `pivot_root`; each failure execs the stock init, because PID 1 must not exit and a failed `exec` ends a busybox shell.
- `partx` adds a partition to the running kernel without its GPT name; `PARTNAME=omarchy` appears in `/sys/class/block/*/uevent` from the next boot, which is when `rgds-init` reads it.

**Verified:** `rgds-init: Omarchy from /dev/mmcblk1p7, attempt 1`; systemd reaches `multi-user.target` 11.4 s into userspace; `systemctl is-system-running` = `running` with no failed units.

## Card layout

| # | Name | Content |
|---|---|---|
| p1–p5 | uboot, misc, boot, recovery, backup | stock |
| p6 | rootfs | stock Buildroot root (5 GiB): boot chooser and rescue system |
| p7 | omarchy | ext4, sector 10977280 to the end of the card (9.3 GiB, 2.5 GiB used) |

The stock p7–p11 (ports, vendor, oem, userdata, ROMS) are gone; the rescue boot has no launcher UI. The full stock card is `~/Backups/rg-ds-plus/2026-10-29-stock-sd.img.zst`: a raw `dd` of `/dev/mmcblk1` taken with p7–p11 unmounted, 15 634 268 160 bytes, sha256 `160a0ab9b336e5086bdb7f86b872f700de48ac520a907c5e6f7749ffb04bc852`, checked by decompressing it once. The stock GPT is beside it (`sgdisk --backup` and `sfdisk -d`).

## System image (`image/build-root.ts`)

Built in an arm64 OrbStack container from `ArchLinuxARM-aarch64-latest.tar.gz`, exported as an 897 MiB `tar.zst` (2026-10-29, with the daemon, Pocket Term, Rime, libvips and the applets):

1. `pacman`: Omarchy's aarch64 template for the **rc** channel. rc carries omarchy 4.5.0rc2, the first release with the aarch64 platform tooling; stable carries 4.0.6. ALARM's kernel and `linux-firmware*` are removed.
2. `headless`: builds `pkg/omarchy-pocket-headless`, which provides `hyprland`, `quickshell`, `uwsm`, `sddm` and `xdg-desktop-portal-hyprland`. `omarchy` depends on all five.
3. `packages`: `omarchy`, `omarchy-settings` and the CLI tools and services Omarchy's install enables, without printing, Docker or the display manager. 390 packages, 2.4 GB.
4. `user`: `omarchy` / `omarchy` (wheel, video, input, audio), root / `root`.
5. `device`: `device/rootfs/`, libmali in `/usr/lib/mali`, `omarchy-pocket-host`, the shell package, omarchy-pocketd and its shims, timezone Asia/Shanghai, enabled units, lingering for the Omarchy user.

`image/install.ts` drives the stock firmware over SSH: `check`, `partition` (refuses without the backup), `extract` (bsdtar from the ALARM chroot with `--xattrs --acls --no-fflags`), `configure` (hostname, empty machine-id, the stock SSH host keys, NetworkManager profiles, firmware, the stock kernel's Wi-Fi and Bluetooth modules), `chooser`, `reboot`.

## Device program (`host/`)

- **GPU only.** libmali's GBM device on `/dev/dri/card0`, one EGL context, one GBM surface and EGL window surface per panel, `pocket-gles2` rendering. A flush makes the panel's surface current (presentation renders every panel before flushing any), swaps, adds the GBM front buffer to KMS once and page-flips; a wait takes the flip event for that CRTC and returns the previous buffer to GBM.
- The program links `libmali.so.1` directly: libmali's `libEGL`/`libGLESv2`/`libgbm` are 5.7 KB wrappers that export none of those symbols.
- `--shot DIR --script …` runs the package on a Mac with the CPU raster renderer, for layout work only.
- `touch /tmp/pocket-shot` on the device reads both panels back with `glReadPixels` into `/tmp/pocket-shot-<panel>.rgba`.

**Demand presentation.** The GBM displays report no buffer identity, so PocketJS's presenter cannot keep damage history for them and redraws both panels on every present. The host draws both lists after each guest turn and presents only when either differs from the last presented frame; otherwise it skips rendering and the page flip. A present that changes one panel's list swaps and flips that panel alone (`gpu::hold`): the other is rendered but keeps the frame it shows. **The panels show the buffer of the flip before the last**: a flip puts the previous frame on the panel, and the frame it carries appears at the next flip (seen with a typed key: its echo and the key's release showed when the next key was pressed, and a flip of unchanged content made both panels catch up; the VOP's active window address and the buffer's content were those of the last flip throughout). A panel that flipped is flipped once more the next tick with the same list, so a burst's last frame shows one tick late instead of at the next change. A panel's page flip completes at its next acquire, not inside the present that queued it, so a present costs its rendering and the flip lands while the next tick runs; before this, each present also waited out both panels' flips (7–18 ms each). `/tmp/pocket-shot` forces a present (checked twice a second). `OMARCHY_POCKET_TIMING=1` logs mean tick costs every 300 ticks; `=frames` (or `frames=<ms>`) also logs every tick over 20 ms (or `<ms>`) and each panel's swap and flip wait over 4 ms; `=presents` logs each present with the panels it changes; `=content` also logs a hash of every fourth row of each flipped frame before its swap and again from its buffer once shown, so a buffer that differs from what the renderer drew is reported.

**The GPU's floor.** The Mali-G52's devfreq governor (`simple_ondemand`) samples load every 50 ms and leaves the GPU at 200 MHz through a 200 ms window animation, where a panel takes about 15 ms to render; at 800 MHz it takes about 4. While frames are presented the host raises `min_freq` to the highest frequency, and two seconds without a present lower it again (`gpu::GpuFloor`). `/etc/tmpfiles.d/omarchy-pocket-gpu.conf` gives the video group write access to `min_freq`.

**Verified** (2026-10-29, three windows, a split toggled): the transition presents 14–15 frames at 16–17 ms each, about 1 ms of guest and core work per frame; the first frame of a change costs 10–25 ms of guest work. Each Date getter (`getHours`, `getMinutes`, …) converts the time zone and costs about 0.3 ms in the guest, so the shell reads the civil time once per tick.

**Verified** (idle menu, 2026-10-29): 25 % of a core with a present every tick, 7.2 % with demand presentation and Mali's threads idle. Per tick: guest turn and core tick about 650 µs, draw and compare about 480 µs.

**Verified:** `display: GBM/EGL 1.5, GLES 2 renderer on 2 panels`. With the shell running: process RSS 73 MB (anon 30 MB), the Mali driver's context for the process 2326 pages (9 MB), system `MemAvailable` 759 MB of 953 MB. For comparison, Hyprland 0.56 alone held 305 MB of GPU memory on the same device ([hyprland-on-libmali.md](hyprland-on-libmali.md)).

**System capabilities.** What the shell reads of the device's own system goes through capability modules, which each device program answers for its operating system, so the shell's code is the same on every device. `host/src/system.rs` holds the provider traits and installs them in the shell's realm; `pocket.host.config.ts` declares them in `app.features` and the host profiles (`host/pocket.host.json`, `android/handhelds/<id>/pocket.host.json`, `uconsole/pocket.host.json`, `f9900/pocket.host.json`) grant them. **`system.wifi`** (`globalThis.wifi`, contract `shell/src/wifi.ts`) is the Network panel: status, the radio, scan, join, the saved networks by slot (connect and forget), disconnect, and the system's own Wi-Fi settings where the system has them. Every op returns at once; its outcome shows in later statuses, and a refusal's reason in `WifiStatus.error`. Providers:

| Device | Provider | How |
|---|---|---|
| RG DS Plus (Linux) | `DaemonWifi` (`system.rs`) | requests on the Omarchy bridge with string ids `system:<n>`, which the shell's bridge client leaves alone: `wifiStatus` (asked again at most every 2 s while the panel reads it), `wifiScan`, `wifiPower`, `wifiJoin`, `wifiConnect`, `wifiForget`, `wifiDisconnect`; omarchy-pocketd answers them with nmcli (`daemon/panels.ts` `wifiStatus`, saved connections newest first) |
| AYN Thor (Android) | `AndroidWifi` (`android.rs`) | JNI calls into the app's `Wifi.java` (WifiManager), [ayn-thor.md](ayn-thor.md#wi-fi) |
| the browser demo | `site/demo/wifi.js` | a fixture |

A device whose program installs no `wifi` shows "This device has no Wi-Fi" in the panel. The bar's network indicator stays SystemState's `network` (the active connection, Ethernet included).

## Session

`omarchy-pocket.service` runs `omarchy-pocket-host` as the Omarchy user with `PAMName=omarchy-pocket` on `/dev/tty1`. pam_systemd registers it as a `tty` session of class `user` on seat0, and logind makes it the user's display session. That is the position Hyprland holds under Omarchy: processes in the user's systemd manager get the active session's polkit rights.

- The user is in `video` (`/dev/dri/card0`, `/dev/mali0`) and `input` (`/dev/input/event*`); the first open of `card0` makes the program DRM master.
- `omarchy-pocketd.service` is a user unit, enabled for every account that is not a system account (`ConditionUser=!@system`). Lingering starts the user manager, and with it the daemon, at boot. It starts through `bash -lc`, so it has the environment Omarchy's `/etc/profile.d/omarchy.sh` sets.
- `uwsm stop` (Omarchy's logout) ends the shell's session; `Restart=always` starts a new one.

**Verified:** session `tty1` on seat0, `Active=yes`, `Display=` the shell's session. From the daemon's context logind's `CanSuspend`, `CanReboot` and `CanPowerOff` answer `yes`. The Omarchy menu's Lock, Suspend, Logout and Reboot ran on the device from the deck.

## Bridge and daemon

The shell reaches the system only through omarchy-pocketd (`daemon/protocol.ts`, one JSON object per line over `$XDG_RUNTIME_DIR/omarchy-pocket/bridge.sock`):

| Request | Reply |
|---|---|
| `run {command}` | `bash -c command` as the Omarchy user: exit code, last 64 KiB of stdout and stderr |
| `conditions {commands}` | one boolean per command, true where it exits 0, four at a time |
| `state` | `SystemState`: battery (the CW2015 gauge), network (nmcli), audio (wpctl), Bluetooth (bluez over D-Bus), power profile, theme name and colors, and what Spotify's Soloist plays on this device (`media`) |
| `mediaToggle` | pause what Soloist plays on this device, or play it again (the deck's play/pause) |
| `answer {call, handled, output}` | the shell's answer to an `omarchy-shell` call |

The daemon pushes `state` events when the state changes (read every 15 s and on `omarchy-shell omarchy.indicators refresh`) and `shell` events for each `omarchy-shell` call.

**`omarchy-shell` works unchanged.** The CLI talks to `$XDG_RUNTIME_DIR/omarchy-shell-<md5("$OMARCHY_PATH/shell\n$WAYLAND_DISPLAY")[:16]>.sock`: arguments joined by U+001F, the request ended by U+001E, the reply `OK␟<output>␞` or `SKIP␞`. omarchy-pocketd listens there, answers `shell ping` itself, and passes every other call to the shell, where modules register targets with `serve(target, methods)` the way Quickshell plugins declare `ShellIpc` targets. An unregistered target or a shell that does not answer within 1.5 s gets `SKIP`, and the CLI reports the target missing. socat shuts its write side after the request, so the listener keeps half-open sockets (Bun needs `allowHalfOpen` and an `end` handler for that).

| Target | Methods | Shell module |
|---|---|---|
| `shell` | `summon`, `toggle` (`omarchy.menu` opens the menu at a menu id, `omarchy.network` and the other panels), `applyTheme` | `stage/menu.tsx`, `theme.ts` |
| `osd` | `show`, `close`, `state`, `ping` | `stage/osd.tsx`, with Omarchy's `OsdModel.js` |
| `lock` | `lock`, `isLocked`, `status` | `stage/lock.tsx` |
| `pocket.input` | `hold <BUTTON> [frames]`, `tap <x> <y>`, `drag <x> <y> <x2> <y2> [frames] [hold]`, `drag2 …`, `type <text>`, `key <name>`, `layout keys|pad` | `remote-input.ts`: drives the shell over SSH for testing |
| `pocket.window` | `open terminal|activity|clock|notes|pictures`, `app <path.pkb> [title] [aux|applet]`, `list`, `focus <n>`, `slow <factor>` | `windows.ts` |
| `pocket.screensaver` | `start`, `stop`, `status` | `stage/screensaver.tsx`; `omarchy-launch-screensaver` calls `start` |

**Notifications.** omarchy-pocketd owns `org.freedesktop.Notifications` on the user's session bus (`daemon/notifications.ts`, dbus-next; its native `usocket` and `x11` modules stay out of the bundle, and it falls back to `net`). `Notify` reads Omarchy's hints (`urgency`, `omarchy-glyph`, `omarchy-exec-argv`, `omarchy-actions`) and libnotify's action pairs; the notice goes to the shell as a `notify` event and closes after 5 s (critical notices stay), with `NotificationClosed` on the bus. The shell's `notifyInvoke` runs the notice's command with `setsid -f` or emits `ActionInvoked`.

**Backgrounds.** `wallpaper {path?}` (`daemon/wallpaper.ts`) scales Omarchy's current background (`~/.local/state/omarchy/current/background`) or a given image to the top panel's 1024 × 768 pixels with `vipsthumbnail --smartcrop=centre`, which shrinks on load as Omarchy's own thumbnails do, and writes four raw RGBA8888 tiles (512 × 512 and 512 × 256) under `$XDG_RUNTIME_DIR/omarchy-pocket/wall/`, keeping the last four backgrounds. The shell calls the host's `omarchyBridge.loadTexture(file, w, h)`, which reads a tile and dispatches `uploadTexture` natively, then `setImage` on the four wallpaper nodes and frees the previous textures: no pixels cross the JSON bridge or the JS heap.

`/usr/local/bin/hyprctl`, `uwsm` and `uwsm-app` are copies of `daemon/shim.ts`, which picks the command by the name it runs under. `hyprctl` answers queries with the two panels and no windows and runs `dispatch exec`; `uwsm stop` ends the session.

## Pocket Term

Terminals live in omarchy-pocketd (`daemon/term.ts`): each session is a PTY from `Bun.Terminal` and a libghostty VT core (`@wterm/ghostty`) as the authority, with Pocket Term's grid and key code (`vendor/pocket-term`, pocket-nexus/pocket-term `9b96712`). The daemon turns each screen row into runs of same-coloured text and sends the rows that changed, at most once per 16 ms; the shell (`shell/src/term/`) keeps one signal per row and draws the runs in the session's window.

- **Cells of 6.4 × 14 points** in the 12 px mono face: JetBrains Mono advances 7 whole points in the package's 12 px atlas, and tracking of −0.6 points brings each glyph to its cell. A session's grid is as many cells as its window holds, at most 80 × 26; `termResize {sid, cols, rows}` resizes the VT core and the PTY (the program gets SIGWINCH) and sends a full snapshot. A window with the whole stage holds 77 × 24, half of it 37 × 24. btop needs 80 × 24, so it wants a fullscreen window (L1 + X).
- A terminal has the deck's keys layout (`shell/src/term/keyboard.tsx`, [interaction.md](interaction.md)): characters go to the PTY as text, named keys and modified characters as key names, which omarchy-pocketd encodes against the terminal's modes. With no shoulder held, the gamepad sends arrows (D-pad), Enter (A), Backspace (B), Tab (X), Space (Y) and Escape (START). The line above the keys shows that and a close button, which ends the session.
- `/etc/xdg/xdg-terminals.list` names `omarchy-pocket-term.desktop`, whose command (`omarchy-pocket-term`, a copy of `daemon/shim.ts`) asks the daemon over the `omarchy-shell` socket (`pocket.term open`) to start the command after `-e` with the caller's environment; the shell shows the new session.
- Glyphs come from the package's baked atlases (ASCII, Latin-1, punctuation, arrows, box drawing, block elements, Braille, the menu's icons) and from the system font for every other character. The daemon marks the cells whose character the package lacks (`outsidePackage` in `daemon/protocol.ts`), and the shell draws each of them as its own Text on its one or two columns, so a wide character never moves the ones after it.

**The system font.** The shell's package bakes the characters its source names. Every other character (a file's name, a message, a candidate, the icons a prompt draws) comes from a font pack beside the package, and is there in the first frame that shows it ([PocketJS docs/SYSTEM-FONT.md](https://github.com/pocket-nexus/pocketjs/blob/main/docs/SYSTEM-FONT.md)). `tools/fonts.ts` bakes two packs for the device's density, which lie at `/usr/share/pocketjs` beside `omarchy-pocket.pkb` (in the APK's assets on Android):

| Pack | Latin and icons | Holds | Density 2 | Density 3 |
|---|---|---|---|---|
| `shell.font` | JetBrainsMono Nerd Font, Omarchy's own icons | 12 px: Latin, Greek, Cyrillic, the Nerd Font's icons, emoji, kana, hangul, GB 2312, Big5, JIS X 0208; 14 px: Latin, GB 2312, Big5, JIS level 1 | 9.6 MB | 13.8 MB |
| `apps.font` | Inter | 12 px regular and bold, 14 px regular and bold, and Latin with GB 2312 level 1 at 16 and 20 px | 14.8 MB | 21.4 MB |

The host maps the packs (`host/src/font.rs`): a page of a pack takes memory once a character on it is drawn, and every window's app draws from the one mapping of `apps.font`. A character at a size the pack does not hold is drawn from the nearest one. A character in neither pack is a box; no script that needs shaping (Arabic, Hindi, Thai) is drawn. Emoji are one-colour pictures.

**Verified:** `omarchy-launch-floating-terminal-with-presentation` ran fastfetch in Pocket Term; typing by touch and by the gamepad; btop at 80 × 26 with Braille graphs; sessions survive a shell restart and come back with their screens.

## Windows and chords

The interaction system is [interaction.md](interaction.md); the chords are Pocket Shell's on the 3DS (pocket-nexus/pocket-shell, `shells/3ds` at `f6fec48`), on this device's buttons and panels.

**Layouts.** `shell/src/wm.ts` (no Solid in it; `shell/test/wm.test.ts`) keeps two layouts per workspace, as Omarchy configures Hyprland. Dwindle is a binary split tree: a new window splits the focused one along its longer side and takes the right or bottom half (`force_split = 2`), a split keeps its direction when a window closes (`preserve_split`), and resizing moves the nearest split's ratio within 0.15–0.85. Scrolling is a strip of columns wider than the panel: a new window opens as a column after the focused one at 0.49 of the workspace width, the strip scrolls to keep the focused column whole, and a column can hold a stack. Toggling keeps window order and focus. The tiled area leaves the bar free (18 points, at the top or bottom as shell.json says, none with bar-off), with Omarchy's gaps at the panel's scale: 6 points around the area, windows inset 3, so neighbours sit 6 apart. A window carries a 2-point border (the theme's accent when focused, its muted colour otherwise) and a 16-point title header.

**Chords.** The gamepad is the window manager's keyboard, as Omarchy binds every window action to SUPER and one key (`shell/src/chords.ts`):

| Held | Layer | D-pad | A | B | X | Y | START | SELECT | L2 / R2 | Sticks |
|---|---|---|---|---|---|---|---|---|---|---|
| L1 | window | focus | menu | close | fullscreen | toggle split (dwindle), column width (scrolling) | layout | key sheet | shrink / grow | |
| R1 | move | swap | open another | reopen closed | maximize | swap split (dwindle), (un)stack (scrolling) | next wallpaper | toggle bar | pan the strip | resize |
| L1 + R1 | workspace | ← → switch, ↑ ↓ carry the window | | | | | | | | |
| none | plain | arrows | Enter | Backspace | Tab | Space | Escape | next deck layout | switch workspace | |

L2/R2 under a shoulder do what the 3DS's circle pad does. With no shoulder held, the buttons are keys for whatever has focus (`shell/src/keys.ts`): a terminal, the card, an applet's list. The dispatcher, the legend and the key sheet read the same table, so a label cannot describe what its button does not do. Something that cannot happen says why in a notice ("No window that way", "A split needs two windows").

**Motion.** A window is laid out at its placement, and its transform animates (`shell/src/workspaces.ts`, FLIP; `shell/src/motion.ts` holds the shared helpers). Every change goes through `act`, which compares the current workspace before and after: a window that stays gets its translate and scale set so it appears where it was drawn, and the core eases them back over 200 ms on its `out` curve; a window that arrives pops in from 87 % while it fades up (Omarchy's `windowsIn … popin 87%`); a window that leaves is replaced by its outline, which shrinks to 87 % and fades in 170 ms on a linear curve (`windowsOut`); switching workspaces slides the arriving windows 48 points in from the side the workspace lies on. The script runs once per change; no frame of a transition relayouts the tree. An interrupted transition starts again from where the window is drawn: the store replays the `out` curve (1 − (1 − t)³). `omarchy-shell pocket.window slow <factor>` stretches every transition to watch or film it.

**The deck** (`shell/src/deck/`) is the keyboard; [interaction.md](interaction.md) states the system. Two bands: the function row (34 points, `shell/src/deck/strip.tsx`: Omarchy's logo, which opens the menu, Esc, the keys what has focus wants at one press, the play/pause while Soloist plays or holds a track, and a text field's close) and the body (350 points: the keys layout or the pad layout, as the rule picks or the keyboard button chose). In the pad layout the function row also carries the workspaces, the layout badge and the bar's panels, and the dock (`shell/src/deck/dock.tsx`) puts the pins along the body's bottom, level with Hold and Close, with the trackpad above them (`shell/src/deck/geometry.ts`); the pins fold away as the keys unfold.

- **Keys** (`shell/src/term/keyboard.tsx`): ten keys to a row on a 51-point pitch, 44 points a row under the function row (46 on the lock), a letters layer and two symbol layers (123, #+=). Backspace ends the home row and Return the row under it, as on a laptop; the bottom row is the layer key, 中/EN, Ctrl, Alt, the space bar, the period and the four arrows in a row, each as tall as a letter. A key lights the frame a finger lands and types the frame the finger settles, two frames in; nothing waits on the lift. Backspace and the arrows repeat after 0.4 s, at most 40 times a press. Shift is one-shot and locks capitals on a second tap; Ctrl and Alt latch for one key, and the chord shows on the preview and above the keys (`sent ^L`). The line above the keys names what the keys go to and what they do there (`focus.ts`), and holds a terminal's or a note's close button; while a pinyin composition is open its preedit and candidates sit along the keys' top edge.
- **Pad** (`shell/src/deck/touchpad.tsx`, `shell/src/stage/pointer.tsx`): a finger moves the pointer on the stage, relative and accelerated (1.1 to 3.2 stage points per deck point with speed); a tap clicks where the pointer is: a card's row, a workspace number or indicator in the bar, a window (focus), and on an applet's window a touch on its surface at that point. **Two fingers scroll:** the pointer stays and a touch held where it is moves by the fingers' mean travel, so the list under it moves with them and flings at the lift. **The Hold key and a finger drag:** the touch starts at the pointer and moves with it. Only the finger that moves the pointer clicks, and a second finger counts after five frames at least 40 points from the first: the Goodix panel reports brief contacts near a finger's last position, which were taken for second fingers.
- **The pad layout's function row and dock** (`shell/src/deck/strip.tsx`, `shell/src/deck/dock.tsx`): in the pad layout the function row carries Omarchy's bar after the logo and Esc, workspaces 1–5 and the layout badge (a press on a tab switches; the badge, tile or scroll, toggles dwindle and scrolling), and the bar's panels at its right end (a press opens the panel's card); a touch app keeps Back there as an arrow after Esc. In the keys layout the row holds the keys what has focus wants instead, and the two sets cross-fade. Along the body's bottom, between Hold and Close and as wide as the trackpad, the pinned apps as icons: up to six, one press each, and a last cell (+) that lists every app where the trackpad was to pin and unpin with a tap, until ✓ (`shell/src/deck/pins.ts`, kept by omarchy-pocketd in `~/.local/state/omarchy-pocket/pins.json`). When the keys unfold the pins slide down as they fade, and the trackpad shrinks under the keys by FLIP.

**The card.** Omarchy's menu (L1 + A, the strip's logo, `omarchy-shell shell summon omarchy.menu`), the panels and the theme picker open over the windows in one 360 × 296 card centred under the bar, as Omarchy's launcher opens over a desktop; the stage dims behind it, and the card fades and lifts in over 150 ms (`shell/src/stage/card.tsx`). While a card is up it has the keys: the deck shows the keyboard, typing filters the menu's level, the D-pad and the arrows move, A and Enter open, Escape closes. **Lists** (`shell/src/deck/list.tsx`) lay out every row once: the column's scroll and the highlight bar glide on the core's tracks, a pointer drag moves the column and it settles on a whole row, and a menu level slides in from the side it was reached from.

**The legend and the key sheet.** A shoulder held for 14 frames covers the deck with the controls around it, each with the icon of what it does under that layer and one word (`shell/src/deck/legend.tsx`, icons from `glyphFor` in `shell/src/chords.ts`), going with the shoulder; the bar names the layer from the first frame. The key sheet is `shell/src/stage/keysheet.tsx`. L1 + SELECT puts the whole table over the stage, with the bindings that hold without a shoulder.

**Costs.** The keys, the dock, the menu card and the legend stay mounted and show by opacity (the core culls an opacity-0 subtree from drawing), so a change of focus or a shoulder press repaints instead of building a layout. Windows, deck layouts, the strip, the bar and list viewports carry `contain-strict`, each its own layout region. Lists and terminal runs are positional (`Index`), so new rows update nodes in place; Activity's graph sweeps one bar per sample; a terminal's PTY follows its window a quarter second after the window stops changing size, so the repaint lands after the move.

**Touch.** `shell/src/touch.ts` tracks each contact by id and reports it from its first frame, so the key under a finger lights the frame it lands. A contact presses once it has stayed down two frames, and the keys, the strip and the dock act on that press; one lifted sooner presses nothing, because the Goodix panel reports brief contacts at a finger's previous position (before this filter, `l`, `s`, Enter on the keyboard ran `lss`). The pad acts on the lift, where a click and a drag part. Each finger is its own press, a contact that travelled more than 10 points is a drag, and a press belongs to the band it began in.

**Clock floors.** schedutil keeps the four Cortex-A55s at 408 MHz through one 60 Hz tick of guest work, and simple_ondemand leaves the Mali-G52 at 200 MHz, where a panel renders in about 15 ms against 4 at 800 MHz. `host/src/floor.rs` writes each governor's `min_freq` up to the highest clock when input arrives or a frame is presented and down after two seconds without either; the runtime's own evdev descriptors, polled for readiness at the top of each tick, show input before the runtime samples it. The power profile shapes the floors: **performance** keeps them up, **balanced** is the rule above, **power-saver** writes each governor's `max_freq` down to the highest clock within 56% of the top (1.1 of 1.99 GHz, 400 of 800 MHz) and raises the floor no higher. power-profiles-daemon has no driver for the RK3568 (every profile's PlatformDriver is "placeholder"), so the daemon keeps Omarchy Pocket's choice in `~/.config/omarchy-pocket/power-profile`, reports it in SystemState, tells power-profiles-daemon the nearest of its two over D-Bus (busctl, 10 ms; powerprofilesctl takes a second), and the shell hands it to the host through `omarchyBridge.powerProfile`. `/etc/tmpfiles.d/omarchy-pocket-gpu.conf` gives the video group the four files.

## Shell applets

The shell's own applets (`shell/src/applets/`) open as windows. Each draws its window at the size the tiling gives it and is driven by keys: the gamepad's plain buttons and the deck's keyboard type the same keys (`shell/src/keys.ts`), and the line above the keys says what they do. An applet polls the daemon only while its window is on the current workspace.

| Applet | Window | Keys |
|---|---|---|
| Activity | CPU (all cores, each core, a minute of history), memory, network rates, temperatures, uptime and load, in two columns when the window is 420 points wide or more; Tab turns it to the busiest processes | ↑↓ move down the processes, ←→ by CPU or by memory, Tab turns the page |
| Clock | seven-segment hours and minutes drawn from views and scaled to the window (a baked face at that size costs megabytes of atlas), seconds, date, stopwatch, and the month calendar under them when the window is tall enough, else on Tab | ←→ turn the month, B this month, Enter starts and stops the stopwatch, Y resets it |
| Notes | the notes in `~/Documents/Notes` (Markdown, newest first) with the highlighted one previewed beside them; an open note wrapped to the window, with a cursor | ↑↓ pick, Enter opens; while editing the keyboard types with pinyin, the arrows move the cursor, Escape closes; written a second after the last key and on close |
| Pictures | the picked image from `~/Pictures` or the theme's backgrounds, scaled by omarchy-pocketd into four textures (`wallpaper {path, fit}`) and drawn at the window's size over a caption | ↑↓ next picture, Enter the whole picture or the panel filled, Tab Set as background (`omarchy-theme-bg-set`) |

The daemon's side is `daemon/applets.ts`: `systemStats` (`/proc/stat`, `/proc/meminfo`, `/proc/net/dev`, the thermal zones, `/proc/loadavg`), `processes {sort}` (`ps`), `pictures`, `notes`, `noteRead` and `noteWrite` (a bare file name ending in `.md` under `~/Documents/Notes`).

## Screensaver

Omarchy's screensaver runs ttfx with a random effect on `~/.config/omarchy/branding/screensaver.txt` in a full-screen terminal on every monitor. Omarchy Pocket draws that text itself (`shell/src/stage/screensaver.tsx`): one Text node per character on black, an effect chosen at random from six (rain, slide, expand, decrypt, wipe, spray), held seven seconds and taken off by falling or fading, then another effect. An effect sets every node's start values with `jump` and gives the core one `animate` tween per property with its own delay, so the motion runs in the core with no script work per frame. The colours run from the theme's accent to its magenta across the columns. The deck goes black; any button or touch ends it, and the press that does is not passed on.

`omarchy-launch-screensaver` (a copy of `daemon/shim.ts` in `/usr/local/bin`, ahead of Omarchy's) exits 1 while the screensaver-off toggle is on unless its argument is `force`, and otherwise calls `omarchy-shell pocket.screensaver start`. The shell's idle timer plays hypridle's part: after shell.json's `idle.screensaver` seconds without input (150) it starts the screensaver, after `idle.lock` (300) it locks, and neither happens while Stay Awake is on (`~/.local/state/omarchy/indicators/stay-awake`); the toggles are read again when a timeout passes.

## Applets

The applets are Pocket Shell's 3DS applets (pocket-nexus/pocket-shell `shells/3ds`, branch `feat/psp-applets` at `fd07f81`, GPL-3.0-or-later, SPDX headers kept): **X, Discord, YouTube and Hacker News**, with their shared UI kit in `applets/ui/`. `applets/<name>/pocket.app.json` names the entry (`applets/<name>/main.tsx`) with a 512 × 384 native viewport and the applet's adaptive auxiliary surface, which this profile resolves to 512 × 384; `tools/build.ts applets [names]` compiles each to `.cache/applets/<name>.pkb`, installed to `/usr/share/omarchy-pocket/applets/`. The Apps list shows each bundle's own title from its build plan.

Changes from Pocket Shell: the manifests drop the PSP `full-screen` presentation and `applet.hosts`; every applet imports `fetch`, `NetError`, `companionService` and `companionNow` from `applets/lib/net.ts` instead of `@pocketjs/framework/net` and `/link`; `ui/companion.ts` names this device instead of a Mac.

**A package runs in a window, never in place of the shell.** The launcher lists the shell's windows first, then packages, then terminal applications; a package opens beside the focused window like any other window (`shell/src/packages.ts`), and the window manager tiles, moves, swaps, carries and closes it.

- **Its own Runtime.** `omarchyBridge.openApp(path)` queues the package; after the shell's guest turn the host boots it in a Runtime and QuickJS realm of its own on the same profile (`host/src/children.rs`), without the Omarchy bridge. A package that fails to boot, or stops later, reports it to the shell (an `app` or `appExit` event on the bridge's line queue) and its window closes with a notice.
- **On the GPU.** Each of the package's two displays renders into a texture through a framebuffer, with a GLES renderer of its own on the shell's EGL context (`gpu::Compositor`). The shell's window holds an `Image` of a core texture handle, and the shell's renderer draws the package's texture in its place (`set_external_texture`, PocketJS's GLES backend), in the shell's paint order and with no copy; the bar, notices and the key sheet stay above it. A GL framebuffer's first row is its bottom, so the window flips the image on Y. An applet (a manifest with `applet`) draws its UI on its touch surface and leaves the top display to the system, so its window shows the touch surface, and nothing shows it twice: the deck is its touchpad. Any other package's window shows its top display, letterboxed at 4:3.
- **Demand frames.** The host advances a package only while its window is on the current workspace (`showApp`), and renders it only when one of its draw lists changed; a rendered package frame makes the shell present.
- **Sized to its tile.** An applet's touch surface is as large as its window's content when that holds the applets' 320 × 240 baseline; a smaller tile keeps its shape at the baseline's scale (a 250-point-wide split gets a 320 × 443 portrait layout drawn at 0.78), and below 0.6 the window shows a "needs a bigger tile" card and the applet pauses (`fitSurface`, `shell/src/packages.ts`). The first size goes with the window; later ones once the tile has rested 0.3 s. The host gives the surface's texture the new size under the same GL name, the Runtime takes it (`Runtime::resize_auxiliary`, pocketjs `1b890ef4`), and the applet hears `__omarchyResized` and remounts for its size class (`applets/ui/window.tsx`; it mounts only once the first size has arrived, so it never fetches for a size it is not shown at).
- **Input.** An applet is a touch app: it gets no buttons, which are the window manager's, and its touches come from the touchpad's pointer. Any other package (a game) gets, with no shoulder held, the buttons the window manager does not take (`appInput`, each frame), and a touch gamepad on the deck as its controls (D-pad; X top, Y left, A right, B bottom; START).

**Network.** PocketJS has no network in a UI realm: HTTP is a worker domain's `io.http`. The host runs each package's worker with `pocket-linux-worker`, whose `http` node hands a request to `host/src/net.rs`. A request crosses the bridge as an `appNet` line with its body in base64, at most 8 open per package; omarchy-pocketd answers `@net <handle> <body> <event>`, which the host hands to that package's worker and never to the shell. When the bridge drops, every open request fails. The worker table in `host/pocket.host.json` sizes the channels an app may declare (16 KiB records, rings of 64) and the response it may ask for (4 MiB); [applets.md](applets.md) has the details.

**Pocket Companion's services on the device.** omarchy-pocketd performs the request (`daemon/companion.ts`). A `https://companion.pocket/<service>/…` URL goes to the service it names (the applets' own services from `vendor/applets/services` through `daemon/applet-services.ts`; `x` and `store` from `vendor/pocket-hub/tools/companion/services`; `images`, `appstore` and `spotify` in `daemon/`) for a package whose manifest lists the service in `applet.services`, with their files under `~/.local/share/omarchy-pocket/companion/services/<name>/`; any other URL goes through `performNet` (redirects checked per hop, private addresses refused, at most 1 MiB):

| Service | On this device |
| --- | --- |
| `x` | the Mac's `services/x/session.json` and `operations.json` copied over; avatars scaled to 32 × 32 by ffmpeg (the Mac runs `sips`) |
| `discord` | the Mac's `services/discord/token` (the bot) copied over |
| `youtube` | yt-dlp and ffmpeg from Arch's packages; feeds and search (thumbnails come through `images`). Playback is the media plane of `host/src/media.rs`: an app's realm gets `globalThis.media` (`MediaOps` in vendor/pocketjs/contracts/spec/media.ts); `open` connects a reader thread to the companion stream on 127.0.0.1, whose packets it decodes into a queue of RGB565 frames (`rgb565`, whole 512 x 256 planes in the core's PSM_5650 layout, or `pal8` pictures) and a queue of PCM blocks; an audio thread writes the PCM to `pw-play --raw` at the sample rate, **the audio written less pw-play's 80 ms is the clock**, and the app's tick puts the newest due frame on the plane texture before its frame, which then presents. The reader waits when a queue is full, so the stream runs no further ahead than the queues hold. A playing stream reaches the shell as `{"event":"app","media":true}`, which holds the idle timer. The YouTube service needs a current yt-dlp: the companion's `<store>/tools/yt-dlp` (the release's Linux aarch64 build) comes before the Arch package's, whose resolved links the video servers refused |
| `spotify` | this daemon's own (`daemon/spotify.ts`, contract `vendor/applets/spotify/contract.ts`) over `omarchy-pocket-spotify` (`spotify/`, Rust, on spotatui's librespot fork `spotatui-librespot-*` 0.8.7 and spotatui's internal-API modules, MIT, `spotify/src/infra/spotify/UPSTREAM`). The service starts the program with a key made at each start (`OMARCHY_POCKET_SPOTIFY_KEY`; the program answers 127.0.0.1:4471 only with it, one key per service across the program's restarts) and restarts it when it exits. Sign-in is a pairing code from Spotify's desktop client (OAuth device authorization): the applet shows the code and `spotify.com/pair?code=…` as a QR code, the owner confirms it on a phone or any computer, and the login is kept in `services/spotify/session/` (0700); no Client ID and no redirect. A non-Premium login is not kept. The program answers Web API paths from the internal API the official clients use (pathfinder, collection, playlist v2, connect-state), so there is no developer quota and every playlist lists its tracks, and it is this device's Spotify Connect speaker "Omarchy Pocket": 16-bit PCM to `pw-cat` into PipeWire, 320 kbps, softvol, a device id kept across restarts. **Spotify's Soloist** in place of librespot: Spotify refuses librespot the audio keys for some accounts (`error audio key 0 1`). The service's owner setup (Pocket Hub's `tools/companion/setup.ts`, the contract `vendor/pocketjs/contracts/spec/owner-setup.ts`, the applet's setup page over `/_setup`) holds a Soloist API key from developer.spotify.com/dashboard/soloist and the owner's consent to Spotify's terms; Soloist is then fetched from Spotify's CDN for this device, never bundled, and fetched again every 30 days (its builds expire 90 days after release). With both, the program runs with `--speaker none` and Soloist is "Omarchy Pocket"; its first login is one pick in a Spotify app on the same network (a guest Wi-Fi that drops multicast hides it), kept in `services/spotify/soloist/`. **The pick must come from the account this device signed in to:** an app signed in to another account (a phone's free one) gives Soloist that account's ads and shuffle-only play, and Spotify Connect commands from this device's account do not reach it. A Soloist that logs in as another account is an **account conflict**: the speaker's state is `conflict`, the applet's speaker bar says "Omarchy Pocket is playing for another Spotify account. Pick it again in Spotify signed in as <name>." with Fix, which opens the setup page and its steps, a play here is refused with reason `conflict`, and a pick from this device's account replaces the login and ends it. The check runs again when this device signs in to another account. Soloist is not restarted for it, as an app on the other account that played on it last takes it again when it comes back. **Playing here:** a play, a pause, a skip, a seek or the volume goes to this device's own player unless the applet names another device; with Soloist through its local WebSocket API (`daemon/soloist-link.ts`, `--ws 127.0.0.1:0`), a start inside an album, a playlist, Liked Songs or an artist through Spotify Connect to its device id. Soloist reaches Spotify on the route the program's sign-in found (mihomo's proxy or direct). **Recently played** on Home: Spotify's own list merged with the one the service keeps in `services/spotify/recent.json` |

**Typing into a package.** A package's realm has no keyboard of its own on this device: the deck's keyboard types into it as a hardware keyboard would. The framework's keyboard controller calls `ui.textSession(open)` when a text field's session opens and closes (vendor/pocketjs/framework/src/osk-controller.ts; `HostOps.textSession`), the host tells the shell with `{"event":"app","id":N,"typing":true}`, and the shell's layout rule shows the keys while the session is open and the pad after. Characters and the pinyin IME's commits go to `omarchyBridge.appText(id, "text", s)`, editing keys to `appText(id, "key", name)` with KeyboardEvent.key names (Enter, Backspace, ArrowLeft); the host puts them in the app's next input frame as `input.text` events (children.rs `Feed.text`), where the open session takes them. The applet changes nothing: `createOsk` fields fill from the deck, and Enter commits (YouTube's search ran on `你好` typed in pinyin).

**An applet's state outlives its window's tile.** A new tile size (L1 + X fullscreen, a second window beside it) sizes the applet's surface again and `applets/ui/window.tsx` mounts the applet again for it, so every signal in its components starts over. The realm stays: `applets/ui/keep.ts` hands back the same object for a key across remounts, and the applets keep their models and clients there (`keep("model", createXModel)`); `createNavStack({ restore })` keeps its pages and each layer's scroll offset in a kept record and rebuilds them on the next mount, scrolled to where they were. Hacker News came back at the same story after fullscreen and back; nothing fetched again.

Discord and YouTube need a proxy from this network: mihomo runs on the device as `mihomo.service` (127.0.0.1:7897, configuration built from the Mac's Clash Verge profile, kept in `/etc/mihomo`, not in this repository), and a device-local drop-in `/etc/systemd/user/omarchy-pocketd.service.d/proxy.conf` sets `HTTPS_PROXY` for the daemon. The image carries neither.

**Verified on the device:** Hacker News loads the front page (41 requests on open) in a window; beside a terminal it lays out as a 320 × 443 portrait page in its half of the stage, and a touchpad click on its New tab switched the feed; X loads the home timeline through the copied session (66 KB, 1.6 s with x.com's client cached; 9.3 s for the first read of its scripts), its avatars (2 KB, about 0.57 s each through ffmpeg) and three glyph atlases (92 KB to 261 KB, 1.2 s to 1.6 s each); Discord lists the bot's server (0.6 s) and YouTube answers a search (9.3 s, yt-dlp). Discord and YouTube were exercised through the bridge socket (`appNet` lines from a second peer), not on screen.

## Memory

The RG DS Plus has 953 MB and its kernel (Rockchip 6.1.141) has neither the memory cgroup controller nor pressure stall information, so no scope can be capped and systemd-oomd cannot run. A coding agent's TUI beside the shell exhausted it: Codex 0.162 reaches 250 MB within 5 s of starting and passes 430 MB at its peak, and with no swap the kernel evicted program text until sshd took a minute to answer and the device had to be reset. Three pieces in `device/rootfs` keep it answering:

- **zram swap**: `zram-generator.conf` sets zram0 to half the RAM with zstd; `omarchy-pocket-zram.service` turns it on, since zram-generator 1.2.1 writes no swap unit here and systemd refuses `.swap` units on this image. `vm.swappiness = 150` and `vm.page-cluster = 0` (`sysctl.d/99-omarchy-pocket-memory.conf`) page to it before dropping program text.
- **earlyoom** (`default/earlyoom`): under 6 % of RAM and 10 % of swap free it ends the largest process, a coding agent first, never the host program, Bun (the daemon), mihomo, sshd or systemd.
- Measured with both: Codex peaks at 450 MB ten seconds after it starts and settles near 210 MB; zram holds about 155 MB, at least 330 MB stays available, and the device answers throughout.

## Proxy

mihomo, the core Clash Verge Rev runs, is Omarchy Pocket's proxy, with a panel of its own: the Proxy indicator in the bar and in the deck's function row (while mihomo is installed; dimmed while stopped), Omarchy's menu › Setup › Proxy, and `omarchy-shell shell summon omarchy.proxy`. The panel turns the unit on and off, cycles the mode (rule, global, direct), and lists the selector groups with the node each uses and its last delay; left and right pick a group's previous or next node and A tests the group's nodes (`/group/<name>/delay` against `generate_204`, 3 s). The daemon side is `daemon/proxy.ts`: systemd for the unit, mihomo's controller on 127.0.0.1:9097 for the rest. Node names are CJK: the panel asks the daemon to bake their glyphs and drops flag emoji, which no face draws.

On the device, and not in this repository: mihomo 1.19.32 as `mihomo.service`, `/etc/mihomo/config.yaml` built from the Mac's Clash Verge profile (mixed port 127.0.0.1:7897, no LAN listeners), the controller's secret in `/etc/omarchy-pocket/mihomo.secret` (root:omarchy, 0640), and the daemon's `HTTPS_PROXY` drop-in; the daemon drops its proxy variables while mihomo is stopped. `device/rootfs/etc/polkit-1/rules.d/50-omarchy-pocket-proxy.rules` lets the Omarchy user start, stop and restart that unit and no other. Measured through it: discord.com 0.2 s, youtube.com 0.5 s, x.com 0.4 s, 3.3 to 3.8 MB/s (the Wi-Fi's ceiling), 43 MB resident.

## Tailscale

Tailscale is a panel like the proxy's: the Tailscale indicator in the bar and in the deck's function row (while the package is installed; dimmed unless the node is Running), Omarchy's menu › Setup › Tailscale, and `omarchy-shell shell summon omarchy.tailscale`. The panel turns `tailscaled.service` on and off, logs the node in, connects and disconnects it, lists the tailnet's peers with their addresses, and logs out. A login is a link: the daemon starts `tailscale up`, which waits for the browser side, and `tailscale status --json` carries the link meanwhile; the panel's Log in row draws it as a QR code over the stage (`shell/src/stage/qrsheet.tsx`, `shell/src/qr.ts` encoder) with the link under it, and any button closes the code. The daemon side is `daemon/tailscale.ts`: systemd for the unit, the `tailscale` CLI for the rest, which the Omarchy user may run because `omarchy-pocket-tailscale-operator.service` sets that user as tailscaled's operator at boot. `device/rootfs/etc/polkit-1/rules.d/50-omarchy-pocket-tailscale.rules` lets the Omarchy user start, stop and restart that unit and no other.

**The RG DS Plus kernel (Rockchip 6.1.141) has no TUN device and no nftables**, so tailscaled cannot make a `tailscale0` interface. `device/rootfs/etc/default/tailscaled` runs it with `--tun=userspace-networking`: the node is reachable from the tailnet (SSH, the bridge) through tailscaled's own network stack, and programs on the device reach other nodes through its SOCKS5 and HTTP proxy on 127.0.0.1:1055, not by address. The image installs Arch's `tailscale` package (1.104.1) and enables the unit.

## Chinese input

The 中 key on the touch keyboard switches pinyin on (`shell/src/term/ime.ts`). Letters and punctuation build a key transcript in PocketJS's IME key codes (`contracts/spec/ime.ts`); `ime {keys}` evaluates the whole transcript in a fresh Rime session (`daemon/ime.ts` around PocketJS's `tools/ime/rime.ts`, with `rime.c` built against Arch's librime as `/usr/lib/omarchy-pocket/pocket-rime`) and returns preedit, five candidates and any committed text. A key that can commit (Space, a digit, Enter, punctuation) holds later keys until its answer is in, so committed text keeps its order. Password fields bypass composition.

- The pinyin data directory `~/.local/share/omarchy-pocket/ime` gets Luna Pinyin, the essay and PocketJS's `pocket_pinyin` schema, built with `rime_deployer` when the daemon starts the first time (14 s on the RK3568). A transcript answers in about 90 ms.
- Candidates, notes and everything else a person can type draw from the system font, which holds the characters of the national sets; nothing is baked while the device runs.
- The host raises the GLES glyph cache to 16 MB on the RG DS Plus and the uConsole and 24 MB on the Android handhelds (`host/src/gpu.rs`, `gpu_android.rs`): every character on screen keeps its page of the cache for the frame, and the default 4 MB can be less than one screen of ideographs.

## Input

Measured on the device, and matching the stock firmware's SDL mapping (`gamecontrollerdb.txt`):

| Physical | evdev | PocketJS button |
|---|---|---|
| A / B / X / Y | 304 / 305 / 307 / 306 | CIRCLE / CROSS / TRIANGLE / SQUARE |
| L1 / R1 | 308 / 309 | LTRIGGER / RTRIGGER |
| L2 / R2 | 314 / 315 | ZL / ZR |
| Select / Start | 310 / 311 | SELECT / START |
| Menu | 312 on `ANBERNIC-rk3568-keys` | `omarchy-voice-key.service`: hold to record voice input, double-press to send |
| D-pad | ABS_HAT0X / ABS_HAT0Y | UP / DOWN / LEFT / RIGHT |
| Power | 116 on `rk805 pwrkey` | logind |
| Lid close / open | 110 / 111 on `rk805 pwrkey` | `rgds-lid.service` |
| Volume down / up | 114 / 115 on `ANBERNIC-rk3568-keys` | omarchy-pocketd (`daemon/volume-keys.ts`): ±5% on the default sink, the volume OSD |

A confirms because the framework's focus press is CIRCLE. The Goodix GT1x touch panel (`gt9xx-0`) is routed to the bottom surface. **Verified:** buttons and touch under Omarchy Pocket. On the stock firmware, touch stopped producing events after Weston was stopped; under the Omarchy boot nothing blanks the panel and touch works.

## Power

- Omarchy sets `HandlePowerKey=ignore` (its Quickshell shell handles the key). `90-omarchy-pocket.conf` sets `HandlePowerKey=suspend` and `HandlePowerKeyLongPress=poweroff`.
- Anbernic's `rk805 pwrkey` driver reports the lid hall sensor as KEY_INSERT (close) and KEY_DELETE (open), not as the SW_LID switch logind watches; the hall line (GPIO0_C3, `hall switch` in `/sys/kernel/debug/gpio`) reads `lo` while the lid is closed. A closed lid keeps the system suspended (`/usr/lib/pocket-rgds/lid.py`): other sources wake it with the lid shut (the USB PHY, the PMIC, the hall line on resume), and logind refuses a request that arrives while the last suspend is finishing ("already in progress"), which left the system running behind a closed lid for an hour. While the lid is closed the service asks for a suspend after **1 s** awake, again 1 s after a refusal, and after every resume, which it notices within 0.5 s from CLOCK_BOOTTIME pulling ahead of CLOCK_MONOTONIC; before each request it reads the hall line, so a lost open event does not suspend an open device.
- `/sys/class/anbernic_misc/` also holds `hallkey`, `lcdoff`, `brightness`, `lcdswap` and `tpctrl`.

**Verified:** `PM: suspend entry (deep)` from the power key and from the lid; after each resume both panels, buttons, touch and Wi-Fi return, and the shell keeps its process (no restart). The lid service with a uinput device standing in for the lid, a file for the hall line and RTC alarms 20 s apart: after a close, **four suspends in a row**, each requested 1.1 s after the last resume; after the open, none.

## Network

The Wi-Fi driver (`RTL8821CS.ko`, vermagic 6.1.141) and the UART Bluetooth glue (`hci_uart.ko`, `rtk_btusb.ko`) are modules of the stock kernel in the stock rootfs's flat `/lib/modules`. `configure` copies them to `/usr/lib/modules/6.1.141/extra`, runs `depmod` and loads `RTL8821CS` from `modules-load.d`. NetworkManager uses `wpa_supplicant`.

Bluetooth sits on UART1 (`/dev/ttyS1`, DT pinctrl `wireless-bluetooth/uart1-gpios`). `rgds-bluetooth.service` repeats the stock `wifibt-init.sh`: rfkill and `/proc/bluetooth/sleep/btwrite` off and on, `modprobe hci_uart`, then the stock root's statically linked `rtk_hciattach -n -s 115200 /dev/ttyS1 rtk_h5` (copied by `configure`), which loads `rtlbt/rtl8821c_fw`. After a resume the kernel answers every Start Discovery on this adapter with Busy (MGMT status `0x0a`) and sends the controller no HCI command, so a scan finds nothing; `rgds-bluetooth-resume.service` (`WantedBy=suspend.target`) powers the adapter off and on after each resume when it was on. **Verified:** controller `B4:65:DC:CE:C4:73`, powered, scanning; before the resume unit, 13 devices found before a suspend and Busy after it; with it, 9 devices found after a resume.

## Shell (`shell/`)

`tools/omarchy-assets.ts` takes everything Omarchy-specific from the pinned rc packages (`omarchy`, `omarchy-settings`, `ttf-jetbrains-mono-nerd-basic`, by name and sha256):

- the menu tree from `default/omarchy/omarchy-menu.jsonc` (11 root entries, 211 rows) with each row's `when`, `checked` and `disabled` commands;
- Omarchy's Quickshell models, the plain-JS halves of its plugins (`osd/OsdModel.js`, `panels/{power,network,audio,bluetooth}/Model.js`), as ES modules with untyped declarations: the shell picks glyphs and parses payloads with Omarchy's own code;
- the build theme's `colors.toml` as the starting palette;
- the theme's first background, cropped to 4:3 and cut into 256-point tiles, because a package image is a power of two of at most 512 texels;
- `fonts.json` with Omarchy's glyph font before the JetBrainsMono Nerd Font (the Nerd Font maps a devicon at U+E900, Omarchy's logo), the characters of the menu and the models, Latin-1, general punctuation and arrows.

**Colours are run-time values.** Classes carry layout and type (`classes.ts`); each element takes its colours from the palette through its style (`bgColor`, `textColor`, `borderColor`). The palette follows the theme omarchy-pocketd reports and `omarchy-shell shell applyTheme`, which `omarchy-theme-set` calls.

The stage shows the wallpaper, the current workspace's windows and Omarchy's bar (logo, workspaces 1–5 with the current one's number on a bright marker, clock, Bluetooth/network/audio/power indicators from SystemState, in the order of Omarchy's default `shell.json`), the OSD near its bottom edge and notices in its top-right corner. Omarchy's menu opens in the stage's card on L1 + A or the strip's logo: the D-pad or the keyboard's arrows move (Up on the first row goes to the last, Down on the last to the first; a held arrow's repeats stop at the end), A or Enter opens, B goes back, typing filters. The panels open from the deck's function row in the pad layout or a pointer click on the bar. Opening a level asks the daemon for its rows' conditions: a row with a `when` appears once its command exits 0, a `checked` row shows a check mark, a `disabled` row dims. A row's action closes the menu, as Omarchy's menu exits once a row is chosen, and runs through the daemon; a nonzero exit shows a notice with the command's last line of output. Locking closes the card. The bottom panel holds one `AuxiliarySurface`: each portal is a flex child of the panel's root, so two portals share its width. The portal inserts its child once (PocketJS's `renderPortalChild` calls the child's accessor), so a `Show` at the top of a portal never switches; the deck's chain of `Show`s sits inside a View.
