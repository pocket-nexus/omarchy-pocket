//! The f9900's window: one full-screen xdg-shell toplevel in the phone's own
//! desktop (Phosh on phoc), drawn by gpu_wayland.rs. Phosh goes on beneath:
//! its lock screen, calls and notifications come over this window, and an app
//! opened from the shell takes the front, under the shell's bar (window/bar.rs),
//! until it closes or the bar is touched. phoc ends a
//! window's full screen when another takes the focus, so the window asks for
//! it again whenever it is the active one. It keeps its place and size all the
//! while (`set_min_size`), and what is brought to the front has its picture
//! first (`bring`): a switch shows nothing in between.
//!
//! The run loop's clock is here too (`Window::next`): it waits for the
//! display to take the last frame, for input, or for the next tick's time,
//! whichever the rate (f9900.rs) calls for.
mod apps;
mod bar;

use crate::f9900::{Pace, Rate, SharedSeat};
use apps::Apps;
use bar::Bar;
use std::{
    cell::RefCell,
    ffi::c_void,
    io,
    os::fd::AsRawFd,
    rc::Rc,
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use wayland_client::{
    delegate_noop,
    globals::{registry_queue_init, GlobalListContents},
    protocol::{
        wl_callback::{self, WlCallback},
        wl_compositor::WlCompositor,
        wl_keyboard::{self, WlKeyboard},
        wl_pointer::{self, WlPointer},
        wl_registry::{self, WlRegistry},
        wl_seat::{self, WlSeat},
        wl_surface::WlSurface,
        wl_touch::{self, WlTouch},
    },
    Connection, Dispatch, EventQueue, Proxy, QueueHandle, WEnum,
};
use wayland_protocols_wlr::foreign_toplevel::v1::client::zwlr_foreign_toplevel_manager_v1::ZwlrForeignToplevelManagerV1;
use wayland_protocols::xdg::shell::client::{
    xdg_surface::{self, XdgSurface},
    xdg_toplevel::{self, XdgToplevel},
    xdg_wm_base::{self, XdgWmBase},
};

/// The desktop entry's name (f9900/dev.omarchy.pocket.desktop): Phosh raises
/// the window of that name when its icon is tapped.
pub const APP_ID: &str = "dev.omarchy.pocket";
/// The mouse button as a finger.
const POINTER: i32 = -1;
/// No frame taken for this long: the screen is off, or something covers the window.
const UNSEEN: Duration = Duration::from_millis(300);
/// How long the shell has to say what a touch on its bar over an app does.
const ANSWER: Duration = Duration::from_millis(400);

/// Room for the GPU driver's own thread variables. The phone's EGL and GLES
/// are Android's, run by libhybris, and Android's C library keeps a few words
/// (the current GL dispatch table among them) at fixed places right after the
/// thread pointer. A program's thread-local variables start there too on
/// aarch64 Linux: the driver wrote over Rust's list of thread spawn hooks, and
/// the next thread to start jumped into it. A block of this alignment starts
/// 256 bytes on, past all of them (tools/f9900.ts checks the built program).
#[repr(align(256))]
struct Clear(#[allow(dead_code)] std::cell::Cell<u8>);
thread_local! {
    static CLEAR: Clear = const { Clear(std::cell::Cell::new(0)) };
}

struct Events {
    open: bool,
    configured: bool,
    /// the last configure's states
    active: bool,
    fullscreen: bool,
    suspended: bool,
    toplevel: Option<XdgToplevel>,
    /// when the frame the compositor still holds was given to it
    given: Option<Instant>,
    /// something came in: a tick is due whatever the rate
    woken: bool,
    keyboard: Option<WlKeyboard>,
    pointer: Option<WlPointer>,
    pointer_at: [f32; 2],
    touch: Option<WlTouch>,
    density: f64,
    seat: SharedSeat,
    bar: bar::State,
    apps: Apps,
    /// the surface the mouse is over
    pointer_on: Option<WlSurface>,
}

impl Events {
    fn point(&self, x: f64, y: f64) -> [f32; 2] {
        [(x / self.density) as f32, (y / self.density) as f32]
    }
}

/// What the run loop does next.
pub struct Turn {
    /// the compositor takes a frame now
    pub present: bool,
    /// the window was not seen until now: whatever it shows is old
    pub again: bool,
    /// the bar over an app takes a picture now
    pub bar: bool,
    /// that bar has just come up: it has no picture yet
    pub bar_new: bool,
}

/// What a window about to come to the front needs drawn before.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Raising {
    /// the shell's: the whole frame
    Shell,
    /// an app's: the bar over it
    App,
}

pub struct Window {
    connection: Connection,
    queue: EventQueue<Events>,
    events: Events,
    surface: WlSurface,
    wl_seat: WlSeat,
    bar: Option<Bar>,
    /// asked to the front: an app's number, or 0
    raising: Option<u32>,
    pace: Pace,
    hidden: bool,
    /// OMARCHY_POCKET_AWAKE=1: full rate with the screen off too, to test and measure over ssh
    awake: bool,
}

pub type SharedWindow = Rc<RefCell<Window>>;

impl Window {
    /// Opens the window and waits for the compositor to place it.
    pub fn open(density: u32, [width, height]: [u32; 2], hz: u32, seat: SharedSeat) -> io::Result<Self> {
        // used, or the compiler leaves it out
        CLEAR.with(|room| std::hint::black_box(room as *const Clear));
        let failed = |what: &str, e: &dyn std::fmt::Display| io::Error::other(format!("{what}: {e}"));
        let connection = Connection::connect_to_env().map_err(|e| failed("the phone's display", &e))?;
        let (globals, mut queue) = registry_queue_init::<Events>(&connection).map_err(|e| failed("the phone's display", &e))?;
        let qh = queue.handle();
        let compositor: WlCompositor = globals.bind(&qh, 4..=6, ()).map_err(|e| failed("wl_compositor", &e))?;
        // 6 says when the window is covered (suspended)
        let shell: XdgWmBase = globals.bind(&qh, 1..=6, ()).map_err(|e| failed("xdg_wm_base", &e))?;
        let wl_seat: WlSeat = globals.bind(&qh, 1..=7, ()).map_err(|e| failed("wl_seat", &e))?;
        // the phone's other windows; without it the shell knows of none
        let _ = globals.bind::<ZwlrForeignToplevelManagerV1, _, _>(&qh, 1..=3, ());
        let surface = compositor.create_surface(&qh, ());
        let xdg = shell.get_xdg_surface(&surface, &qh, ());
        let toplevel = xdg.get_toplevel(&qh, ());
        toplevel.set_app_id(APP_ID.into());
        toplevel.set_title("Omarchy Pocket".into());
        toplevel.set_fullscreen(None);
        // Behind an app phoc gives it the room under the bar, and moves it there
        // and back with its next frame: the old picture showed out of place. A
        // window that takes no less than the screen stays where it is.
        toplevel.set_min_size(width as i32, height as i32);
        surface.commit();
        let mut events = Events {
            open: true,
            configured: false,
            active: false,
            fullscreen: true,
            suspended: false,
            toplevel: Some(toplevel),
            given: None,
            woken: false,
            keyboard: None,
            pointer: None,
            pointer_at: [0.0; 2],
            touch: None,
            density: f64::from(density),
            seat,
            bar: Default::default(),
            apps: Default::default(),
            pointer_on: None,
        };
        let bar = Bar::new(&globals, &qh, compositor, [width, bar::HEIGHT * density])?;
        while !events.configured {
            queue.blocking_dispatch(&mut events).map_err(|e| failed("the phone's display", &e))?;
        }
        Ok(Self { connection, queue, events, surface, wl_seat, bar, raising: None, pace: Pace::new(hz, Instant::now()), hidden: false, awake: std::env::var_os("OMARCHY_POCKET_AWAKE").is_some() })
    }

    /// libwayland's `wl_display`, for EGL.
    pub fn display(&self) -> *mut c_void {
        self.connection.backend().display_ptr().cast()
    }

    pub fn surface(&self) -> &WlSurface {
        &self.surface
    }

    pub fn is_open(&self) -> bool {
        self.events.open
    }

    /// Asks to be told when the display took the frame about to be swapped.
    pub fn give(&mut self) {
        if self.awake {
            return;
        }
        self.surface.frame(&self.queue.handle(), ());
        self.events.given = Some(Instant::now());
    }

    /// The size of the bar's picture: the top of the shell's frame.
    pub fn bar_size(&self) -> [u32; 2] {
        self.bar.as_ref().map_or([0; 2], Bar::size)
    }

    /// Shows the bar's picture over the app in front.
    pub fn draw_bar(&mut self, pixels: &[u8]) -> io::Result<()> {
        self.bar.as_mut().map_or(Ok(()), |bar| bar.draw(pixels, &mut self.events.bar, &self.queue.handle()))
    }

    /// Whether the bar takes a picture now, and whether it has none yet.
    fn bar_due(&mut self) -> (bool, bool) {
        // phoc calls every window of a phone active: only full screen tells
        let covered = self.events.configured && !self.events.fullscreen;
        let Some(bar) = &mut self.bar else { return (false, false) };
        if self.events.configured {
            bar.show(&mut self.events.bar, &self.queue.handle());
        }
        let due = bar.due(&self.events.bar, covered);
        // the shell says what a touch on the bar brings to the front; should it not, itself
        if covered && self.events.bar.touched.is_some_and(|at| at.elapsed() >= ANSWER) {
            self.raise(0);
        }
        due
    }

    /// Brings one of the phone's apps to the front, or the shell (0), once this
    /// tick's picture of it is given (`raising`, `bring`).
    pub fn raise(&mut self, id: u32) {
        self.events.bar.touched = None;
        self.raising = Some(id);
    }

    /// What is asked to the front, and whether its picture can be given now.
    pub fn raising(&self) -> Option<(Raising, bool)> {
        self.raising.map(|id| match id {
            0 => (Raising::Shell, true),
            _ => (Raising::App, self.bar.as_ref().is_some_and(|bar| bar.ready(&self.events.bar))),
        })
    }

    /// Asks the desktop for what `raise` named: after its picture on the same
    /// connection, so the desktop has that first.
    pub fn bring(&mut self) {
        let Some(id) = self.raising.take() else { return };
        self.events.apps.raise(id, &self.wl_seat);
        // the whole screen too, also where the window had the focus all along
        if let (0, false, Some(toplevel)) = (id, self.events.fullscreen, &self.events.toplevel) {
            toplevel.set_fullscreen(None);
        }
    }

    /// Closes the window of the phone's app in front.
    pub fn close_front(&mut self) {
        self.events.bar.touched = None;
        self.events.apps.close_front();
    }

    /// What changed about the phone's apps, as a line for the shell (window/apps.rs).
    pub fn news(&mut self) -> Option<String> {
        self.events.apps.news()
    }

    /// The shell drew something new, or its daemon had something to say.
    pub fn wake(&mut self) {
        self.pace.wake(Instant::now());
    }

    fn unseen(&self, now: Instant) -> bool {
        if self.awake {
            return false;
        }
        self.events.suspended || self.events.given.is_some_and(|given| now.saturating_duration_since(given) >= UNSEEN)
    }

    /// Waits for the next tick. Returns early for a signal (`stop`), a closed
    /// window or a lost compositor.
    pub fn next(&mut self, stop: &AtomicBool) -> io::Result<Turn> {
        loop {
            self.pump(Duration::ZERO)?;
            let now = Instant::now();
            if self.events.seat.borrow().busy() {
                self.pace.wake(now);
            }
            let hidden = self.unseen(now);
            // the window is covered: a finger on the bar is followed at the full
            // rate, and the bar alone, while it is seen, keeps its clock right
            let covered = hidden && !self.events.seat.borrow().busy();
            let rate = match &self.bar {
                Some(bar) if covered && bar.seen(&self.events.bar, now) => Rate::Idle,
                _ => self.pace.rate(covered, now),
            };
            let mut wait = self.pace.wait(rate, now);
            if std::mem::take(&mut self.events.woken) {
                // input: the next full-rate tick, not the slow one
                self.pace.wake(now);
                self.events.woken = !hidden && self.pace.wait(Rate::Full, now) > Duration::ZERO;
                wait = wait.min(self.pace.wait(Rate::Full, now));
            }
            // the display still holds the last frame: a tick more, then on without it
            if let (false, Some(given)) = (hidden, self.events.given) {
                wait = wait.max((given + 2 * self.pace.period()).saturating_duration_since(now));
            }
            if wait.is_zero() || stop.load(Ordering::Relaxed) || !self.events.open {
                self.pace.tick(now);
                let again = self.hidden && !hidden;
                self.hidden = hidden;
                let (bar, bar_new) = self.bar_due();
                return Ok(Turn { present: !hidden && self.events.given.is_none(), again, bar, bar_new });
            }
            self.pump(wait)?;
        }
    }

    /// Sends requests, then handles the events that arrive within `timeout`.
    fn pump(&mut self, timeout: Duration) -> io::Result<()> {
        let lost = |e: &dyn std::fmt::Display| io::Error::other(format!("the phone's display went away: {e}"));
        self.queue.dispatch_pending(&mut self.events).map_err(|e| lost(&e))?;
        self.queue.flush().map_err(|e| lost(&e))?;
        if let Some(guard) = self.queue.prepare_read() {
            let mut fd = libc::pollfd { fd: guard.connection_fd().as_raw_fd(), events: libc::POLLIN, revents: 0 };
            let limit = libc::timespec { tv_sec: timeout.as_secs() as libc::time_t, tv_nsec: timeout.subsec_nanos() as _ };
            // SAFETY: `fd` and `limit` outlive the call.
            let ready = unsafe { libc::ppoll(&mut fd, 1, &limit, std::ptr::null()) };
            if ready > 0 {
                guard.read().map_err(|e| lost(&e))?;
            } else if ready < 0 {
                let error = io::Error::last_os_error();
                if error.kind() != io::ErrorKind::Interrupted {
                    return Err(error);
                }
            }
        }
        self.queue.dispatch_pending(&mut self.events).map_err(|e| lost(&e))?;
        Ok(())
    }
}

impl Dispatch<WlRegistry, GlobalListContents> for Events {
    fn event(_: &mut Self, _: &WlRegistry, _: wl_registry::Event, _: &GlobalListContents, _: &Connection, _: &QueueHandle<Self>) {}
}
delegate_noop!(Events: WlCompositor);
delegate_noop!(Events: ignore WlSurface);

impl Dispatch<WlCallback, ()> for Events {
    fn event(state: &mut Self, _: &WlCallback, event: wl_callback::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
        if let wl_callback::Event::Done { .. } = event {
            state.given = None;
        }
    }
}

impl Dispatch<XdgWmBase, ()> for Events {
    fn event(_: &mut Self, shell: &XdgWmBase, event: xdg_wm_base::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
        if let xdg_wm_base::Event::Ping { serial } = event {
            shell.pong(serial);
        }
    }
}

impl Dispatch<XdgSurface, ()> for Events {
    fn event(state: &mut Self, surface: &XdgSurface, event: xdg_surface::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
        if let xdg_surface::Event::Configure { serial } = event {
            surface.ack_configure(serial);
            // in front again after another app: the whole screen again
            if state.configured && state.active && !state.fullscreen {
                if let Some(toplevel) = &state.toplevel {
                    toplevel.set_fullscreen(None);
                }
            }
            state.configured = true;
            state.woken = true;
        }
    }
}

impl Dispatch<XdgToplevel, ()> for Events {
    fn event(state: &mut Self, _: &XdgToplevel, event: xdg_toplevel::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
        match event {
            xdg_toplevel::Event::Configure { width, height, states } => {
                // an array of native u32s
                let has = |wanted: xdg_toplevel::State| states.chunks_exact(4).any(|s| u32::from_ne_bytes([s[0], s[1], s[2], s[3]]) == wanted as u32);
                state.active = has(xdg_toplevel::State::Activated);
                let fullscreen = has(xdg_toplevel::State::Fullscreen);
                if fullscreen != state.fullscreen {
                    eprintln!("omarchy-pocket: window {width}x{height}, {}", if fullscreen { "full screen" } else { "another window is in front" });
                }
                state.fullscreen = fullscreen;
                state.suspended = has(xdg_toplevel::State::Suspended);
            }
            xdg_toplevel::Event::Close => state.open = false,
            _ => {}
        }
    }
}

impl Dispatch<WlSeat, ()> for Events {
    fn event(state: &mut Self, seat: &WlSeat, event: wl_seat::Event, _: &(), _: &Connection, qh: &QueueHandle<Self>) {
        let wl_seat::Event::Capabilities { capabilities: WEnum::Value(has) } = event else { return };
        if has.contains(wl_seat::Capability::Keyboard) {
            state.keyboard.get_or_insert_with(|| seat.get_keyboard(qh, ()));
        } else if state.keyboard.take().is_some() {
            state.seat.borrow_mut().release_keys();
        }
        if has.contains(wl_seat::Capability::Pointer) {
            state.pointer.get_or_insert_with(|| seat.get_pointer(qh, ()));
        } else if state.pointer.take().is_some() {
            state.seat.borrow_mut().touch_up(POINTER);
        }
        if has.contains(wl_seat::Capability::Touch) {
            state.touch.get_or_insert_with(|| seat.get_touch(qh, ()));
        } else if state.touch.take().is_some() {
            state.seat.borrow_mut().touch_cancel();
        }
    }
}

impl Dispatch<WlKeyboard, ()> for Events {
    fn event(state: &mut Self, keyboard: &WlKeyboard, event: wl_keyboard::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
        if state.keyboard.as_ref().map(Proxy::id) != Some(keyboard.id()) {
            return;
        }
        let mut seat = state.seat.borrow_mut();
        match event {
            wl_keyboard::Event::Key { key, state: WEnum::Value(pressed), .. } => match pressed {
                wl_keyboard::KeyState::Pressed => seat.key(key, true, Instant::now()),
                wl_keyboard::KeyState::Released => seat.key(key, false, Instant::now()),
                _ => return,
            },
            wl_keyboard::Event::RepeatInfo { rate, delay } => return seat.repeat_info(rate, delay),
            wl_keyboard::Event::Leave { .. } => seat.release_keys(),
            // the phone is unlocked, or another app has gone. The compositor drops
            // the wish of a window without the focus, as every one is under the lock
            wl_keyboard::Event::Enter { keys, .. } => {
                // an array of native u32s
                seat.enter(keys.chunks_exact(4).map(|k| u32::from_ne_bytes([k[0], k[1], k[2], k[3]])));
                if let (true, false, Some(toplevel)) = (state.configured, state.fullscreen, &state.toplevel) {
                    toplevel.set_fullscreen(None);
                }
            }
            _ => return,
        }
        state.woken = true;
    }
}

/// A mouse, when one is paired: its left button is a finger.
impl Dispatch<WlPointer, ()> for Events {
    fn event(state: &mut Self, _: &WlPointer, event: wl_pointer::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
        match event {
            wl_pointer::Event::Enter { surface_x, surface_y, .. } | wl_pointer::Event::Motion { surface_x, surface_y, .. } => {
                if let wl_pointer::Event::Enter { surface, .. } = event {
                    state.pointer_on = Some(surface);
                }
                state.pointer_at = state.point(surface_x, surface_y);
                state.seat.borrow_mut().touch_move(POINTER, state.pointer_at);
            }
            wl_pointer::Event::Leave { .. } => state.seat.borrow_mut().touch_up(POINTER),
            // BTN_LEFT
            wl_pointer::Event::Button { button: 0x110, state: WEnum::Value(pressed), .. } => {
                let mut seat = state.seat.borrow_mut();
                if pressed == wl_pointer::ButtonState::Pressed {
                    seat.touch_down(POINTER, state.pointer_at);
                    if let Some(on) = &state.pointer_on {
                        state.bar.down(on, POINTER);
                    }
                } else {
                    seat.touch_up(POINTER);
                    state.bar.up(POINTER);
                }
                state.woken = true;
            }
            _ => {}
        }
    }
}

impl Dispatch<WlTouch, ()> for Events {
    fn event(state: &mut Self, _: &WlTouch, event: wl_touch::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
        let mut seat = state.seat.borrow_mut();
        match event {
            wl_touch::Event::Down { id, x, y, surface, .. } => {
                seat.touch_down(id, [(x / state.density) as f32, (y / state.density) as f32]);
                state.bar.down(&surface, id);
            }
            wl_touch::Event::Motion { id, x, y, .. } => seat.touch_move(id, [(x / state.density) as f32, (y / state.density) as f32]),
            wl_touch::Event::Up { id, .. } => {
                seat.touch_up(id);
                state.bar.up(id);
            }
            wl_touch::Event::Cancel => {
                seat.touch_cancel();
                state.bar.cancel();
            }
            _ => return,
        }
        state.woken = true;
    }
}
