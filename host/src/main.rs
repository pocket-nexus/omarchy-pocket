//! The Anbernic RG DS Plus program: one package on both 1024x768 DSI panels,
//! rendered by the Mali-G52 (GBM/EGL/GLES on KMS, gpu.rs: DSI-1 is the primary
//! surface on top, DSI-2 the auxiliary surface below), the gamepad and buttons
//! as buttons and the Goodix panel as touch on the lower surface (evdev).
//! Omarchy Pocket's shell runs on it.
//!
//! Built for the `clockwork-uconsole` profile (uconsole/pocket.host.json,
//! feature `mesa`), the same program runs the ClockworkPi uConsole: the
//! stage on its one DSI panel, turned a quarter (gpu.rs), the auxiliary
//! surface drawn into a texture no panel shows, and the keyboard, its
//! joystick and its trackball read as uconsole.rs describes.
//!
//! `--shot DIR --script "…"` runs the package on any system without the panels
//! and inputs, for layout work: scripted buttons and taps, the CPU raster
//! renderer and two in-memory panels written to DIR/<tick>-top.xrgb and
//! DIR/<tick>-bottom.xrgb at each `shot` event (shot.rs). The device itself
//! never renders on the CPU.
use pocket_drivers::{Clock, InputClasses, PackageSource};
use pocket_linux_hooks::{FileSource, MonotonicClock};
use pocket_package::source::LoadedPackage;
use pocket_runtime::{timing::TickSchedule, Profile, Runtime, RuntimeConfig};
use std::{
    error::Error,
    io,
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
};

mod bridge;
mod children;
#[cfg(target_os = "linux")]
mod compositor;
#[cfg(target_os = "linux")]
mod egl;
#[cfg_attr(not(all(target_os = "linux", feature = "wayland")), allow(dead_code))]
mod f9900;
#[cfg(target_os = "linux")]
#[cfg_attr(feature = "wayland", allow(dead_code))]
mod floor;
#[cfg(all(target_os = "linux", not(feature = "wayland")))]
mod gpu;
#[cfg(all(target_os = "linux", feature = "wayland"))]
#[path = "gpu_wayland.rs"]
mod gpu;
#[cfg(all(target_os = "linux", feature = "wayland"))]
mod toplevels;
#[cfg(all(target_os = "linux", feature = "wayland"))]
mod window;
mod font;
mod guest;
mod media;
mod net;
mod shot;
mod system;
#[cfg_attr(any(not(target_os = "linux"), feature = "wayland"), allow(dead_code))]
mod uconsole;

#[allow(dead_code)] // The export defines every fact; the program reads some.
mod profile {
    include!(concat!(env!("OUT_DIR"), "/pocket_profile.rs"));

    /// The facts the apps in the shell's windows are admitted against
    /// (children.rs), as the Android library chooses them at its start.
    pub fn hash() -> [u8; 32] {
        PROFILE_HASH
    }

    pub fn host_abi() -> u32 {
        HOST_ABI
    }
}

/// The gamepad (`ANBERNIC-rk3568-keys`), measured on the device and matching
/// the stock firmware's SDL mapping: A confirms (CIRCLE, the framework's focus
/// press), B goes back. The D-pad is a hat; the sticks are GAMEPAD_STICKS.
#[cfg(all(target_os = "linux", not(feature = "wayland")))]
const GAMEPAD: &[(u16, u32)] = {
    use pocket_spec::btn;
    &[
        (304, btn::CIRCLE),   // A
        (305, btn::CROSS),    // B
        // the stock SDL entry for ANBERNIC-keys: x:b3, y:b2
        (307, btn::TRIANGLE), // X
        (306, btn::SQUARE),   // Y
        (308, btn::LTRIGGER), // L1
        (309, btn::RTRIGGER), // R1
        (314, btn::ZL),       // L2
        (315, btn::ZR),       // R2
        (310, btn::SELECT),   // Select (SDL's guide)
        (311, btn::START),    // Start
    ]
};
/// The gamepad's two sticks, as the stock SDL entry orders its axes
/// (leftx:a0, lefty:a1, rightx:a2, righty:a3 over ABS_Z, ABS_RX, ABS_RY,
/// ABS_RZ, each -4096..4096), and the Pocket axis each one reports.
#[cfg(all(target_os = "linux", not(feature = "wayland")))]
const GAMEPAD_STICKS: &[(u16, u32)] = &[(2, 0), (3, 1), (4, 2), (5, 3)];
/// The ClockworkPi uConsole's profile: one panel, its keyboard's functions.
fn uconsole() -> bool {
    profile::ID == "clockwork-uconsole"
}
/// The f9900 phone's profile: one touch panel and a keyboard, in a
/// full-screen window of the phone's own Wayland desktop (f9900.rs).
fn f9900() -> bool {
    profile::ID == "f9900"
}
const PACKAGE_LIMIT: usize = 64 * 1024 * 1024;
const DEFAULT_PACKAGE: &str = "/usr/share/pocketjs/omarchy-pocket.pkb";
/// Input classes the drivers deliver here: buttons, touch and the sticks
/// (evdev), and a keyboard's text (the uConsole's, uconsole.rs).
const INPUT_CLASSES: InputClasses = InputClasses::from_bits(
    InputClasses::BUTTONS.bits() | InputClasses::CONTACT.bits() | InputClasses::AXIS_ABSOLUTE.bits() | InputClasses::TEXT.bits(),
);

static STOP: AtomicBool = AtomicBool::new(false);
extern "C" fn stop(_: libc::c_int) {
    STOP.store(true, Ordering::Relaxed);
}
fn error(value: impl std::fmt::Debug) -> io::Error {
    io::Error::other(format!("{value:?}"))
}

struct Options {
    package: Option<PathBuf>,
    card: PathBuf,
    top: String,
    bottom: String,
    inputs: Vec<PathBuf>,
    touch_on_top: bool,
    bridge: Option<PathBuf>,
    shot: Option<PathBuf>,
    script: Option<String>,
    check: bool,
}

fn options() -> Result<Option<Options>, Box<dyn Error>> {
    let mut output = Options {
        package: None,
        // the uConsole's display controller (vc4) is card1; card0 is the v3d renderer
        card: if uconsole() { "/dev/dri/card1".into() } else { "/dev/dri/card0".into() },
        top: "DSI-1".into(),
        bottom: "DSI-2".into(),
        inputs: Vec::new(),
        touch_on_top: false,
        bridge: None,
        shot: None,
        script: None,
        check: false,
    };
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--help" => {
                println!("omarchy-pocket-host [--package app.pkb] [--card /dev/dri/card0] [--top DSI-1] [--bottom DSI-2]\n                  [--input /dev/input/eventN]... [--touch-on-top] [--bridge PATH] [--check]\n                  [--shot DIR --script \"30:DOWN 45:tap@256,190 90:shot\"]\nProfile {} is compiled in. Default package: {DEFAULT_PACKAGE}. Default bridge: $XDG_RUNTIME_DIR/omarchy-pocket/bridge.sock, omarchy-pocketd's socket. Touch lands on the lower panel unless --touch-on-top. The program exits on SIGINT, SIGTERM, or after the script's last event.", profile::ID);
                return Ok(None);
            }
            // the phone's other windows, for the menu (toplevels.rs)
            #[cfg(all(target_os = "linux", feature = "wayland"))]
            "--windows" => {
                let (command, id) = (args.next().unwrap_or_default(), args.next().unwrap_or_default());
                std::process::exit(toplevels::run(&command, &id)?);
            }
            "--check" => output.check = true,
            "--touch-on-top" => output.touch_on_top = true,
            "--package" | "--card" | "--top" | "--bottom" | "--input" | "--bridge" | "--shot" | "--script" => {
                let value = args.next().ok_or_else(|| error("missing option value"))?;
                match arg.as_str() {
                    "--package" => output.package = Some(value.into()),
                    "--card" => output.card = value.into(),
                    "--top" => output.top = value,
                    "--bottom" => output.bottom = value,
                    "--input" => output.inputs.push(value.into()),
                    "--bridge" => output.bridge = Some(value.into()),
                    "--shot" => output.shot = Some(value.into()),
                    _ => output.script = Some(value),
                }
            }
            _ => return Err(error(format!("unknown option {arg}")).into()),
        }
    }
    Ok(Some(output))
}

/// Demand presentation. The GBM displays report no buffer identity, so the
/// presenter cannot know their pixels are retained and redraws both panels
/// on every present. A tick whose draw lists equal the last presented ones
/// skips rendering and the page flip; the panels keep showing that frame. A
/// tick that changed one panel's list swaps and flips that panel alone.
#[derive(Default)]
struct Presented {
    primary: Vec<u32>,
    auxiliary: Vec<u32>,
    ticks: u32,
}

impl Presented {
    /// Draws both lists and reports whether either differs from the last
    /// presented frame, remembering the new ones.
    fn changed(&mut self, runtime: &Runtime) -> Result<(bool, bool), Box<dyn Error>> {
        let ops = runtime.op_context();
        let mut state = ops.core_mut().map_err(error)?;
        let primary = &state.ui.draw().words;
        let top = *primary != self.primary;
        if top {
            self.primary.clone_from(primary);
        }
        let mut bottom = false;
        if let Some(auxiliary) = state.ui.draw_auxiliary() {
            if auxiliary.words != self.auxiliary {
                self.auxiliary.clone_from(&auxiliary.words);
                bottom = true;
            }
        }
        Ok((top, bottom))
    }

    /// Whether `/tmp/pocket-shot` waits for a frame, checked twice a second.
    fn readback_due(&mut self) -> bool {
        self.ticks = self.ticks.wrapping_add(1);
        (self.ticks % 30 == 0 || f9900()) && std::path::Path::new("/tmp/pocket-shot").exists()
    }
}

#[derive(Default)]
struct Timing {
    /// OMARCHY_POCKET_TIMING=frames (or frames=<ms>): also every tick over
    /// that long (20 ms), as it happens
    frames: Option<std::time::Duration>,
    /// OMARCHY_POCKET_TIMING=presents: every present, with the panels it changes
    each: bool,
    ticks: u32,
    presents: u32,
    advance: std::time::Duration,
    draw: std::time::Duration,
    present: std::time::Duration,
}


impl Timing {
    fn record(&mut self, started: std::time::Instant, advanced: std::time::Instant, drawn: std::time::Instant, presented: bool) {
        self.ticks += 1;
        self.advance += advanced - started;
        self.draw += drawn - advanced;
        let present = if presented { drawn.elapsed() } else { std::time::Duration::ZERO };
        if presented {
            self.presents += 1;
            self.present += present;
        }
        if self.frames.is_some_and(|long| started.elapsed() > long) {
            let ms = |d: std::time::Duration| d.as_secs_f64() * 1000.0;
            eprintln!(
                "omarchy-pocket-host: long tick {:.1} ms: guest+core {:.1}, draw+compare {:.1}, present {:.1}",
                ms(started.elapsed()), ms(advanced - started), ms(drawn - advanced), ms(present)
            );
        }
        if self.ticks == 300 {
            let per = |d: std::time::Duration, n: u32| d.as_micros() as f64 / n.max(1) as f64;
            eprintln!(
                "omarchy-pocket-host: {} ticks: guest+core {:.0} us, draw+compare {:.0} us; {} presents {:.0} us",
                self.ticks, per(self.advance, self.ticks), per(self.draw, self.ticks), self.presents, per(self.present, self.presents)
            );
            *self = Timing { frames: self.frames, each: self.each, ..Timing::default() };
        }
    }
}

/// omarchy-pocketd runs in the same user's systemd manager and listens in its
/// runtime directory.
fn default_bridge() -> PathBuf {
    let runtime = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| format!("/run/user/{}", unsafe { libc::getuid() }).into());
    runtime.join("omarchy-pocket").join("bridge.sock")
}

/// Reject display and input facts these drivers cannot honor: two fixed
/// panels, buttons and touch.
fn supported(profile: Profile) -> Result<Profile, Box<dyn Error>> {
    if profile.dynamic_viewport.is_some()
        || profile.auxiliary.is_none()
        || !INPUT_CLASSES.contains(profile.required_inputs)
    {
        return Err(error("profile promises facts this program cannot honor").into());
    }
    Ok(profile)
}

fn run(options: Options) -> Result<(), Box<dyn Error>> {
    let profile = supported(profile::profile().ok_or_else(|| error("missing exported profile"))?)?;
    let shell = options
        .package
        .clone()
        .unwrap_or_else(|| DEFAULT_PACKAGE.into());
    if options.check {
        let mut source = FileSource::open(&shell)?;
        let package = LoadedPackage::load(&mut source, &profile.host_facts(profile::HOST_ABI, profile::PROFILE_HASH), PACKAGE_LIMIT)
            .map_err(error)?;
        println!(
            "package admitted: {} ({}, {} Hz at {} Hz)",
            shell.display(),
            profile.id,
            package.timing.tick_hz,
            package.timing.cadence_hz
        );
        return Ok(());
    }
    // the uConsole's daemon runs in Omarchy's root (OMARCHY_POCKET_ROOT, from
    // /etc/default/omarchy-pocket): the paths it hands over lie under it
    if let Some(root) = std::env::var_os("OMARCHY_POCKET_ROOT").filter(|r| !r.is_empty()) {
        guest::set_guest_root(root.into());
    }
    unsafe {
        libc::signal(libc::SIGINT, stop as *const () as libc::sighandler_t);
        libc::signal(libc::SIGTERM, stop as *const () as libc::sighandler_t);
    }
    run_package(&options, &profile, &shell)
}

/// Runs the shell until the program stops. The pocket apps it opens run in
/// its windows (children.rs), never in its place.
fn run_package(options: &Options, profile: &Profile, path: &PathBuf) -> Result<(), Box<dyn Error>> {
    let profile = profile.clone();
    let top = profile.viewport;
    let bottom = profile.auxiliary.unwrap();
    // Only the installed shell has the installer's atomic replacement
    // guarantee. Development bundles can be rewritten in place.
    let bundle = if f9900() && std::env::var_os("HOME").is_some_and(|home| {
        *path == PathBuf::from(home).join(".local/share/omarchy-pocket/omarchy-pocket.pkb")
    }) {
        guest::bundle::Bundle::open(path, PACKAGE_LIMIT).ok()
    } else {
        None
    };
    let source: Box<dyn PackageSource> = match &bundle {
        Some(mapped) => Box::new(mapped.clone()),
        None => Box::new(FileSource::open(path)?),
    };
    if source.length().map_err(error)? > PACKAGE_LIMIT {
        return Err(error("package exceeds 64 MiB").into());
    }
    let pixels = top[0] as usize * top[1] as usize + bottom[0] as usize * bottom[1] as usize;
    let mut runtime = Runtime::new(RuntimeConfig {
        profile_hash: profile::PROFILE_HASH,
        host_abi: profile::HOST_ABI,
        // a density-3 shell, which only --shot runs here, gets what android.rs gives it
        heap_limit: if profile.density > 2 { 64 } else { 48 } * 1024 * 1024,
        frame_buffer_budget: pixels * 8,
        profile: profile.clone(),
    })
    .map_err(error)?;
    font::give(&mut runtime, &font::beside(path, "shell.font"));
    #[cfg(target_os = "linux")]
    let mut compositor: Option<compositor::Compositor> = None;
    #[cfg(target_os = "linux")]
    let mut probe: Option<floor::InputProbe> = None;
    #[cfg(all(target_os = "linux", feature = "wayland"))]
    let mut window: Option<window::SharedWindow> = None;
    let trackball: uconsole::SharedTrackball = Default::default();
    let mut shot = match options.shot.clone() {
        Some(directory) => {
            let renderer = runtime
                .add_renderer(pocket_raster::RasterRenderer::new(profile.density).map_err(error)?)
                .map_err(error)?;
            Some(shot::attach(
                &mut runtime,
                renderer,
                [top, bottom],
                if f9900() { (0, profile.logical_viewports[0]) } else { (1, profile.auxiliary_logical[0]) },
                directory,
                options.script.as_deref().unwrap_or(""),
            )?)
        }
        None => {
            #[cfg(all(target_os = "linux", feature = "wayland"))]
            {
                let (c, w) = attach_window(&mut runtime, &profile)?;
                compositor = Some(c);
                window = Some(w);
            }
            #[cfg(all(target_os = "linux", not(feature = "wayland")))]
            {
                let (c, p) = attach_devices(&mut runtime, &profile, options, &trackball)?;
                compositor = Some(c);
                probe = Some(p);
            }
            #[cfg(not(target_os = "linux"))]
            attach_devices(&mut runtime, &profile, options, &trackball)?;
            None
        }
    };
    runtime
        .set_package_source(source)
        .map_err(error)?;
    let traffic: guest::Traffic = Default::default();
    let profile_request: guest::ProfileRequest = Default::default();
    // a --shot run has no daemon to talk to, unless --bridge names one
    let bridge = options.bridge.clone().or_else(|| options.shot.is_none().then(default_bridge));
    let connected = bridge.is_some();
    let bridge = std::rc::Rc::new(std::cell::RefCell::new(bridge::Bridge::new(bridge)));
    let net = net::Hub::new(bridge.clone());
    let children = children::Children::new(net.clone(), font::beside(path, "apps.font"));
    let mut guest = guest::BridgedGuest::new(bridge.clone(), traffic.clone(), profile_request.clone(), children.clone(), net);
    guest.bundle = bundle;
    // PocketJS's system.wifi: NetworkManager through omarchy-pocketd (a --shot run has no daemon)
    if connected {
        guest.set_wifi(std::rc::Rc::new(std::cell::RefCell::new(system::DaemonWifi::new(bridge))));
    }
    if uconsole() {
        let trackball = trackball.clone();
        guest.set_trackball(std::rc::Rc::new(move || trackball.borrow_mut().take()));
    }
    // the phone's own apps lie on the shell's workspaces
    #[cfg(all(target_os = "linux", feature = "wayland"))]
    if let Some(window) = &window {
        let (raised, closed, told) = (window.clone(), window.clone(), window.clone());
        guest.set_phone(guest::Phone {
            raise: std::rc::Rc::new(move |id| raised.borrow_mut().raise(id)),
            close: std::rc::Rc::new(move || closed.borrow_mut().close_front()),
            places: default_bridge().with_file_name("places.json"),
        });
        guest.set_injected(Box::new(move || told.borrow_mut().news().into_iter().collect()));
    }
    runtime.set_guest(Box::new(guest)).map_err(error)?;
    runtime.boot().map_err(error)?;
    let mut clock = MonotonicClock::default();
    // One frame per cadence period of the shell's package.
    let cadence_hz = runtime.timing().ok_or_else(|| error("the shell did not boot"))?.cadence_hz;
    let mut schedule = TickSchedule::new(cadence_hz, clock.now(), 1).map_err(error)?;
    let mut presented = Presented::default();
    // The panels show the buffer of the flip before the last: a flip puts the
    // previous frame on the panel, and the frame it carries waits for the
    // next flip. A panel that flipped is flipped once more the next tick,
    // with the same list, so its last frame shows.
    let mut again = (false, false);
    // the clock floors: up at input or a present, down after two idle seconds
    #[cfg(target_os = "linux")]
    let mut floors = (shot.is_none() && !f9900()).then(floor::Floors::new);
    // OMARCHY_POCKET_TIMING=1: mean costs of each tick's phases every 5 s;
    // =frames[=<ms>]: and each tick over 20 ms (or <ms>)
    let mut timing = std::env::var("OMARCHY_POCKET_TIMING").ok().map(|v| {
        let frames = v.strip_prefix("frames").map(|ms| std::time::Duration::from_millis(ms.trim_start_matches('=').parse().unwrap_or(20)));
        Timing { frames, each: v == "presents", ..Timing::default() }
    });
    // a frame the f9900's compositor was not ready for, still to be shown
    let mut owed = false;
    // the same for the shell's bar over the phone's own apps
    let mut bar_owed = false;
    while !STOP.load(Ordering::Relaxed) {
        // its window keeps the time: the display's frames, and slower while nothing moves
        #[cfg(all(target_os = "linux", feature = "wayland"))]
        let turn = match &window {
            Some(window) => {
                let mut window = window.borrow_mut();
                let turn = window.next(&STOP)?;
                if !window.is_open() {
                    break;
                }
                Some((turn.present, turn.again, turn.bar, turn.bar_new))
            }
            None => None,
        };
        #[cfg(not(all(target_os = "linux", feature = "wayland")))]
        let turn: Option<(bool, bool, bool, bool)> = None;
        if turn.is_none() {
            schedule.wait_next(&mut clock).map_err(error)?;
        }
        if let Some(shot) = shot.as_mut() {
            if !shot.before_tick() {
                break;
            }
        }
        let started = timing.as_ref().map(|_| std::time::Instant::now());
        // input waiting on a device raises the clocks before the guest runs
        #[cfg(target_os = "linux")]
        let input = probe.as_mut().is_some_and(|p| p.poll());
        #[cfg(target_os = "linux")]
        if let (Some(floors), true) = (floors.as_mut(), input) {
            floors.tick(true);
        }
        runtime.advance().map_err(error)?;
        // the apps in the shell's windows: opened, closed and advanced after the shell's turn
        #[cfg(target_os = "linux")]
        let app_frames = compositor.as_ref().is_some_and(|c| children.borrow_mut().tick(&mut runtime, &profile, c));
        #[cfg(not(target_os = "linux"))]
        let app_frames = false;
        let advanced = timing.as_ref().map(|_| std::time::Instant::now());
        // --shot frames, GPU readbacks and an app's new frame need every
        // panel presented
        let readback = presented.readback_due();
        let forced = shot.is_some() || readback || app_frames;
        let (changed_top, changed_bottom) = presented.changed(&runtime)?;
        let mut top = changed_top || forced || again.0;
        let mut bottom = changed_bottom || forced || again.1;
        again = (changed_top || forced, changed_bottom || forced);
        // what the shell asked to the front this tick has its picture first: its
        // own window's, or the bar's over an app
        #[cfg(all(target_os = "linux", feature = "wayland"))]
        let raising = match window.as_ref().and_then(|w| w.borrow().raising()) {
            Some((window::Raising::Shell, ready)) => (ready, false),
            Some((window::Raising::App, ready)) => (false, ready),
            None => (false, false),
        };
        #[cfg(not(all(target_os = "linux", feature = "wayland")))]
        let raising = (false, false);
        if let Some((present, seen_again, bar_ready, bar_new)) = turn {
            // one window: nothing shows the auxiliary surface, and no flip needs a second
            (again, bottom) = ((false, false), false);
            owed |= changed_top || forced || seen_again;
            // a screenshot is drawn with the screen off too
            top = owed && (present || readback || raising == (true, false));
            owed &= !top;
            bar_owed |= changed_top || bar_new;
            let bar = bar_owed && (bar_ready || raising == (false, true));
            bar_owed &= !bar;
            #[cfg(all(target_os = "linux", feature = "wayland"))]
            gpu::draw(bar, top);
            // the bar is the window's frame, drawn and not shown there
            top |= bar;
        }
        let changed = top || bottom;
        let drawn = timing.as_ref().map(|_| std::time::Instant::now());
        // the daemon's traffic keeps the clocks up too: a terminal printing,
        // an applet's page arriving
        #[cfg(target_os = "linux")]
        if let Some(floors) = floors.as_mut() {
            if let Some(profile) = profile_request.take() {
                floors.set_profile(profile);
            }
            floors.tick(changed || forced || input || traffic.replace(false));
        }
        #[cfg(all(target_os = "linux", feature = "wayland"))]
        if let Some(window) = &window {
            if changed_top || app_frames || traffic.replace(false) {
                window.borrow_mut().wake();
            }
            profile_request.set(None);
        }
        #[cfg(not(target_os = "linux"))]
        {
            traffic.set(false);
            profile_request.set(None);
        }
        if changed || (forced && turn.is_none()) {
            if timing.as_ref().is_some_and(|t| t.each) {
                eprintln!("omarchy-pocket-host: present top={top} bottom={bottom} forced={forced}");
            }
            // a panel whose list is the one it shows keeps its frame (no swap, no flip)
            #[cfg(target_os = "linux")]
            gpu::hold(!top && !forced, !bottom && !forced);
            runtime.present().map_err(error)?;
        } else {
            runtime.skip_presentation().map_err(error)?;
        }
        #[cfg(all(target_os = "linux", feature = "wayland"))]
        if let Some(window) = &window {
            window.borrow_mut().bring();
        }
        if let (Some(t), Some(started), Some(advanced), Some(drawn)) = (timing.as_mut(), started, advanced, drawn) {
            t.record(started, advanced, drawn, changed || (forced && turn.is_none()));
        }
        if let Some(shot) = shot.as_mut() {
            shot.after_tick()?;
        }
    }
    runtime.shutdown().map_err(error)?;
    Ok(())
}

/// The f9900's window on the GPU, and the seat that window reads.
#[cfg(all(target_os = "linux", feature = "wayland"))]
fn attach_window(runtime: &mut Runtime, profile: &Profile) -> Result<(compositor::Compositor, window::SharedWindow), Box<dyn Error>> {
    let seat: f9900::SharedSeat = Default::default();
    let window = std::rc::Rc::new(std::cell::RefCell::new(window::Window::open(profile.density, profile.viewport, 60, seat.clone())?));
    let (renderer, displays, compositor) = gpu::open(window.clone(), profile.viewport, profile.auxiliary.unwrap())?;
    let renderer = runtime.add_renderer(renderer).map_err(error)?;
    for display in displays {
        runtime.add_display(display, renderer).map_err(error)?;
    }
    runtime.add_input_source(Box::new(f9900::Input(seat))).map_err(error)?;
    Ok((compositor, window))
}

/// Both panels on the GPU and every evdev device, with a probe on the
/// devices for the clock floors. Linux only: on another system the program
/// builds for --shot and its unit tests.
#[cfg(all(target_os = "linux", not(feature = "wayland")))]
fn attach_devices(
    runtime: &mut Runtime,
    profile: &Profile,
    options: &Options,
    trackball: &uconsole::SharedTrackball,
) -> Result<(compositor::Compositor, floor::InputProbe), Box<dyn Error>> {
    use gpu::PanelSpec;
    use pocket_drivers::{DisplayRole, InputSource};
    let uconsole = uconsole();
    let (renderer, displays, compositor) = gpu::open(
        &options.card,
        &[
            PanelSpec {
                connector: Some(&options.top),
                size: profile.viewport,
                role: DisplayRole::Primary,
                // the uConsole's panel is 720 x 1280
                turned: uconsole,
            },
            PanelSpec {
                // the uConsole has no second panel: the applets' touch surfaces only
                connector: (!uconsole).then_some(options.bottom.as_str()),
                size: profile.auxiliary.unwrap(),
                role: DisplayRole::Auxiliary,
                turned: false,
            },
        ],
    )?;
    let renderer = runtime.add_renderer(renderer).map_err(error)?;
    for display in displays {
        runtime.add_display(display, renderer).map_err(error)?;
    }
    let mut inputs = options.inputs.clone();
    if inputs.is_empty() {
        if let Ok(entries) = std::fs::read_dir("/dev/input") {
            inputs = entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| {
                    path.file_name()
                        .is_some_and(|name| name.to_string_lossy().starts_with("event"))
                })
                .collect();
            inputs.sort();
        }
    }
    let (touch_surface, touch_extent) = if options.touch_on_top {
        (0, profile.logical_viewports[0])
    } else {
        (1, profile.auxiliary_logical[0])
    };
    let name_of = |path: &PathBuf| {
        path.file_name().and_then(|event| {
            std::fs::read_to_string(format!("/sys/class/input/{}/device/name", event.to_string_lossy())).ok()
        })
    };
    if uconsole {
        // the keyboard's three functions (uconsole.rs); HDMI's CEC keys, the
        // power key and the consumer keys stay out (omarchy-pocketd reads those)
        for path in &inputs {
            match name_of(path).as_deref().map(str::trim) {
                Some(uconsole::KEYBOARD) => runtime.add_input_source(Box::new(uconsole::Keyboard::open(path)?)).map_err(error)?,
                Some(uconsole::MOUSE) => runtime.add_input_source(Box::new(uconsole::Mouse::open(path, trackball.clone())?)).map_err(error)?,
                Some(uconsole::JOYSTICK) => runtime.add_input_source(Box::new(uconsole::Joystick::open(path)?)).map_err(error)?,
                _ => {}
            }
        }
        inputs.clear();
    }
    for (index, path) in inputs.iter().take(16).enumerate() {
        let mut device = pocket_linux_evdev::Evdev::open(
            path,
            profile.logical_viewports[0],
            index as u32 * 16,
            16,
        )?;
        if device.classes().contains(InputClasses::CONTACT) {
            device.set_surface(touch_surface, touch_extent)?;
        }
        match name_of(path).as_deref().map(str::trim) {
            Some("ANBERNIC-rk3568-keys") => {
                device.set_keymap(GAMEPAD);
                device.set_sticks(GAMEPAD_STICKS);
            }
            _ => {}
        }
        runtime.add_input_source(Box::new(device)).map_err(error)?;
    }
    Ok((compositor, floor::InputProbe::open()))
}

#[cfg(not(target_os = "linux"))]
fn attach_devices(_: &mut Runtime, _: &Profile, _: &Options, _: &uconsole::SharedTrackball) -> Result<(), Box<dyn Error>> {
    Err(error("the panel and input drivers require Linux; use --shot").into())
}

fn main() {
    match options().and_then(|options| match options {
        Some(options) => run(options),
        None => Ok(()),
    }) {
        Ok(()) => {}
        Err(error) => {
            eprintln!("omarchy-pocket-host: {error}");
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn drivers_reject_facts_they_cannot_honor() {
        let exported = profile::profile().unwrap();
        assert!(supported(exported.clone()).is_ok());
        let mut single = exported.clone();
        single.auxiliary = None;
        let mut motion = exported;
        motion.required_inputs |= InputClasses::MOTION;
        for profile in [single, motion] {
            assert!(supported(profile).is_err());
        }
    }
}
