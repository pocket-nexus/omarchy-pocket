//! Omarchy's bar over the phone's own apps. The top of the shell's frame is
//! shown a second time, on a layer-shell surface above the app in front: the
//! same picture at the same place, so a finger on it is a finger on the
//! shell's bar. The surface is always there, under the shell's own window while
//! that is in front (a full-screen window covers its layer), so an app never
//! shows without it. The shell then brings itself to the front, with whatever
//! the bar opened, or another workspace's app. Phosh's own bar lies out of
//! sight under the apps, which start below this one (f9900/phosh/omarchy-phosh.c).
use super::Events;
use std::{fs::File, io, os::fd::{AsFd, FromRawFd}, os::unix::fs::FileExt, time::{Duration, Instant}};
use wayland_client::{
    delegate_noop,
    globals::GlobalList,
    protocol::{wl_buffer::{self, WlBuffer}, wl_callback::{self, WlCallback}, wl_compositor::WlCompositor, wl_shm::{self, WlShm}, wl_shm_pool::WlShmPool, wl_surface::WlSurface},
    Connection, Dispatch, QueueHandle,
};
use wayland_protocols_wlr::layer_shell::v1::client::{
    zwlr_layer_shell_v1::{Layer, ZwlrLayerShellV1 as LayerShell},
    zwlr_layer_surface_v1::{self as layer_surface, Anchor, ZwlrLayerSurfaceV1 as LayerSurface},
};

/// The bar's height in points: BAR_H in shell/src/screen.ts, and in pixels
/// BAR in f9900/phosh/omarchy-phosh.c.
pub const HEIGHT: u32 = 26;

/// How often the bar takes a new picture while the shell's window covers it:
/// an app that opens by itself comes under one no older than this.
const COVERED: Duration = Duration::from_millis(300);

/// What the compositor and the fingers said about the bar.
#[derive(Default)]
pub struct State {
    pub surface: Option<WlSurface>,
    configured: bool,
    /// the display it was on went
    closed: bool,
    /// the compositor reads this buffer
    busy: [bool; 2],
    /// when a picture was given that the display has not shown yet
    given: Option<Instant>,
    /// the finger that went down on the bar
    finger: Option<i32>,
    /// when it was lifted, until the shell says what is to come to the front
    pub touched: Option<Instant>,
}

impl State {
    pub fn down(&mut self, on: &WlSurface, finger: i32) {
        if self.surface.as_ref() == Some(on) {
            self.finger = Some(finger);
        }
    }
    pub fn up(&mut self, finger: i32) {
        if self.finger == Some(finger) {
            self.finger = None;
            self.touched = Some(Instant::now());
        }
    }
    pub fn cancel(&mut self) {
        self.finger = None;
    }
}

pub struct Bar {
    compositor: WlCompositor,
    shell: LayerShell,
    size: [u32; 2],
    memory: File,
    buffers: [WlBuffer; 2],
    shown: Option<(WlSurface, LayerSurface)>,
    /// when it last took a picture, since it came up
    drawn: Option<Instant>,
    row: Vec<u8>,
}

impl Bar {
    /// `None` where the desktop has no layer shell.
    pub(super) fn new(globals: &GlobalList, qh: &QueueHandle<Events>, compositor: WlCompositor, size: [u32; 2]) -> io::Result<Option<Self>> {
        let (Ok(shell), Ok(shm)) = (globals.bind::<LayerShell, _, _>(qh, 1..=4, ()), globals.bind::<WlShm, _, _>(qh, 1..=1, ())) else { return Ok(None) };
        let bytes = size[0] * size[1] * 4;
        // SAFETY: a new descriptor, owned by the file from here on.
        let memory = unsafe {
            let fd = libc::memfd_create(c"omarchy-bar".as_ptr(), libc::MFD_CLOEXEC);
            if fd < 0 {
                return Err(io::Error::last_os_error());
            }
            File::from_raw_fd(fd)
        };
        memory.set_len(u64::from(bytes) * 2)?;
        let pool = shm.create_pool(memory.as_fd(), bytes as i32 * 2, qh, ());
        let buffers = [0, 1].map(|i| pool.create_buffer(bytes as i32 * i as i32, size[0] as i32, size[1] as i32, size[0] as i32 * 4, wl_shm::Format::Xrgb8888, qh, i));
        pool.destroy();
        Ok(Some(Self { compositor, shell, size, memory, buffers, shown: None, drawn: None, row: Vec::new() }))
    }

    /// Puts the bar up, if it is not.
    pub(super) fn show(&mut self, state: &mut State, qh: &QueueHandle<Events>) {
        if std::mem::take(&mut state.closed) {
            if let Some((surface, layer)) = self.shown.take() {
                layer.destroy();
                surface.destroy();
                (state.surface, state.configured, state.given) = (None, false, None);
                state.cancel();
            }
        }
        if self.shown.is_some() {
            return;
        }
        let surface = self.compositor.create_surface(qh, ());
        let layer = self.shell.get_layer_surface(&surface, None, Layer::Top, "omarchy bar".into(), qh, ());
        // Not anchored to the right edge too: at the edge of a layer surface that
        // spans the screen phoc keeps a touch from the full-screen window.
        layer.set_size(self.size[0], self.size[1]);
        layer.set_anchor(Anchor::Top | Anchor::Left);
        // the screen's own top edge, whatever else keeps room there
        layer.set_exclusive_zone(-1);
        surface.commit();
        (state.surface, state.configured) = (Some(surface.clone()), false);
        self.shown = Some((surface, layer));
        self.drawn = None;
    }

    /// Whether the bar can take a picture.
    pub(super) fn ready(&self, state: &State) -> bool {
        self.shown.is_some() && state.configured && state.busy.contains(&false)
    }

    /// Whether the bar takes a picture now, and whether it still has none.
    /// `seen`: over an app, not under the shell's window.
    pub(super) fn due(&self, state: &State, seen: bool) -> (bool, bool) {
        let soon = !seen && self.drawn.is_some_and(|at| at.elapsed() < COVERED);
        (self.ready(state) && state.given.is_none() && !soon, self.shown.is_some() && state.configured && self.drawn.is_none())
    }

    /// The bar is up and the display shows it: not so with the screen off.
    pub(super) fn seen(&self, state: &State, now: Instant) -> bool {
        self.shown.is_some() && state.given.is_none_or(|given| now.saturating_duration_since(given) < super::UNSEEN)
    }

    pub fn size(&self) -> [u32; 2] {
        self.size
    }

    /// Shows a picture as GL reads it: RGBA, the bottom row first.
    pub(super) fn draw(&mut self, pixels: &[u8], state: &mut State, qh: &QueueHandle<Events>) -> io::Result<()> {
        let (Some((surface, _)), Some(free)) = (&self.shown, state.busy.iter().position(|busy| !busy)) else { return Ok(()) };
        let pitch = self.size[0] as usize * 4;
        self.row.clear();
        for row in pixels.chunks_exact(pitch).rev() {
            self.row.extend(row.chunks_exact(4).flat_map(|p| [p[2], p[1], p[0], 0xff]));
        }
        self.memory.write_all_at(&self.row, (free * self.row.len()) as u64)?;
        surface.attach(Some(&self.buffers[free]), 0, 0);
        surface.damage(0, 0, i32::MAX, i32::MAX);
        surface.frame(qh, Shown);
        surface.commit();
        state.busy[free] = true;
        state.given = Some(Instant::now());
        self.drawn = Some(Instant::now());
        Ok(())
    }
}

/// Marks the bar's frame callbacks, beside the window's.
struct Shown;

impl Dispatch<WlCallback, Shown> for Events {
    fn event(state: &mut Self, _: &WlCallback, event: wl_callback::Event, _: &Shown, _: &Connection, _: &QueueHandle<Self>) {
        if let wl_callback::Event::Done { .. } = event {
            // after a while of not being seen the shell is behind the clock
            state.woken |= state.bar.given.take().is_some_and(|given| given.elapsed() >= super::UNSEEN);
        }
    }
}

delegate_noop!(Events: LayerShell);
delegate_noop!(Events: ignore WlShm);
delegate_noop!(Events: WlShmPool);

impl Dispatch<WlBuffer, usize> for Events {
    fn event(state: &mut Self, _: &WlBuffer, event: wl_buffer::Event, index: &usize, _: &Connection, _: &QueueHandle<Self>) {
        if let wl_buffer::Event::Release = event {
            state.bar.busy[*index] = false;
        }
    }
}

impl Dispatch<LayerSurface, ()> for Events {
    fn event(state: &mut Self, layer: &LayerSurface, event: layer_surface::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
        match event {
            layer_surface::Event::Configure { serial, .. } => {
                layer.ack_configure(serial);
                state.bar.configured = true;
                state.woken = true;
            }
            layer_surface::Event::Closed => state.bar.closed = true,
            _ => {}
        }
    }
}
