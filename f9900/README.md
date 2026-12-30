# Omarchy Pocket on the f9900

The f9900 is a phone with a 720 x 540 touch panel, a letter keyboard and Droidian. Omarchy Pocket is its desktop: the lock screen after start, and the home screen behind it.

The phone's own shell (Phosh on phoc) **runs underneath**, out of sight. It keeps what a phone needs: the lock's password check, notifications, SIM and system prompts, sleep. Calls and text messages are Omarchy's own (see Phone and Messages). Omarchy's shell is a full-screen window, and `f9900/phosh` puts it in the place of Phosh's home screen. Nothing is installed as root, and no system file changes.

## Use

| Input | What it does |
|---|---|
| Middle key | chooses the selected row; Tab in a terminal; the menu on an empty workspace |
| Middle key, held | the open apps, each to go to or to close, or every app when none is open |
| Phone key, tapped | the menu; answers a call; in Phone, calls the number or the chosen row |
| Phone key, held with a letter | commands for windows and workspaces; Phone + K lists them |
| Tap on an empty workspace, or on the mark at the top left | the menu |
| Pull down from the bar | the panel of the indicator there, or the menu |
| Drag in a list | scrolls it; a flick goes on until it runs out or a finger lands |
| Drag up or down on a terminal | scrolls back to earlier output (about 1,000 lines); typing goes to the end again |
| Swipe sideways | the next workspace |
| Back | up one level, or closes the panel; the start of the line in a terminal |
| Red key | hangs up or declines, whatever is on the screen; closes the menu or panel; the end of the line in a terminal |
| Side keys | up and down; silence a call that rings |
| sym or $, held | Shift or Ctrl |
| sym, tapped in Phone or Messages | Chinese input on or off |

The phone's own apps open under Omarchy's bar and **stay on the workspace they opened on**. Tap another number to leave an app, and its number to come back to it: a workspace shows again what was in front on it, an app or a terminal. The number of the workspace shown goes to the next app there. The other numbers work with a menu or panel open too. Any other tap on the bar brings Omarchy to the front, with the panel or menu it opens; so does a swipe up from the bottom edge. Closing that panel or menu brings the app back. Open Apps in the menu switches to an app or closes it; Phone, Messages, terminals and Omarchy's other windows are in that list too. Notifications in the menu pulls the phone's panel down.

These keys work over an app too:

| Input | What it does over an app |
|---|---|
| Phone + 1 to 5 (each digit with the ALT key) | that workspace; the one shown goes to its next app |
| Phone + Left, Right | the workspace beside |
| the same with sym | takes the app along |
| Phone + W or Q | closes the app |
| Phone + Space | the menu |
| Phone + K | the key list |
| Phone + middle key | the next open window |

All other keys with Phone reach the app as Alt, for example Alt + Enter in a terminal. A tap on the Phone key alone does nothing over an app, and the middle key is Tab there. It looks like a BlackBerry's trackpad, but it is a button: the phone has nothing that senses a finger sliding over it.

In a terminal or over ssh:

```sh
omarchy-pocket-session off    # the phone as it was: Phosh's own home and lock screen
omarchy-pocket-session on     # Omarchy again
omarchy-pocket-session status
```

Both lock the screen, because Phosh starts anew; open apps stay open.

## Phone and Messages

Both are windows of Omarchy's own shell, in the colours of the current theme. They take the place of GNOME Calls and Chats: `omarchy-pocket-session on` ends those two and keeps them from starting, `off` brings them back. Open them from the menu, a notification, or a `tel:` or `sms:` link.

**Nothing is converted**, as Omarchy works on the same data: Chats' database for the messages, Calls' for the call list, and the phone's address book. What was there shows, and what is new shows in Calls and Chats after `off`.

| Input | Phone | Messages |
|---|---|---|
| Letter keys | digits as printed on them, and names at the same time | search or write |
| Middle key | calls the number typed; opens the chosen row | opens the chosen conversation; sends |
| Phone key | calls; during a call, puts the call screen away and brings it back | the menu |
| Menu key, or a long press | what can be done with the row or number | what can be done with the conversation or message |
| Back | a page back | a page back |

- **Calls**: answer, decline, mute, speaker, tones, hold, a second call and the change between two. Put away, a call goes on, and the time in the bar brings it back. Phosh's lock screen shows a call as before, with its own buttons.
- **Messages**: a message that failed says why and can be sent again. A code, link or number in a message is in its menu.
- **Numbers blocked in Chats** stay blocked: their messages get no notification and their calls are declined.
- **Codes** such as `*100#` go to the network, and its answer shows.
- **Without the service** a tap that could not be carried out within 10 seconds is refused, so that no call or message goes out later by surprise.

The modem's own service has no way to send or fetch pictures (MMS), to confirm that a message arrived, or to list voicemail, so there are no buttons for them. Accounts for internet calls (SIP) and Matrix or XMPP chats need Calls and Chats.

`bun tools/phone-sim.ts` runs a simulated phone (modem, SIM, contacts, notifications) on a D-Bus of its own to try both without a call or message going out; `daemon/telephony.test.ts` uses the same.

## Build and install

**The phone** needs Droidian with Phosh 0.49 and phoc 0.47 (the lock screen's layout and the library follow these versions; anything newer is untested), SSH with a key for the user the phone logs in as, and what Droidian's desktop has: a systemd user session, NetworkManager, ModemManager, PulseAudio, callaudiod, feedbackd, evolution-data-server and python3-gi. fcitx5, for Chinese in Phone and Messages, is optional.

**The computer** needs Bun (1.4.5 was used), Rust, zig, [cargo-zigbuild](https://github.com/rust-cross/cargo-zigbuild), ImageMagick and xz. `vendor/pocket-hub` and `vendor/pocket-lody` are not needed:

```sh
git submodule update --init vendor/pocketjs vendor/applets vendor/pocket-term
git -C vendor/applets submodule update --init vendor/pocket-shell
bun install --cwd vendor/pocketjs --frozen-lockfile
bun install --cwd daemon --frozen-lockfile
```

Then:

```sh
bun tools/omarchy-assets.ts            # Omarchy's menu and themes
bun tools/f9900.ts libs <ssh-host>     # the phone's EGL and GLES, for the linker
bun tools/f9900.ts bun 1.4.5           # Bun for the phone
bun tools/f9900.ts build
bun tools/f9900.ts install <ssh-host>
bun tools/f9900.ts remove <ssh-host>   # takes everything off again
```

`install` copies only the files that changed.

The native renderer and QuickJS share a read-only mapping of the installed
`~/.local/share/omarchy-pocket/omarchy-pocket.pkb`. PocketJS still checks the
bundle before use. When updating by hand, write the new bundle beside the
old one and rename it into place, as the installer does for bundles and
fonts. Truncating a file while the shell has it mapped can crash the shell.
Packages run from other paths keep the normal file reader.

To compare two host builds on the phone without connecting to the running
daemon or displaying a window, run each with the same installed package
and script. Sample `/proc/$pid/smaps_rollup` after startup and compare
`Pss`, `Pss_Anon` and `Pss_File` separately. The CPU renderer in this test
uses different frame buffers from the Wayland session.

```sh
out=$(mktemp -d) || exit 1
./f9900-omarchy --package "$HOME/.local/share/omarchy-pocket/omarchy-pocket.pkb" \
  --shot "$out" --script '5:shot 10:tap@170,135 36:shot 42:DOWN 68:shot 180:DOWN' &
pid=$!
sleep 2
grep -E '^Pss(_Anon|_File)?:' "/proc/$pid/smaps_rollup"
wait "$pid" && sha256sum "$out"/*.xrgb
rm -f "$out"/*.xrgb
rmdir "$out"
```

## Inside Phosh

`50-omarchy.conf` has the user's service manager start Phosh through `f9900/phosh/omarchy-phosh`, which adds three things:

- **The library** `omarchy-phosh.c`. Whatever opens Phosh's home (a swipe up, the last app closing) folds it again and brings Omarchy to the front. While Omarchy runs, Phosh's top bar lies in the lowest layer and keeps Omarchy's bar free above the apps; it comes up only for Notifications. In the lowest layer it takes no room from Phosh's home, which changes layers with every switch: resized each time, its wallpaper shone through the app for a moment. While Omarchy is in front, the bar at the bottom lies under it too, or a touch at the screen's edge would draw it over Omarchy. Over an app it is there to swipe up from, but shows no line and takes no room. The library follows the swipes on both bars itself. The compositor, phoc 0.47, reads freed memory when a finger leaves a bar fast without having dragged it, and one short, slanted swipe ended the whole session. While an app is in front, the library asks the compositor for the keys above and passes them to Omarchy's shell. It also opens apps for the menu, through Phosh's own launcher: an app started from outside may not bring its window to the front, so one already open would stay behind Omarchy.
- **The lock screen** `lockscreen.ui`, laid out as Omarchy's. It has every id and handler of Phosh 0.49's own, so the password check is Phosh's.
- **The colours** of the current theme (`daemon/phosh-style.ts`), which change with it. Notifications, the volume display, loading screens, prompts, the power menu, the phone's panel and the quick launcher (ALT + Space) wear them too; a `~/.config/fuzzel/fuzzel.ini` of your own is left alone.

A Phosh that cannot start is a phone without a lock. So the starter goes back to plain Phosh when a part is missing, or at the third start within a minute. With no Omarchy window for 20 seconds, Phosh's own home screen shows.

## What differs from the other devices

- **Display and input**: `host/src/window.rs`, `gpu_wayland.rs` and `f9900.rs` (feature `wayland`) replace KMS and evdev. The shell ticks at 60 Hz while something moves, 10 Hz after eight idle seconds, and 2 Hz while the screen is off. Behind an app it ticks at 10 Hz, for the bar.
- **Daemon**: `daemon/f9900.ts` reads sound through `pactl`, brightness from gnome-settings-daemon and the signal from ModemManager. `daemon/telephony` does calls and messages through ModemManager, and answers on D-Bus under the names of Calls and Chats, which Phosh and links ask for (`f9900/telephony` has the files that lead there). It also starts PulseAudio anew when the desktop has crashed: PulseAudio outlives the session bus but makes no new output without it, so the next call would leave the phone silent (`daemon/telephony/sound.ts`).
- **Menu**: `shell/src/phone-menu.ts` keeps the rows that work here. Omarchy's Install, Remove and Update need pacman, and its Hyprland settings need Hyprland.
- **Bar over apps**: `host/src/window/bar.rs`. An app covers Omarchy's window, so the host shows the top of its picture once more, in a layer above the apps. That bar is always there, under Omarchy's window while it is in front, and gets its picture before an app comes forward; so does Omarchy's window before it does. A switch shows no frame in between.
- **Apps on workspaces**: `host/src/window/apps.rs` follows the phone's windows, and `shell/src/phone-apps.ts` gives each app its workspace. The apps and terminals still open after a restart of Omarchy come back to theirs (`places.json` in the runtime directory).
- **Open apps**: `host/src/toplevels.rs` lists, focuses and closes the phone's windows (`f9900-omarchy --windows`).
- **Screenshot**: a picture of the whole screen, an app included, through `f9900-screencopy` where the phone has it (a tool of its own, not in this repository, that writes the screen as a PPM); without it, of Omarchy alone.
- **Commands**: `f9900/bin` and `daemon/f9900-cli.ts` stand in for Omarchy's scripts. Agent in the menu starts the first of pi, claude, codex and opencode that is installed, or the one `OMARCHY_AGENT` names.
- **Applets**: Weather, Hacker News, Maps and GitHub. X, Spotify and the Store need service code that is not public; YouTube and Podcasts need ffmpeg.
- **Not here**: the pinyin input method in terminals (the phone has no Rime data; Phone and Messages use the phone's own fcitx5) and voice input.

## Licences

`f9900/phosh/lockscreen.ui` is changed from the file of the same name in [Phosh 0.49.0](https://gitlab.gnome.org/World/Phosh/phosh) and stays under Phosh's licence, GPL-3.0-or-later; Phosh reads it as its own at run time. The build fetches the other parts that are not this repository's: Omarchy's packages and JetBrainsMono Nerd Font (`tools/omarchy-assets.ts`, by checksum), the fonts' own licences (`LICENSE-fonts.txt`, installed beside them) and Bun (checked against its release's sums).
