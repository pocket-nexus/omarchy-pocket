//! The phone's open apps, for Omarchy's menu on the f9900: `--windows list`
//! prints them, `--windows focus ID` brings one to the front, `--windows close
//! ID` asks it to close, `--windows any` exits 0 when there is one, `--windows
//! front` brings Omarchy itself back. Phosh's
//! overview, where they were switched and closed, is behind Omarchy, and a
//! phone app has no close button of its own.
//!
//! An ID is the app's id and its place among that app's windows ("firefox:0"):
//! the compositor lists windows in the order they opened.
use std::{collections::HashMap, error::Error};
use wayland_client::{
    event_created_child,
    globals::{registry_queue_init, GlobalListContents},
    protocol::{wl_registry::WlRegistry, wl_seat::WlSeat},
    Connection, Dispatch, Proxy, QueueHandle,
};
use wayland_protocols_wlr::foreign_toplevel::v1::client::{
    zwlr_foreign_toplevel_handle_v1::{self as handle, ZwlrForeignToplevelHandleV1 as Handle},
    zwlr_foreign_toplevel_manager_v1::{self as manager, ZwlrForeignToplevelManagerV1 as Manager},
};

struct Window {
    handle: Handle,
    app: String,
    title: String,
}

#[derive(Default)]
struct Windows(Vec<Window>);

impl Windows {
    /// The phone's apps by ID; the shell itself is not one.
    fn apps(&self) -> Vec<(String, &Window)> {
        let mut seen = HashMap::<&str, usize>::new();
        self.0
            .iter()
            .filter(|w| !w.app.is_empty() && w.app != crate::window::APP_ID)
            .map(|w| {
                let n = seen.entry(w.app.as_str()).or_default();
                *n += 1;
                (format!("{}:{}", w.app, *n - 1), w)
            })
            .collect()
    }
}

/// Runs one of the commands; the program's exit code.
pub fn run(command: &str, id: &str) -> Result<i32, Box<dyn Error>> {
    let connection = Connection::connect_to_env()?;
    let (globals, mut queue) = registry_queue_init::<Windows>(&connection)?;
    let events = queue.handle();
    let _manager: Manager = globals.bind(&events, 1..=1, ())?;
    let seat: WlSeat = globals.bind(&events, 1..=1, ())?;
    let mut windows = Windows::default();
    // the windows, then what each one is
    queue.roundtrip(&mut windows)?;
    queue.roundtrip(&mut windows)?;
    let apps = windows.apps();
    match command {
        "any" => return Ok(apps.is_empty() as i32),
        "list" => {
            for (id, window) in &apps {
                let title = window.title.replace(['\t', '\n'], " ");
                println!("{id}\t{}", if title.trim().is_empty() { &window.app } else { title.trim() });
            }
        }
        "front" => {
            let Some(shell) = windows.0.iter().find(|w| w.app == crate::window::APP_ID) else { return Ok(1) };
            shell.handle.activate(&seat);
            queue.roundtrip(&mut windows)?;
        }
        "focus" | "close" => {
            let Some((_, window)) = apps.iter().find(|(i, _)| i == id) else {
                eprintln!("no open app {id}");
                return Ok(1);
            };
            if command == "focus" { window.handle.activate(&seat) } else { window.handle.close() }
            queue.roundtrip(&mut windows)?;
        }
        _ => return Err(format!("--windows list | any | front | focus ID | close ID, not {command}").into()),
    }
    Ok(0)
}

impl Dispatch<WlRegistry, GlobalListContents> for Windows {
    fn event(_: &mut Self, _: &WlRegistry, _: <WlRegistry as Proxy>::Event, _: &GlobalListContents, _: &Connection, _: &QueueHandle<Self>) {}
}

impl Dispatch<WlSeat, ()> for Windows {
    fn event(_: &mut Self, _: &WlSeat, _: <WlSeat as Proxy>::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {}
}

impl Dispatch<Manager, ()> for Windows {
    fn event(state: &mut Self, _: &Manager, event: manager::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
        if let manager::Event::Toplevel { toplevel } = event {
            state.0.push(Window { handle: toplevel, app: String::new(), title: String::new() });
        }
    }
    event_created_child!(Windows, Manager, [manager::EVT_TOPLEVEL_OPCODE => (Handle, ())]);
}

impl Dispatch<Handle, ()> for Windows {
    fn event(state: &mut Self, proxy: &Handle, event: handle::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
        let Some(at) = state.0.iter().position(|w| w.handle == *proxy) else { return };
        match event {
            handle::Event::Title { title } => state.0[at].title = title,
            handle::Event::AppId { app_id } => state.0[at].app = app_id,
            handle::Event::Closed => {
                state.0.remove(at);
                proxy.destroy();
            }
            _ => {}
        }
    }
}
