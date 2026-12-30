//! The shell's QuickJS realm with the Omarchy bridge in it. It wraps the
//! canonical rquickjs guest: after the realm boots it installs
//! `globalThis.omarchyBridge.send(line)`, which only queues the line, and at
//! the start of each guest turn it hands the lines the daemon sent to
//! `globalThis.__omarchyBridgeReceive(lines)`. The realm never waits on the
//! daemon, and every reply lands at a tick boundary.
//!
//! `omarchyBridge.loadTexture(path, w, h)` uploads a raw RGBA8888 file the
//! daemon wrote (a wallpaper tile) as a texture and returns its handle, or
//! -1. Image bytes never cross the JSON bridge or the JS heap.
//!
//! `omarchyBridge.density` is the profile's raster density (2 on the RG DS
//! Plus, 3 on the AYN Thor); the shell reads the surfaces' logical sizes
//! from `ui.__viewport` and `ui.__auxiliarySurface` (shell/src/screen.ts).
//!
//! `omarchyBridge.powerProfile(name)` hands the host the power profile the
//! daemon reports (performance, balanced, power-saver); the clock floors
//! apply it at the next tick.
//!
//! `omarchyBridge.openApp(path)` opens a PocketJS package in a window: it runs
//! beside the shell in a Runtime of its own (children.rs) and draws into
//! textures the shell's windows show; `closeApp`, `showApp` and `appInput`
//! drive it. Its events arrive with the daemon's lines. A daemon line that
//! answers an app's HTTP request (`@net ...`, net.rs) goes to that app.
use crate::bridge::Bridge;
use crate::{children, net, system};
use pocket_guest_rquickjs::RquickjsGuest;
use pocket_runtime::{Guest, GuestEnvironment, GuestFrame, OpArg, OpContext, OpResult, RuntimeError};
use pocket_spec::{op, tex_format};
use pocket_drivers::TextEvent;
use rquickjs::{function::Opt, Coerced, FromJs, Function, Object};
use std::{
    cell::{Cell, RefCell},
    path::PathBuf,
    rc::Rc,
};

pub mod bundle;

/// Where the daemon's absolute paths are on this system's filesystem. On the
/// RG DS Plus the daemon and the host share one root; on the Android handhelds the
/// daemon runs in the app's Linux root under proot, so a path the shell hands
/// over (a wallpaper tile, an applet package) lies under that
/// root's directory, which the Android program sets once (`set_guest_root`).
static GUEST_ROOT: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

#[allow(dead_code)] // the Android program's
pub fn set_guest_root(root: PathBuf) {
    let _ = GUEST_ROOT.set(root);
}

/// A path from the daemon, as this program opens it.
pub fn host_path(path: &str) -> PathBuf {
    match (GUEST_ROOT.get(), path.strip_prefix('/')) {
        (Some(root), Some(relative)) => root.join(relative),
        _ => PathBuf::from(path),
    }
}

/// A path this program opened, as the daemon names it: `host_path`'s
/// inverse. The daemon reads an applet's rights from its package by this
/// name (net.rs `appNet`); under proot the host's path does not exist.
pub fn guest_path(path: &std::path::Path) -> String {
    in_root(GUEST_ROOT.get().map(PathBuf::as_path), path)
}

fn in_root(root: Option<&std::path::Path>, path: &std::path::Path) -> String {
    match root.and_then(|root| path.strip_prefix(root).ok()) {
        Some(relative) => format!("/{}", relative.display()),
        None => path.display().to_string(),
    }
}

/// Whether a file's name is that of an app: a bundle of PocketJS's compiler
/// (contracts/spec/bundle.ts BUNDLE_EXTENSION).
fn is_bundle(path: &std::path::Path) -> bool {
    path.extension().is_some_and(|extension| extension == "pkb")
}

/// Set when lines arrived from the daemon this tick: something is going on
/// (terminal output, an applet's request answered).
pub type Traffic = Rc<Cell<bool>>;

/// Omarchy Pocket's power profile, as the daemon reports it; the clock floors
/// apply it (floor.rs).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum PowerProfile {
    Performance,
    Balanced,
    PowerSaver,
}

impl PowerProfile {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "performance" => Some(Self::Performance),
            "balanced" => Some(Self::Balanced),
            "power-saver" => Some(Self::PowerSaver),
            _ => None,
        }
    }
}

/// Set by `omarchyBridge.powerProfile(name)`, taken by the main loop.
pub type ProfileRequest = Rc<Cell<Option<PowerProfile>>>;

pub struct BridgedGuest {
    inner: RquickjsGuest,
    pub bundle: Option<bundle::Bundle>,
    bridge: Rc<RefCell<Bridge>>,
    ops: Option<OpContext>,
    traffic: Traffic,
    profile: ProfileRequest,
    children: children::Shared,
    net: net::Shared,
    /// lines for the shell from the platform itself (the Android app's), delivered with the daemon's
    injected: Option<Box<dyn FnMut() -> Vec<String>>>,
    /// the profile's raster density, published as `omarchyBridge.density`
    density: u32,
    /// `globalThis.wifi` (PocketJS system.wifi, system.rs) on this device's system
    wifi: Option<system::SharedWifi>,
    /// `omarchyBridge.trackball()`: what a pointing device did since the last
    /// call, [dx, dy, wheel, buttons] (the uConsole's trackball, uconsole.rs)
    trackball: Option<Rc<dyn Fn() -> [i32; 4]>>,
    phone: Option<Phone>,
}

/// What the shell does about the phone's own apps (the f9900's, window.rs).
#[derive(Clone)]
#[allow(dead_code)] // the f9900's
pub struct Phone {
    /// `omarchyBridge.phoneApp(id)`: brings one to the front, or the shell with 0
    pub raise: Rc<dyn Fn(u32)>,
    /// `omarchyBridge.phoneAppClose()`: closes the one in front
    pub close: Rc<dyn Fn()>,
    /// `omarchyBridge.places`, `keepPlaces(text)`: where things are on the
    /// workspaces, a text of the shell's that outlives it, but not the phone's session
    pub places: PathBuf,
}

const TEXTURE_MAX: usize = 512;

/// Reads `path` (w*h RGBA8888) and uploads it; -1 when the file or the size is wrong.
fn load_texture(ops: &OpContext, path: &str, w: usize, h: usize) -> i64 {
    if !(w.is_power_of_two() && h.is_power_of_two() && w <= TEXTURE_MAX && h <= TEXTURE_MAX) {
        return -1;
    }
    let Ok(bytes) = std::fs::read(host_path(path)) else { return -1 };
    if bytes.len() != w * h * 4 {
        return -1;
    }
    let args = [OpArg::Bytes(&bytes), OpArg::Integer(w as i64), OpArg::Integer(h as i64), OpArg::Integer(tex_format::RGBA8 as i64)];
    match ops.dispatch(op::UPLOAD_TEXTURE as u16, &args) {
        Ok(OpResult::Integer(handle)) => handle,
        Ok(_) => -1,
        Err(error) => {
            eprintln!("omarchy-pocket-host: uploading {path}: {error:?}");
            -1
        }
    }
}

impl BridgedGuest {
    pub fn new(bridge: Rc<RefCell<Bridge>>, traffic: Traffic, profile: ProfileRequest, children: children::Shared, net: net::Shared) -> Self {
        Self { inner: RquickjsGuest::default(), bundle: None, bridge, ops: None, traffic, profile, children, net, injected: None, density: 2, wifi: None, trackball: None, phone: None }
    }

    /// The device's provider of PocketJS's system.wifi (system.rs).
    pub fn set_wifi(&mut self, wifi: system::SharedWifi) {
        self.wifi = Some(wifi);
    }

    /// A pointing device the shell reads itself: `omarchyBridge.trackball()`.
    #[allow(dead_code)] // the uConsole's
    pub fn set_trackball(&mut self, take: Rc<dyn Fn() -> [i32; 4]>) {
        self.trackball = Some(take);
    }

    #[allow(dead_code)] // the f9900's
    pub fn set_phone(&mut self, phone: Phone) {
        self.phone = Some(phone);
    }

    /// Lines the platform hands the shell as if the daemon had sent them,
    /// taken at the start of each guest turn.
    #[allow(dead_code)] // the Android program's and the f9900's
    pub fn set_injected(&mut self, source: Box<dyn FnMut() -> Vec<String>>) {
        self.injected = Some(source);
    }

    fn install(&self) -> Result<(), RuntimeError> {
        let bridge = self.bridge.clone();
        let ops = self.ops.clone().ok_or(RuntimeError::Guest)?;
        let installed = self.inner.with(|ctx| -> rquickjs::Result<()> {
            let object = Object::new(ctx.clone())?;
            object.set(
                "send",
                Function::new(ctx.clone(), move |line: String| {
                    bridge.borrow_mut().send(&line);
                })?,
            )?;
            object.set(
                "loadTexture",
                Function::new(ctx.clone(), move |path: String, w: u32, h: u32| load_texture(&ops, &path, w as usize, h as usize))?,
            )?;
            let profile = self.profile.clone();
            object.set(
                "powerProfile",
                Function::new(ctx.clone(), move |name: String| -> bool {
                    match PowerProfile::parse(&name) {
                        Some(p) => {
                            profile.set(Some(p));
                            true
                        }
                        None => false,
                    }
                })?,
            )?;
            let apps = self.children.clone();
            object.set(
                "openApp",
                // w, h: the touch surface's logical size, the tile's
                Function::new(ctx.clone(), move |path: String, w: Opt<u32>, h: Opt<u32>| -> i64 {
                    let path = host_path(&path);
                    if is_bundle(&path) && path.is_file() {
                        apps.borrow_mut().open(path, w.0.zip(h.0).map(|(w, h)| [w, h])) as i64
                    } else {
                        -1
                    }
                })?,
            )?;
            let apps = self.children.clone();
            object.set("resizeApp", Function::new(ctx.clone(), move |id: u32, w: u32, h: u32| apps.borrow_mut().resize(id, [w, h]))?)?;
            let apps = self.children.clone();
            object.set("closeApp", Function::new(ctx.clone(), move |id: u32| apps.borrow_mut().close(id))?)?;
            let apps = self.children.clone();
            object.set("showApp", Function::new(ctx.clone(), move |id: u32, visible: bool| apps.borrow_mut().show(id, visible))?)?;
            let apps = self.children.clone();
            object.set(
                "appText",
                // kind "text": typed characters (the IME's commits too); "key": an
                // editing key as KeyboardEvent.key names it (Enter, Backspace, ArrowLeft, ...)
                Function::new(ctx.clone(), move |id: u32, kind: String, text: String| {
                    let events = if kind == "key" {
                        vec![
                            TextEvent::Key { key: text.clone(), pressed: true, repeat: false },
                            TextEvent::Key { key: text, pressed: false, repeat: false },
                        ]
                    } else {
                        vec![TextEvent::Commit(text)]
                    };
                    apps.borrow_mut().text(id, events);
                })?,
            )?;
            let apps = self.children.clone();
            object.set(
                "appInput",
                // contacts: flat [id, x, y, ...] on the app's touch surface
                Function::new(ctx.clone(), move |id: u32, buttons: u32, contacts: Vec<f64>| {
                    let contacts = contacts.chunks_exact(3).map(|c| (c[0] as u32, c[1] as f32, c[2] as f32)).collect();
                    apps.borrow_mut().input(id, buttons, contacts);
                })?,
            )?;
            // the surfaces' pixels per point: the wallpaper's tiles are made for it
            object.set("density", self.density)?;
            if let Some(take) = self.trackball.clone() {
                object.set("trackball", Function::new(ctx.clone(), move || take().to_vec())?)?;
            }
            if let Some(Phone { raise, close, places }) = self.phone.clone() {
                object.set("phoneApp", Function::new(ctx.clone(), move |id: u32| raise(id))?)?;
                object.set("phoneAppClose", Function::new(ctx.clone(), move || close())?)?;
                object.set("places", std::fs::read_to_string(&places).unwrap_or_default())?;
                object.set(
                    "keepPlaces",
                    Function::new(ctx.clone(), move |text: String| {
                        if let Err(error) = std::fs::write(&places, text) {
                            eprintln!("omarchy-pocket-host: {}: {error}", places.display());
                        }
                    })?,
                )?;
            }
            ctx.globals().set("omarchyBridge", object)?;
            match &self.wifi {
                Some(wifi) => system::install_wifi(&ctx, wifi.clone()),
                None => Ok(()),
            }
        });
        match installed {
            Some(Ok(())) => Ok(()),
            Some(Err(error)) => {
                eprintln!("omarchy-pocket-host: installing the bridge: {error}");
                Err(RuntimeError::Guest)
            }
            None => Err(RuntimeError::Guest),
        }
    }

    fn deliver(&self, lines: Vec<String>) {
        let delivered = self.inner.with(|ctx| -> Result<(), String> {
            let receive: Option<Function> = ctx.globals().get("__omarchyBridgeReceive").map_err(|e| e.to_string())?;
            match receive {
                Some(receive) => receive.call::<_, ()>((lines,)).map_err(|error| {
                    // the thrown value: an Error's message and stack, else its text
                    if matches!(error, rquickjs::Error::Exception) {
                        let value = ctx.catch();
                        if let Some(exception) = value.as_exception() {
                            return format!("{}\n{}", exception.message().unwrap_or_default(), exception.stack().unwrap_or_default());
                        }
                        return Coerced::<String>::from_js(&ctx, value).map(|v| v.0).unwrap_or_else(|_| error.to_string());
                    }
                    error.to_string()
                }),
                None => Ok(()),
            }
        });
        if let Some(Err(error)) = delivered {
            // a throwing handler loses its batch, not the realm
            eprintln!("omarchy-pocket-host: bridge delivery: {error}");
        }
    }
}

impl BridgedGuest {
    /// A guest failure with the exception behind it, which the runtime's
    /// error does not carry.
    fn report<T>(&self, what: &str, result: Result<T, RuntimeError>) -> Result<T, RuntimeError> {
        if result.is_err() {
            eprintln!("omarchy-pocket-host: shell {what}: {}", self.inner.last_error().unwrap_or("no error text"));
        }
        result
    }
}

impl Guest for BridgedGuest {
    fn initialize(&mut self, ops: OpContext, environment: &GuestEnvironment<'_>) -> Result<(), RuntimeError> {
        self.ops = Some(ops.clone());
        self.density = environment.raster_density;
        let initialized = match &self.bundle {
            Some(bundle) => bundle.initialize(&mut self.inner, ops, environment),
            None => self.inner.initialize(ops, environment),
        };
        self.report("initialize", initialized)?;
        self.install()
    }
    fn evaluate(&mut self, code: &[u8]) -> Result<(), RuntimeError> {
        let evaluated = self.inner.evaluate(code);
        self.report("boot", evaluated)
    }
    fn frame(&mut self, frame: &GuestFrame<'_>) -> Result<(), RuntimeError> {
        let (mut lines, dropped) = {
            let mut bridge = self.bridge.borrow_mut();
            let lines = bridge.poll();
            (lines, bridge.take_dropped())
        };
        if !lines.is_empty() {
            self.traffic.set(true);
        }
        {
            let mut net = self.net.borrow_mut();
            if dropped {
                net.fail_open();
            }
            lines.retain(|line| !net.reply(line));
        }
        if let Some(wifi) = &self.wifi {
            let mut wifi = wifi.borrow_mut();
            if dropped {
                wifi.daemon_lost();
            }
            lines.retain(|line| !wifi.reply(line));
        }
        lines.extend(self.children.borrow_mut().take_events());
        if let Some(source) = self.injected.as_mut() {
            lines.extend(source());
        }
        if !lines.is_empty() {
            self.deliver(lines);
        }
        let advanced = self.inner.frame(frame);
        self.report("frame", advanced)
    }
    fn collect(&mut self) -> Result<(), RuntimeError> {
        self.inner.collect()
    }
    fn shutdown(&mut self) {
        self.inner.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::{in_root, is_bundle};
    use std::path::Path;

    #[test]
    fn a_window_opens_the_compilers_bundles() {
        let spec = include_str!("../../vendor/pocketjs/contracts/spec/bundle.ts");
        let extension = spec.split("BUNDLE_EXTENSION = \"").nth(1).and_then(|rest| rest.split('"').next()).unwrap();
        assert!(is_bundle(Path::new(&format!("/usr/share/omarchy-pocket/applets/hn{extension}"))));
        assert!(!is_bundle(Path::new("/usr/share/omarchy-pocket/applets/hn.font")));
    }

    #[test]
    fn a_package_under_the_root_goes_by_its_name_in_the_root() {
        let root = Path::new("/data/user/0/dev.pocketnexus.omarchy/files/linux/rootfs");
        let package = root.join("usr/share/omarchy-pocket/applets/discord.pkb");
        assert_eq!(in_root(Some(root), &package), "/usr/share/omarchy-pocket/applets/discord.pkb");
        // the RG DS Plus: one root for both
        assert_eq!(in_root(None, &package), package.display().to_string());
        // a package outside the root keeps its path
        assert_eq!(in_root(Some(root), Path::new("/tmp/x.pkb")), "/tmp/x.pkb");
    }
}
