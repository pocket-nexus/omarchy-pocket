# Omarchy Pocket on the f9900

The f9900 is a phone with a 720 x 540 touch panel, a letter keyboard and Droidian. Omarchy Pocket is its default desktop: it starts with the session and fills the screen after the lock screen.

It runs **inside the phone's own desktop** (Phosh on phoc), as one full-screen window. Phosh keeps what a phone needs: calls, messages, mobile data, notifications, the lock screen, sleep. They appear over the shell. Nothing is installed as root, and no system file changes.

## Use

| Input | What it does |
|---|---|
| Phone key, tapped | the menu |
| Phone key, held with a letter | commands for windows and workspaces; Phone + K lists them |
| Tap on an empty workspace, or on the mark at the top left | the menu |
| Drag in a list | scrolls it |
| Swipe sideways | the next workspace |
| Back | up one level, or closes the panel |

Phosh's own edge swipes still work: up from the bottom edge shows the running apps.

To leave it, choose System > Phone Home Screen, or run one of these in a terminal or over ssh:

```sh
omarchy-pocket-session home   # the phone's home screen, until the next start
omarchy-pocket-session show   # back again; the Omarchy Pocket icon does the same
omarchy-pocket-session off    # it no longer starts by itself
omarchy-pocket-session on     # the default desktop again
```

## Build and install

```sh
bun tools/omarchy-assets.ts            # Omarchy's menu and themes
bun tools/f9900.ts libs <ssh-host>     # the phone's EGL and GLES, for the linker
bun tools/f9900.ts bun 1.4.5           # Bun for the phone
bun tools/f9900.ts build
bun tools/f9900.ts install <ssh-host>
bun tools/f9900.ts remove <ssh-host>   # takes everything off again
```

The build needs zig and cargo-zigbuild, ImageMagick and xz. `install` copies only the files that changed.

## What differs from the other devices

- **Display and input**: `host/src/window.rs`, `gpu_wayland.rs` and `f9900.rs` (feature `wayland`) replace KMS and evdev. The shell ticks at 60 Hz while something moves, 10 Hz after eight idle seconds, and 2 Hz while it is covered or the screen is off.
- **Daemon**: `daemon/f9900.ts` reads sound through `pactl`, brightness from gnome-settings-daemon and the signal from ModemManager (read only).
- **Menu**: `shell/src/phone-menu.ts` keeps the rows that work here. Omarchy's Install, Remove and Update need pacman, and its Hyprland settings need Hyprland.
- **Commands**: `f9900/bin` and `daemon/f9900-cli.ts` stand in for Omarchy's scripts.
- **Applets**: Weather, Hacker News, Maps and GitHub. X, Spotify and the Store need service code that is not public; YouTube and Podcasts need ffmpeg.
- **Not here**: the pinyin input method (the phone has no Rime data) and voice input.
