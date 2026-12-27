//! Pocket apps in the shell's windows. A PocketJS package the shell opens
//! (`omarchyBridge.openApp(path)`) runs in a Runtime and realm of its own
//! beside the shell's, on the same profile, and draws its displays into
//! textures on the GPU (compositor.rs); the shell's window shows them by
//! a core texture handle bound to each. The shell decides everything else:
//! which window an app has, whether it is on the current workspace
//! (`showApp`, an app off screen is not advanced), and what input it gets
//! (`appInput`: the buttons the window manager does not take, and contacts
//! on the app's touch surface, which the deck shows).
//!
//! Requests from the shell's realm are queued and carried out after the
//! shell's guest turn, so an app never boots inside the shell's script. The
//! outcome reaches the shell as a bridge line:
//! `{"event":"app","id":1,"textures":[12,13]}` or `{"event":"app","id":1,"error":"..."}`,
//! and `{"event":"appExit","id":1,"error":"..."}` when a running app fails.
//!
//! An app's network is its worker domain (pocket-linux-worker): the worker's
//! http node hands requests to net.rs, which omarchy-pocketd performs (HTTP
//! and the companion's services). Its realm has `globalThis.media` (media.rs):
//! the playback plane fed by a companion media stream.
//!
//! Typing: the shell's keyboard on the deck types into an app as a hardware
//! keyboard does (`appText`): text events go into the app's next input frame
//! (`input.text`), where the framework's open keyboard session takes them,
//! the IME's commits included. The app says when a field's session opens
//! and closes through `ui.textSession(open)` (framework osk-controller.ts),
//! which reaches the shell as `{"event":"app","id":N,"typing":true}`, so
//! the deck shows the keyboard while it is open.
//!
//! The shell sizes an app's touch surface to the tile its window has
//! (`openApp(path, w, h)`, `resizeApp`): the host gives the surface's texture
//! the new size, the Runtime takes it (`resize_auxiliary`), and the app's
//! realm hears `__omarchyResized(w, h)` before its next frame, where an
//! applet lays itself out again for the new size.
use crate::{font, media, net};
use pocket_drivers::{Contact, InputClasses, InputFrameBuilder, InputSource, TextEvent};
use pocket_guest_rquickjs::RquickjsGuest;
use pocket_linux_hooks::FileSource;
use pocket_linux_worker::{contract_response_bytes, WorkerDomain};
use pocket_runtime::{Guest, GuestEnvironment, GuestFrame, OpArg, OpContext, OpResult, Profile, Runtime, RuntimeConfig, RuntimeError};
use pocket_spec::{op, tex_format};
use rquickjs::{Function, Object};
use std::{
    cell::{Cell, RefCell},
    error::Error,
    path::PathBuf,
    rc::Rc,
};

/// What the shell feeds an app each frame.
#[derive(Default)]
struct Feed {
    buttons: u32,
    /// contacts on the app's auxiliary surface: (id, x, y) in its logical points
    contacts: Vec<(u32, f32, f32)>,
    /// text events for the next frame, from the shell's keyboard
    text: Vec<TextEvent>,
}

/// The input source an app's Runtime polls: whatever the shell fed it.
struct FedInput(Rc<RefCell<Feed>>);

impl InputSource for FedInput {
    fn classes(&self) -> InputClasses {
        InputClasses::BUTTONS | InputClasses::CONTACT | InputClasses::TEXT
    }
    fn poll(&mut self, frame: &mut InputFrameBuilder) {
        let mut feed = self.0.borrow_mut();
        frame.buttons |= feed.buttons;
        for &(id, x, y) in &feed.contacts {
            frame.contacts.push(Contact { surface: 1, id, x, y, cancelled: false });
        }
        frame.text.append(&mut feed.text);
    }
}

struct App {
    id: u32,
    runtime: Runtime,
    feed: Rc<RefCell<Feed>>,
    /// the shell's core textures bound to the app's displays, in role order
    handles: Vec<i32>,
    visible: bool,
    /// the draw lists last rendered, to render only what changed
    primary: Vec<u32>,
    auxiliary: Vec<u32>,
    /// resizes the touch surface's texture
    #[cfg(any(target_os = "linux", target_os = "android"))]
    surface: crate::compositor::AppSize,
    resized: Rc<Cell<Option<[u32; 2]>>>,
    media: Rc<RefCell<Option<media::Handle>>>,
    /// its media player streams: the shell keeps the device awake
    playing: bool,
    /// a text field's keyboard session opened (true) or closed, not yet told
    typing: Rc<Cell<Option<bool>>>,
}

enum Request {
    Open(u32, PathBuf, Option<[u32; 2]>),
    Resize(u32, [u32; 2]),
    Close(u32),
}

/// An app's realm: the canonical rquickjs guest beside its worker domain.
struct AppGuest {
    inner: RquickjsGuest,
    domain: WorkerDomain,
    /// the app's media player, made when the realm initializes
    media: Rc<RefCell<Option<media::Handle>>>,
    /// `ui.textSession(open)` from the realm, for the shell
    typing: Rc<Cell<Option<bool>>>,
    app: u32,
    /// a new touch-surface size the realm has not heard of yet
    resized: Rc<Cell<Option<[u32; 2]>>>,
}

impl AppGuest {
    /// What the app threw, for `pocket-applet log` and whoever reads this journal.
    fn report(&self, result: &Result<(), RuntimeError>) {
        if result.is_err() {
            eprintln!("omarchy-pocket-host: app {} threw: {}", self.app, self.inner.last_error().unwrap_or("(no message)"));
        }
    }
}

impl Guest for AppGuest {
    fn initialize(&mut self, ops: OpContext, environment: &GuestEnvironment<'_>) -> Result<(), RuntimeError> {
        let player = media::Player::new(ops.clone());
        *self.media.borrow_mut() = Some(player.clone());
        self.inner.initialize(ops, environment)?;
        if let Err(message) = self.domain.start(&self.inner, environment) {
            eprintln!("omarchy-pocket-host: app {} worker: {message}", self.app);
            return Err(RuntimeError::Guest);
        }
        // `__omarchyWindow`: the shell sizes this app's touch surface before it lays out
        let typing = self.typing.clone();
        let installed = self.inner.with(|ctx| {
            media::install(&ctx, &player)
                .and_then(|()| {
                    // the framework's keyboard controller tells the host of its sessions
                    let ui: Object = ctx.globals().get("ui")?;
                    ui.set("textSession", Function::new(ctx.clone(), move |open: bool| typing.set(Some(open)))?)
                })
                .and_then(|()| ctx.globals().set("__omarchyWindow", true))
        });
        match installed {
            Some(Ok(())) => Ok(()),
            Some(Err(error)) => {
                eprintln!("omarchy-pocket-host: installing the host's objects in app {}: {error}", self.app);
                Err(RuntimeError::Guest)
            }
            None => Err(RuntimeError::Guest),
        }
    }
    fn evaluate(&mut self, code: &[u8]) -> Result<(), RuntimeError> {
        let result = self.inner.evaluate(code);
        self.report(&result);
        result
    }
    fn frame(&mut self, frame: &GuestFrame<'_>) -> Result<(), RuntimeError> {
        if let Some([w, h]) = self.resized.take() {
            let told = self.inner.with(|ctx| -> rquickjs::Result<()> {
                let hook: Option<rquickjs::Function> = ctx.globals().get("__omarchyResized")?;
                match hook {
                    Some(hook) => hook.call::<_, ()>((w, h)),
                    None => Ok(()),
                }
            });
            if let Some(Err(error)) = told {
                eprintln!("omarchy-pocket-host: app {} resize: {error}", self.app);
            }
        }
        if let Err(message) = self.domain.latch(&self.inner) {
            eprintln!("omarchy-pocket-host: app {} worker: {message}", self.app);
            return Err(RuntimeError::Guest);
        }
        let result = self.inner.frame(frame);
        self.report(&result);
        result
    }
    fn collect(&mut self) -> Result<(), RuntimeError> {
        let result = self.inner.collect();
        self.report(&result);
        result
    }
    fn shutdown(&mut self) {
        self.domain.stop(&self.inner);
        self.inner.shutdown();
    }
}

pub struct Children {
    next: u32,
    apps: Vec<App>,
    requests: Vec<Request>,
    events: Vec<String>,
    net: net::Shared,
    /// what the apps draw run-time text with
    font: Option<font::Pack>,
}

pub type Shared = Rc<RefCell<Children>>;

/// A list app holds its rows and its responses: 32 MiB was too little.
const APP_HEAP: usize = 96 * 1024 * 1024;
/// The host contract: an app's worker answers responses up to its
/// `worker.http.responseBytes`, the limit its packages were compiled against.
const CONTRACT: &str = include_str!("../pocket.host.json");
/// a 4 x 4 placeholder: the shell's texture handle for an app's display; its
/// pixels never draw, the bound GL texture does
const PLACEHOLDER: [u8; 64] = [0; 64];

impl Children {
    pub fn new(net: net::Shared, font: Option<font::Pack>) -> Shared {
        Rc::new(RefCell::new(Self { next: 0, apps: Vec::new(), requests: Vec::new(), events: Vec::new(), net, font }))
    }

    /// Queues an app to open, its touch surface `size` logical points when
    /// given; its id now, its textures with the `app` event.
    pub fn open(&mut self, path: PathBuf, size: Option<[u32; 2]>) -> u32 {
        self.next += 1;
        let id = self.next;
        self.requests.push(Request::Open(id, path, size));
        id
    }

    /// Queues a new size for an app's touch surface, in logical points.
    pub fn resize(&mut self, id: u32, size: [u32; 2]) {
        self.requests.push(Request::Resize(id, size));
    }

    pub fn close(&mut self, id: u32) {
        self.requests.push(Request::Close(id));
    }

    pub fn show(&mut self, id: u32, visible: bool) {
        if let Some(app) = self.apps.iter_mut().find(|a| a.id == id) {
            app.visible = visible;
        }
    }

    pub fn input(&mut self, id: u32, buttons: u32, contacts: Vec<(u32, f32, f32)>) {
        if let Some(app) = self.apps.iter().find(|a| a.id == id) {
            let mut feed = app.feed.borrow_mut();
            feed.buttons = buttons;
            feed.contacts = contacts;
        }
    }

    /// Text events for the app's next input frame.
    pub fn text(&mut self, id: u32, events: Vec<TextEvent>) {
        if let Some(app) = self.apps.iter().find(|a| a.id == id) {
            app.feed.borrow_mut().text.extend(events);
        }
    }

    /// Bridge lines for the shell's next guest turn.
    pub fn take_events(&mut self) -> Vec<String> {
        std::mem::take(&mut self.events)
    }

    fn event(&mut self, id: u32, field: &str, value: String) {
        self.events.push(format!("{{\"event\":\"app\",\"id\":{id},\"{field}\":{value}}}"));
    }

    /// After the shell's guest turn: opens and closes what was asked for and
    /// runs one frame of every app on the current workspace. True when an app
    /// rendered, so the shell's panels show its new frame.
    #[cfg(any(target_os = "linux", target_os = "android"))]
    pub fn tick(&mut self, shell: &mut Runtime, profile: &Profile, compositor: &crate::compositor::Compositor) -> bool {
        for request in std::mem::take(&mut self.requests) {
            match request {
                Request::Open(id, path, size) => match self.boot(id, &path, shell, profile, compositor) {
                    Ok(handles) => {
                        let list = handles.iter().map(|h| h.to_string()).collect::<Vec<_>>().join(",");
                        self.event(id, "textures", format!("[{list}]"));
                        if let Some(size) = size {
                            self.resize_now(id, size, profile.density);
                        }
                    }
                    Err(failure) => {
                        eprintln!("omarchy-pocket-host: app {}: {failure}", path.display());
                        self.event(id, "error", net::json_string(&failure.to_string()));
                    }
                },
                Request::Resize(id, size) => self.resize_now(id, size, profile.density),
                Request::Close(id) => self.end(id, shell, compositor),
            }
        }
        // the apps' workers' requests made since the last tick go to the daemon
        self.net.borrow_mut().pump();
        let mut rendered = false;
        let mut failed = Vec::new();
        let mut playing = Vec::new();
        let mut typing = Vec::new();
        for app in self.apps.iter_mut().filter(|a| a.visible) {
            match frame(app) {
                Ok(drew) => rendered |= drew,
                Err(failure) => failed.push((app.id, failure.to_string())),
            }
            let now = app.media.borrow().as_ref().is_some_and(|player| player.borrow().playing());
            if now != app.playing {
                app.playing = now;
                playing.push((app.id, now));
            }
            if let Some(open) = app.typing.take() {
                typing.push((app.id, open));
            }
        }
        // `{"event":"app","id":N,"media":true}`: a stream plays in the app's window
        for (id, now) in playing {
            self.event(id, "media", now.to_string());
        }
        // `{"event":"app","id":N,"typing":true}`: a text field's keyboard session is open
        for (id, open) in typing {
            self.event(id, "typing", open.to_string());
        }
        for (id, failure) in failed {
            eprintln!("omarchy-pocket-host: app {id} stopped: {failure}");
            self.end(id, shell, compositor);
            self.events.push(format!("{{\"event\":\"appExit\",\"id\":{id},\"error\":{}}}", net::json_string(&failure)));
        }
        rendered
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    fn boot(&mut self, id: u32, path: &PathBuf, shell: &mut Runtime, profile: &Profile, compositor: &crate::compositor::Compositor) -> Result<Vec<i32>, Box<dyn Error>> {
        use pocket_drivers::DisplayRole;
        let error = |e: pocket_runtime::RuntimeError| format!("{e:?}");
        let top = [profile.viewport[0], profile.viewport[1]];
        let bottom = profile.auxiliary.ok_or("the profile has no auxiliary display")?;
        let gpu = compositor.app(&[(DisplayRole::Primary, top), (DisplayRole::Auxiliary, bottom)])?;
        let mut runtime = Runtime::new(RuntimeConfig {
            profile_hash: crate::profile::hash(),
            host_abi: crate::profile::host_abi(),
            heap_limit: APP_HEAP,
            frame_buffer_budget: (top[0] * top[1] + bottom[0] * bottom[1]) as usize * 8,
            profile: profile.clone(),
        })
        .map_err(error)?;
        font::give(&mut runtime, &self.font);
        runtime.set_package_source(Box::new(FileSource::open(path)?)).map_err(error)?;
        // the shell resizes the touch surface to its window's tile
        runtime.allow_embedded_viewport_changes().map_err(error)?;
        let renderer = runtime.add_renderer(gpu.renderer).map_err(error)?;
        for display in gpu.displays {
            runtime.add_display(display, renderer).map_err(error)?;
        }
        let feed = Rc::new(RefCell::new(Feed::default()));
        runtime.add_input_source(Box::new(FedInput(feed.clone()))).map_err(error)?;
        // the daemon opens the package by its name in the daemon's root
        let exchange = self.net.borrow_mut().add_app(id, crate::guest::guest_path(path));
        let resized = Rc::new(Cell::new(None));
        let media = Rc::new(RefCell::new(None));
        let typing = Rc::new(Cell::new(None));
        let guest = AppGuest { inner: RquickjsGuest::default(), domain: WorkerDomain::with_response_bytes(Box::new(exchange), contract_response_bytes(CONTRACT)), media: media.clone(), typing: typing.clone(), app: id, resized: resized.clone() };
        runtime.set_guest(Box::new(guest)).map_err(error)?;
        if let Err(failure) = runtime.boot() {
            self.net.borrow_mut().remove_app(id);
            return Err(error(failure).into());
        }
        // the shell's core textures that stand for the app's displays
        let ops = shell.op_context();
        let mut handles = Vec::new();
        for texture in &gpu.textures {
            let args = [OpArg::Bytes(&PLACEHOLDER), OpArg::Integer(4), OpArg::Integer(4), OpArg::Integer(tex_format::RGBA8 as i64)];
            let handle = match ops.dispatch(op::UPLOAD_TEXTURE as u16, &args) {
                Ok(OpResult::Integer(h)) if h >= 0 => h as i32,
                _ => return Err("the shell has no texture for the app".into()),
            };
            compositor.bind(handle, Some(*texture));
            handles.push(handle);
        }
        let mut sizes = gpu.sizes;
        let surface = sizes.pop().ok_or("the app has no touch surface")?;
        self.apps.push(App { id, runtime, feed, handles: handles.clone(), visible: true, primary: Vec::new(), auxiliary: Vec::new(), surface, resized, media, playing: false, typing });
        Ok(handles)
    }

    /// Gives the app's touch surface `size` logical points: the texture, the
    /// Runtime, then the realm before its next frame. A size the Runtime
    /// refuses leaves the old one in place.
    #[cfg(any(target_os = "linux", target_os = "android"))]
    fn resize_now(&mut self, id: u32, size: [u32; 2], density: u32) {
        let Some(app) = self.apps.iter_mut().find(|a| a.id == id) else { return };
        let physical = [size[0] * density, size[1] * density];
        let old = app.surface.get();
        if old == physical {
            return;
        }
        if let Err(failure) = app.surface.set(physical) {
            eprintln!("omarchy-pocket-host: app {id} resize: {failure}");
            return;
        }
        if let Err(failure) = app.runtime.resize_auxiliary(size, physical) {
            eprintln!("omarchy-pocket-host: app {id} resize to {size:?}: {failure:?}");
            let _ = app.surface.set(old);
            return;
        }
        app.resized.set(Some(size));
        app.auxiliary.clear();
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    fn end(&mut self, id: u32, shell: &mut Runtime, compositor: &crate::compositor::Compositor) {
        let Some(at) = self.apps.iter().position(|a| a.id == id) else { return };
        let mut app = self.apps.remove(at);
        let ops = shell.op_context();
        for handle in &app.handles {
            // the shell stops drawing the GL texture before it goes with the app
            compositor.bind(*handle, None);
            let _ = ops.dispatch(op::FREE_TEXTURE as u16, &[OpArg::Integer(*handle as i64)]);
        }
        if let Some(player) = app.media.borrow().as_ref() {
            player.borrow_mut().shutdown();
        }
        let _ = app.runtime.shutdown();
        self.net.borrow_mut().remove_app(id);
    }
}

/// One frame of an app: its guest and core advance, and its displays render
/// when either draw list changed or the media plane took a frame.
fn frame(app: &mut App) -> Result<bool, Box<dyn Error>> {
    let error = |e: pocket_runtime::RuntimeError| format!("{e:?}");
    let media_frame = app.media.borrow().as_ref().is_some_and(|player| player.borrow_mut().tick());
    app.runtime.advance().map_err(error)?;
    let changed = {
        let ops = app.runtime.op_context();
        let mut state = ops.core_mut().map_err(error)?;
        let primary = &state.ui.draw().words;
        let mut changed = *primary != app.primary;
        if changed {
            app.primary.clone_from(primary);
        }
        if let Some(auxiliary) = state.ui.draw_auxiliary() {
            if auxiliary.words != app.auxiliary {
                app.auxiliary.clone_from(&auxiliary.words);
                changed = true;
            }
        }
        changed
    };
    if changed || media_frame {
        app.runtime.present().map_err(error)?;
    } else {
        app.runtime.skip_presentation().map_err(error)?;
    }
    Ok(changed || media_frame)
}

