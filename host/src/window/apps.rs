//! The phone's own apps, for the shell's workspaces (shell/src/phone-apps.ts):
//! which are open and which window is in front, told to the shell as a bridge
//! line when it changes, and one brought to the front when the shell asks:
//!
//! `{"event":"phoneApps","open":[1,2],"names":["sm.puri.Chatty","firefox-esr"],"front":2}`
//!
//! An app's number lasts until it closes. 0 is the shell itself, and `front`
//! is null while neither has the keyboard, as under the lock. A dialog counts
//! as the app it belongs to.
use super::{Events, APP_ID};
use wayland_client::{event_created_child, protocol::wl_seat::WlSeat, Connection, Dispatch, QueueHandle};
use wayland_protocols_wlr::foreign_toplevel::v1::client::{
    zwlr_foreign_toplevel_handle_v1::{self as handle, ZwlrForeignToplevelHandleV1 as Handle},
    zwlr_foreign_toplevel_manager_v1::{self as manager, ZwlrForeignToplevelManagerV1 as Manager},
};

struct App {
    handle: Handle,
    id: u32,
    name: String,
    active: bool,
    parent: Option<Handle>,
    /// the compositor has said all there is about it
    known: bool,
}

#[derive(Default)]
pub struct Apps {
    list: Vec<App>,
    last_id: u32,
    changed: bool,
    told: String,
}

impl Apps {
    /// The app a window belongs to: itself, or for a dialog the window it came from.
    fn owner<'a>(&'a self, mut app: &'a App) -> &'a App {
        // no further than there are windows, should two name each other
        for _ in 0..self.list.len() {
            match app.parent.as_ref().and_then(|parent| self.list.iter().find(|a| a.handle == *parent)) {
                Some(parent) => app = parent,
                None => break,
            }
        }
        app
    }

    /// The line for the shell, when it says something new.
    pub fn news(&mut self) -> Option<String> {
        if !std::mem::take(&mut self.changed) {
            return None;
        }
        let number = |app: &App| if app.name == APP_ID { 0 } else { app.id };
        let known = || self.list.iter().filter(|a| a.known);
        let open: Vec<(u32, &str)> = known().filter(|a| a.name != APP_ID && self.owner(a).id == a.id).map(|a| (a.id, a.name.as_str())).collect();
        let front = known().find(|a| a.active).map_or("null".into(), |a| number(self.owner(a)).to_string());
        let line = line(&open, &front);
        if line == self.told {
            return None;
        }
        self.told.clone_from(&line);
        Some(line)
    }

    /// Asks the compositor to bring an app to the front, or the shell (0).
    pub fn raise(&self, id: u32, seat: &WlSeat) {
        if let Some(app) = self.list.iter().find(|a| if id == 0 { a.name == APP_ID } else { a.id == id }) {
            app.handle.activate(seat);
        }
    }

    /// Asks the app in front to close its window, as a dialog's it is the dialog's.
    pub fn close_front(&self) {
        if let Some(app) = self.list.iter().find(|a| a.known && a.active && a.name != APP_ID) {
            app.handle.close();
        }
    }
}

fn line(open: &[(u32, &str)], front: &str) -> String {
    let (ids, names): (Vec<u32>, Vec<&str>) = open.iter().copied().unzip();
    format!(r#"{{"event":"phoneApps","open":{},"names":{},"front":{front}}}"#, serde_json::json!(ids), serde_json::json!(names))
}

impl Dispatch<Manager, ()> for Events {
    fn event(state: &mut Self, _: &Manager, event: manager::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
        if let manager::Event::Toplevel { toplevel } = event {
            let apps = &mut state.apps;
            apps.last_id += 1;
            apps.list.push(App { handle: toplevel, id: apps.last_id, name: String::new(), active: false, parent: None, known: false });
        }
    }
    event_created_child!(Events, Manager, [manager::EVT_TOPLEVEL_OPCODE => (Handle, ())]);
}

impl Dispatch<Handle, ()> for Events {
    fn event(state: &mut Self, proxy: &Handle, event: handle::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
        let apps = &mut state.apps;
        let Some(at) = apps.list.iter().position(|a| a.handle == *proxy) else { return };
        let app = &mut apps.list[at];
        match event {
            handle::Event::AppId { app_id } => app.name = app_id,
            handle::Event::Parent { parent } => app.parent = parent,
            // an array of native u32s
            handle::Event::State { state } => app.active = state.chunks_exact(4).any(|s| u32::from_ne_bytes([s[0], s[1], s[2], s[3]]) == handle::State::Activated as u32),
            handle::Event::Done => {
                app.known = true;
                apps.changed = true;
                state.woken = true;
            }
            handle::Event::Closed => {
                apps.list.remove(at);
                proxy.destroy();
                apps.changed = true;
                state.woken = true;
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_shell_reads_the_line_as_json() {
        assert_eq!(super::line(&[(1, "a"), (4, "b\"c")], "4"), r#"{"event":"phoneApps","open":[1,4],"names":["a","b\"c"],"front":4}"#);
        assert_eq!(super::line(&[], "null"), r#"{"event":"phoneApps","open":[],"names":[],"front":null}"#);
    }
}
