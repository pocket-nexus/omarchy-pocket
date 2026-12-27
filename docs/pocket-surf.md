# Pocket Surf & Pocket App Contract v3 (Wayland-free)

Omarchy Pocket draws its entire shell and windowed applets directly through PocketJS on GBM/EGL/GLES (or Android's native GL surface), with no Wayland compositor, Xwayland, or system WebView on the device ([omarchy-pocket.md](omarchy-pocket.md), [hyprland-on-libmali.md](hyprland-on-libmali.md)). **[pocket-nexus/pocket-surf](https://github.com/pocket-nexus/pocket-surf)** brings a full modern Ladybird web browser—including OAuth / Passkey `webSignIn(url)` flows—and full-stack containerized backend services to Omarchy Pocket while keeping that zero-Wayland footprint.

## Components in this repository

| Path | Role |
|---|---|
| [`crates/pocket-pdl2/`](../crates/pocket-pdl2/) | Pure-Rust `surface.display_list.v2` (`PDLB-2`) binary decoder, `VisualContextTree` 0-RTT scroll & pinch-zoom compositor, `tiny-skia` + `ttf-parser` vector glyph/SVG rasterizer (`RGBA8888` & `RGB565`), and C-ABI `cdylib` (`pdl2_player_*`) |
| [`daemon/fullstack-v3.ts`](../daemon/fullstack-v3.ts) | `Pocket App Contract v3` (`"pocket": 3`) manifest validator, Wayland-free daemonless OCI command planner (`bwrap` / `proot` / `posix-rootfs`), and memory-aware `decideServicePlacement` scheduler |
| [`daemon/fullstack-v3.test.ts`](../daemon/fullstack-v3.test.ts) | Unit tests covering v3 schema/ACL enforcement, Wayland-free `bwrap` & `proot` plans, `HTTPS_PROXY` forwarding, and placement across 12 GB AYN Thor vs 953 MB RG DS Plus |

## `PDL-2`: DisplayList streaming instead of Wayland or H.264

Rather than running a Wayland server or streaming lossy video frames, Pocket Surf exports Ladybird's post-layout **`RecordedDisplayList`** (128-bit content-addressed `ChunkId` draw lists), **`VisualContextTree`** (`Viewport`, `Scroll`, `Sticky`, `Transform`, `AnchorShift`, `Clip`, and `Effect` nodes), decoded `RGBA8888` image tiles, and semantic DOM hit regions as compact `PDLB-2` packets (magic `0x324c4450`).

`crates/pocket-pdl2` retains cached `ChunkId` chunks across frame revisions and rasterizes vector paths, rounded border rings, and TrueType/OpenType glyph outlines directly into the host surface buffer:

- **0-RTT scrolling and pinch-zoom:** `pdl2_player_set_scroll_y`, `pdl2_player_scroll_at`, and `pdl2_player_set_zoom` update `VisualContextTree` scroll offsets and zoom transforms locally on the device without waiting on a round-trip to Ladybird.
- **Scroll- and zoom-aware hit testing:** `pdl2_player_hit_test_dom_id` resolves pointer/touch coordinates against retained `PDLHitRegion` bounds so links, inputs, and floating IME bars stay interactive during async scroll.

## Pocket App Contract v3 (`"pocket": 3`)

`daemon/fullstack-v3.ts` extends `pocket.app.json` (`"pocket": 2`, [applets.md](applets.md)) with an optional `service` (`version: 2`) section routed under `https://companion.pocket/<service>/*` and gated by each caller's `applet.services` allowlist:

| Tier | `service.runtime` | Sandbox & bindings | Publisher policy |
|---|---|---|---|
| Tier 1 | `"worker"` | Shared multi-tenant Cloudflare `workerd` V8 isolate with D1-compatible `sqlite`, `kv`, `blobs`, and outbound firewall locked to `applet.hosts` | Open to third-party store keys |
| Tier 2 | `"wasi"` | Sandboxed `.wasm` WASI service with scoped `kv`/`blobs` and low memory footprint (< 32 MiB) | Open to third-party store keys |
| Tier 3 | `"oci"` | Daemonless OCI rootfs container (`ladybird-hub`, native headless engines) with optional `pdl2` binary surface streams (`surface.display_list.v2`) | Official key (`dev.pocket-nexus.*`, `org.omarchy.*`) or explicit owner consent |

## Daemonless Wayland-free OCI drivers & memory-aware placement

`buildOciDriverCommandPlan` launches Tier 3 OCI rootfs bundles without `dockerd`, `containerd`, Wayland, or X11:

- **Linux bare-metal (`bwrap`):** Used on Arch Linux ARM devices (RG DS Plus, ClockworkPi uConsole). Isolates mount, PID, and IPC namespaces (`--unshare-pid --unshare-ipc`), adds `--unshare-net` when `service.net === "isolated"`, mounts the rootfs read-only, and binds `/data` (`0700`) plus `/run/pocket` Unix sockets.
- **Android handhelds (`proot`):** Used inside the Android Linux userland (`OMARCHY_POCKET_PLATFORM=android` on AYN Thor and Retroid Pocket Duo Lite), binding `/data` and `/run/pocket` without root or kernel namespaces.
- **macOS Pocket Hub (`posix-rootfs`):** Runs unpacked rootfs binaries on a paired Mac `pocket-hub`.
- **Environment hygiene:** `WAYLAND_DISPLAY` and `DISPLAY` are unconditionally deleted from container environments; `HTTPS_PROXY` and related proxy/TLS variables from `omarchy-pocketd` are forwarded only when `net !== "isolated"`.

`decideServicePlacement` schedules each service transparently based on the device's available memory (`service.resources.minMemoryMb`, defaulting to `512` MiB for `"oci"`):

- **12 GB AYN Thor (`availableMemoryMb >= 512`):** Places `pocket-surf` (`"local"`) on the handheld itself, streaming `PDL-2` frames over a local Unix socket (`unix-frame`).
- **953 MB RG DS Plus (`availableMemoryMb < 512` with paired `pocket-hub`):** Automatically offloads `pocket-surf` (`"hub"`) to the paired `pocket-hub` and streams `PDL-2` frames over `PBST-1` loss-resilient 1200-byte MTU datagrams—requiring zero changes to the applet package.

## Verification

```sh
cargo test --manifest-path crates/pocket-pdl2/Cargo.toml
bun test daemon/fullstack-v3.test.ts
```
