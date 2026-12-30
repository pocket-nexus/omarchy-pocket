//! GPU presentation on the f9900 phone: its EGL and GLES 2 (a PowerVR GE8322
//! behind libhybris) on one window of the phone's Wayland desktop (window.rs),
//! rendered by pocket-gles2. gpu_android.rs with one window that stays: the
//! auxiliary surface, the applets' touch surfaces' host, has none and draws
//! into the 1x1 pbuffer, which nothing shows.
//!
//! A swap never waits for the display (interval 0): the run loop gives the
//! compositor a frame only once it has taken the one before.
use crate::compositor::Compositor;
use crate::egl::*;
use crate::window::SharedWindow;
use pocket_drivers::*;
use pocket_gles::{ContextAccess, TargetConfig, Viewport};
use std::{cell::RefCell, ffi::{c_char, c_void}, io, path::Path, ptr, rc::Rc};
use wayland_client::Proxy;
use wayland_egl::WlEglSurface;

/// Panels (bit 0 the upper display, bit 1 the lower) whose next present
/// repeats the frame they show: the flush keeps their buffers.
static HELD: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

/// Marks the displays the next present leaves as they are.
pub fn hold(top: bool, bottom: bool) {
    HELD.store(u8::from(top) | (u8::from(bottom) << 1), std::sync::atomic::Ordering::Relaxed);
}

/// What the next present of the window draws: bit 0 the bar over the app in
/// front, bit 1 that alone, for the display does not take the window's frame.
static BAR: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

/// Marks whether the next present draws the bar, and whether the window too.
pub fn draw(bar: bool, window: bool) {
    BAR.store(u8::from(bar) | (u8::from(!window) << 1), std::sync::atomic::Ordering::Relaxed);
}

struct Panel {
    role: DisplayRole,
    size: [u32; 2],
    /// null: no window shows this one
    surface: EGLSurface,
    target: u64,
}

struct Shared {
    display: EGLDisplay,
    context: EGLContext,
    /// keeps the context current while the displays have no windows
    pbuffer: EGLSurface,
    panels: Vec<Panel>,
    /// the window's native half; outlives its surface
    _native: WlEglSurface,
    window: SharedWindow,
}

impl Drop for Shared {
    fn drop(&mut self) {
        unsafe {
            eglMakeCurrent(self.display, ptr::null_mut(), ptr::null_mut(), ptr::null_mut());
            for panel in self.panels.drain(..) {
                if !panel.surface.is_null() {
                    eglDestroySurface(self.display, panel.surface);
                }
            }
            eglDestroySurface(self.display, self.pbuffer);
            eglDestroyContext(self.display, self.context);
            eglTerminate(self.display);
        }
    }
}

/// The renderer's view of EGL: the context, each display's window surface
/// (or the pbuffer while it has none).
pub struct Context {
    shared: Rc<RefCell<Shared>>,
}

unsafe impl ContextAccess for Context {
    type NativeTarget = usize;
    fn ensure_current(&mut self) -> Result<(), RenderError> {
        let s = self.shared.borrow();
        if unsafe { eglGetCurrentContext() } == s.context {
            return Ok(());
        }
        if unsafe { eglMakeCurrent(s.display, s.pbuffer, s.pbuffer, s.context) } == 1 {
            Ok(())
        } else {
            Err(RenderError::Failed)
        }
    }
    fn bind_target(&mut self, panel: &usize) -> Result<(), RenderError> {
        let s = self.shared.borrow();
        let surface = s.panels.get(*panel).ok_or(RenderError::InvalidFrame)?.surface;
        // a display without a window draws into the 1x1 pbuffer: nothing shows it
        let surface = if surface.is_null() { s.pbuffer } else { surface };
        if unsafe { eglMakeCurrent(s.display, surface, surface, s.context) } == 1 {
            // an app's renderer leaves its framebuffer bound on the shared context
            unsafe { glBindFramebuffer(GL_FRAMEBUFFER, 0) };
            Ok(())
        } else {
            Err(RenderError::Failed)
        }
    }
}

type Driver = pocket_gles2::Renderer<Context>;

/// Glyph pages are 512 x 512 luminance-alpha textures (512 KB) at most, and a
/// frame pins every page it draws from: a face of the system font has five at
/// its largest (1 MiB of cells), beside the shell's own fonts, whose density 3
/// glyphs take more of a page than the RG DS Plus's density 2. 24 MB is 48
/// pages.
const GLYPH_CACHE: pocket_gles::CacheLimits = pocket_gles::CacheLimits::new(512, 96 * 1024 * 1024, 128, 24 * 1024 * 1024);

/// Every holder declares `driver` before `shared`: fields drop in order, so
/// the GLES objects go while the EGL context and surfaces still exist.
pub struct Renderer {
    driver: Rc<RefCell<Driver>>,
    _shared: Rc<RefCell<Shared>>,
}
impl pocket_drivers::Renderer for Renderer {
    type Submission = pocket_gles::Submission;
    fn descriptor(&self) -> RendererDescriptor {
        pocket_drivers::Renderer::descriptor(&*self.driver.borrow())
    }
    fn render(&mut self, frame: &mut FrameInput<'_>) -> Result<Self::Submission, RenderError> {
        self.driver.borrow_mut().render(frame)
    }
    fn wait(&mut self, token: &Self::Submission) -> Result<(), RenderError> {
        self.driver.borrow_mut().wait(token)
    }
    fn retire(&mut self, token: Self::Submission) {
        self.driver.borrow_mut().retire(token);
    }
}

pub struct Display {
    driver: Rc<RefCell<Driver>>,
    shared: Rc<RefCell<Shared>>,
    index: usize,
    sequence: u64,
}

impl DisplayOutput for Display {
    type Token = u64;
    fn descriptor(&self) -> DisplayDescriptor {
        let shared = self.shared.borrow();
        let panel = &shared.panels[self.index];
        let mut d = DisplayDescriptor::new(panel.role, panel.size[0], panel.size[1], PixelFormat::Rgba8888, panel.size[0] as usize * 4, TargetOwnership::DeviceOwned);
        d.double_buffered = true;
        d.vsync = VsyncSource::Display;
        // the present that draws a frame swaps it too (GL keeps the order):
        // else the next one would, and the last frame before a rest wait for it
        d.queued_flush = true;
        d
    }
    fn acquire(&mut self, region: Rect) -> Result<Target<'_>, DisplayError> {
        let shared = self.shared.borrow();
        let panel = &shared.panels[self.index];
        if region != Rect::new(0, 0, panel.size[0], panel.size[1]) {
            return Err(DisplayError::InvalidTarget);
        }
        self.driver.borrow().target(panel.target).map(Target::DeviceOwned).map_err(|_| DisplayError::Failed)
    }
    fn flush(&mut self, _: &[Rect]) -> Result<u64, DisplayError> {
        let shared = self.shared.borrow();
        let (display, context) = (shared.display, shared.context);
        let panel = &shared.panels[self.index];
        let held = HELD.load(std::sync::atomic::Ordering::Relaxed) & (1 << self.index) != 0;
        if !held && !panel.surface.is_null() {
            unsafe {
                // presentation renders every display before flushing any
                if eglMakeCurrent(display, panel.surface, panel.surface, context) != 1 {
                    eprintln!("omarchy-pocket: display {} make current: EGL error {:#x}", self.index, eglGetError());
                    return Err(DisplayError::Failed);
                }
                capture(panel.size);
                let wanted = BAR.load(std::sync::atomic::Ordering::Relaxed);
                if wanted & 1 != 0 {
                    bar(panel.size, &mut shared.window.borrow_mut());
                }
                if wanted & 2 == 0 {
                    shared.window.borrow_mut().give();
                    if eglSwapBuffers(display, panel.surface) != 1 {
                        eprintln!("omarchy-pocket: display {} swap: EGL error {:#x}", self.index, eglGetError());
                        return Err(DisplayError::Failed);
                    }
                }
            }
        }
        self.sequence += 1;
        Ok(self.sequence)
    }
    fn wait(&mut self, token: u64) -> Result<(), DisplayError> {
        if token != self.sequence {
            return Err(DisplayError::InvalidTarget);
        }
        Ok(())
    }
    fn vsync(&mut self) -> VsyncSource {
        VsyncSource::Display
    }
}

/// The frame's top rows on the bar over the app in front (window/bar.rs).
fn bar(size: [u32; 2], window: &mut crate::window::Window) {
    let [width, height] = window.bar_size();
    let mut pixels = vec![0u8; width as usize * height as usize * 4];
    unsafe { glReadPixels(0, (size[1] - height) as i32, width as i32, height as i32, GL_RGBA, GL_UNSIGNED_BYTE, pixels.as_mut_ptr().cast()) };
    if let Err(e) = window.draw_bar(&pixels) {
        eprintln!("omarchy-pocket: the bar: {e}");
    }
}

/// While /tmp/pocket-shot exists, the next frame is read back before its swap
/// into /tmp/pocket-shot-0.rgba, bottom row first, and the trigger goes
/// (gpu.rs does the same on KMS).
fn capture(size: [u32; 2]) {
    const TRIGGER: &str = "/tmp/pocket-shot";
    if !Path::new(TRIGGER).exists() {
        return;
    }
    let mut pixels = vec![0u8; size[0] as usize * size[1] as usize * 4];
    unsafe { glReadPixels(0, 0, size[0] as i32, size[1] as i32, GL_RGBA, GL_UNSIGNED_BYTE, pixels.as_mut_ptr().cast()) };
    let _ = std::fs::write("/tmp/pocket-shot-0.rgba", &pixels);
    let _ = std::fs::remove_file(TRIGGER);
}

/// EGL's display for libwayland's.
unsafe fn platform_display(native: *mut c_void) -> EGLDisplay {
    const EGL_PLATFORM_WAYLAND: u32 = 0x31d8;
    type GetPlatformDisplay = unsafe extern "C" fn(u32, *mut c_void, *const isize) -> EGLDisplay;
    for name in [c"eglGetPlatformDisplay", c"eglGetPlatformDisplayEXT"] {
        let entry = eglGetProcAddress(name.as_ptr() as *const c_char);
        if !entry.is_null() {
            let entry: GetPlatformDisplay = std::mem::transmute(entry);
            let display = entry(EGL_PLATFORM_WAYLAND, native, ptr::null());
            if !display.is_null() {
                return display;
            }
        }
    }
    eglGetDisplay(native)
}

/// EGL on the window's display and a GLES 2 renderer for the shell's two
/// surfaces: the primary on the window, the auxiliary on none.
pub fn open(window: SharedWindow, primary: [u32; 2], auxiliary: [u32; 2]) -> io::Result<(Renderer, Vec<Display>, Compositor)> {
    let display = unsafe { platform_display(window.borrow().display()) };
    let (mut major, mut minor) = (0, 0);
    if display.is_null() || unsafe { eglInitialize(display, &mut major, &mut minor) } != 1 {
        return Err(egl_error("eglInitialize"));
    }
    unsafe { eglBindAPI(EGL_OPENGL_ES_API) };
    let attributes = [
        EGL_SURFACE_TYPE, EGL_WINDOW_BIT | EGL_PBUFFER_BIT,
        EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
        EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 0,
        EGL_NONE,
    ];
    let mut config = ptr::null_mut();
    let mut count = 0;
    if unsafe { eglChooseConfig(display, attributes.as_ptr(), &mut config, 1, &mut count) } != 1 || count < 1 {
        unsafe { eglTerminate(display) };
        return Err(egl_error("no RGB888 window and pbuffer config"));
    }
    let version = [EGL_CONTEXT_CLIENT_VERSION, 2, EGL_NONE];
    let context = unsafe { eglCreateContext(display, config, ptr::null_mut(), version.as_ptr()) };
    if context.is_null() {
        unsafe { eglTerminate(display) };
        return Err(egl_error("eglCreateContext"));
    }
    let one = [EGL_WIDTH, 1, EGL_HEIGHT, 1, EGL_NONE];
    let pbuffer = unsafe { eglCreatePbufferSurface(display, config, one.as_ptr()) };
    if pbuffer.is_null() || unsafe { eglMakeCurrent(display, pbuffer, pbuffer, context) } != 1 {
        unsafe {
            eglDestroyContext(display, context);
            eglTerminate(display);
        }
        return Err(egl_error("pbuffer"));
    }
    let native = WlEglSurface::new(window.borrow().surface().id(), primary[0] as i32, primary[1] as i32).map_err(|e| io::Error::other(format!("the window's buffers: {e}")))?;
    let surface = unsafe { eglCreateWindowSurface(display, config, native.ptr() as *mut c_void, ptr::null()) };
    if surface.is_null() || unsafe { eglMakeCurrent(display, surface, surface, context) } != 1 {
        return Err(egl_error("EGL window surface"));
    }
    unsafe {
        eglSwapInterval(display, 0);
        eglMakeCurrent(display, pbuffer, pbuffer, context);
    }
    let panels = vec![
        Panel { role: DisplayRole::Primary, size: primary, surface, target: 0 },
        Panel { role: DisplayRole::Auxiliary, size: auxiliary, surface: ptr::null_mut(), target: 0 },
    ];
    let shared = Rc::new(RefCell::new(Shared { display, context, pbuffer, panels, _native: native, window }));
    let mut driver = Driver::with_limits(Context { shared: shared.clone() }, GLYPH_CACHE).map_err(|e| io::Error::other(format!("GLES renderer: {e:?}")))?;
    for (index, size) in [primary, auxiliary].into_iter().enumerate() {
        let target = driver
            .register_target(TargetConfig::new(index, size, Viewport::new(0, 0, size[0], size[1]), PixelFormat::Rgba8888))
            .map_err(|e| io::Error::other(format!("GLES target: {e:?}")))?;
        shared.borrow_mut().panels[index].target = target;
    }
    eprintln!("omarchy-pocket: display: EGL {major}.{minor}, GLES 2 renderer on a {}x{} window", primary[0], primary[1]);
    let driver = Rc::new(RefCell::new(driver));
    let displays = (0..2).map(|index| Display { driver: driver.clone(), shared: shared.clone(), index, sequence: 0 }).collect();
    let shell = driver.clone();
    let compositor = Compositor::new(
        Box::new(move |handle, texture| shell.borrow_mut().set_external_texture(handle, texture)),
        display,
        context,
        pbuffer,
        shared.clone(),
    );
    Ok((Renderer { driver, _shared: shared }, displays, compositor))
}
