//! The program without the panels and inputs: scripted buttons and taps, and
//! two in-memory XRGB8888 panels with the device's geometry behind the same
//! KMS display type the device uses (pocket_linux_drm::Display).
//!
//! A script is a list of `<tick>:<event>` words. An event is a button name
//! (`UP`, `DOWN`, `LEFT`, `RIGHT`, `START`, `SELECT`, `CROSS`, `CIRCLE`,
//! `SQUARE`, `TRIANGLE`, `LTRIGGER`, `RTRIGGER`, `ZL`, `ZR`), a tap on the
//! touch panel at logical `x,y` (`tap@256,190`), both held for two ticks, or
//! `shot`, which writes both panels after that tick to `<dir>/<tick>-top.xrgb`
//! and `<dir>/<tick>-bottom.xrgb` (rows of little-endian XRGB8888, no
//! padding). `START*30` holds a button for 30 ticks, `drag@x,y,x,y` moves a
//! finger between two points in twelve, `text=ls` types characters and
//! `key=Control+c` presses a key named as KeyboardEvent.key names it. The
//! program exits after the last event. Touch lands on the lower panel, or on
//! the only one of a device that has one (f9900).
use pocket_drivers::{Contact, DisplayRole, InputClasses, InputFrameBuilder, InputSource, Rect, TextEvent};
use pocket_linux_drm::{Display, Scanout};
use pocket_runtime::{RendererId, Runtime};
use pocket_spec::btn;
use std::{cell::Cell, cell::RefCell, error::Error, io, path::PathBuf, rc::Rc};

const HOLD_TICKS: u32 = 2;
const DRAG_TICKS: u32 = 12;

enum Event {
    /// a button and the ticks it is held
    Press(u32, u32),
    Tap(f32, f32),
    /// a finger from the first point to the second
    Drag([f32; 4]),
    Text(TextEvent),
    Shot,
}

/// A panel in memory: a flip copies the damaged rows into `screen` and
/// completes at once.
struct Panel {
    screen: Rc<RefCell<Vec<u8>>>,
    width: usize,
}

impl Scanout for Panel {
    fn present(&mut self, _: usize, pixels: &[u8], damage: &[Rect]) -> io::Result<()> {
        let mut screen = self.screen.borrow_mut();
        let pitch = self.width * 4;
        for r in damage {
            for y in r.y as usize..(r.y + r.height) as usize {
                let at = y * pitch + r.x as usize * 4;
                let len = r.width as usize * 4;
                screen[at..at + len].copy_from_slice(&pixels[at..at + len]);
            }
        }
        Ok(())
    }
    fn wait(&mut self) -> io::Result<()> {
        Ok(())
    }
    fn stop(&mut self) {}
}

struct Script {
    tick: Rc<Cell<u32>>,
    /// (tick, button, ticks held)
    presses: Vec<(u32, u32, u32)>,
    /// (tick, ticks held, from x, y, to x, y)
    fingers: Vec<(u32, u32, [f32; 4])>,
    texts: Vec<(u32, TextEvent)>,
    /// the surface the touch panel lies on
    surface: u32,
}

impl InputSource for Script {
    fn classes(&self) -> InputClasses {
        InputClasses::from_bits(InputClasses::BUTTONS.bits() | InputClasses::CONTACT.bits() | InputClasses::TEXT.bits())
    }
    fn poll(&mut self, frame: &mut InputFrameBuilder) {
        let tick = self.tick.get();
        for (at, mask, ticks) in &self.presses {
            if (*at..at + ticks).contains(&tick) {
                frame.buttons |= mask;
            }
        }
        for (at, ticks, [x0, y0, x1, y1]) in &self.fingers {
            if (*at..at + ticks).contains(&tick) {
                let part = (tick - at) as f32 / (ticks - 1).max(1) as f32;
                frame.contacts.push(Contact {
                    surface: self.surface as _,
                    id: 0,
                    x: x0 + (x1 - x0) * part,
                    y: y0 + (y1 - y0) * part,
                    cancelled: false,
                });
            }
        }
        frame.text.extend(self.texts.iter().filter(|(at, _)| *at == tick).map(|(_, event)| event.clone()));
    }
}

pub struct Shot {
    tick: Rc<Cell<u32>>,
    shots: Vec<u32>,
    last: u32,
    directory: PathBuf,
    screens: [Rc<RefCell<Vec<u8>>>; 2],
}

fn button(name: &str) -> Option<u32> {
    Some(match name {
        "UP" => btn::UP,
        "DOWN" => btn::DOWN,
        "LEFT" => btn::LEFT,
        "RIGHT" => btn::RIGHT,
        "START" => btn::START,
        "SELECT" => btn::SELECT,
        "CROSS" => btn::CROSS,
        "CIRCLE" => btn::CIRCLE,
        "SQUARE" => btn::SQUARE,
        "TRIANGLE" => btn::TRIANGLE,
        "LTRIGGER" => btn::LTRIGGER,
        "RTRIGGER" => btn::RTRIGGER,
        "ZL" => btn::ZL,
        "ZR" => btn::ZR,
        _ => return None,
    })
}

fn parse(script: &str, extent: [u32; 2]) -> Result<Vec<(u32, Event)>, String> {
    let point = |word: &str, x: f32, y: f32| {
        if (0.0..extent[0] as f32).contains(&x) && (0.0..extent[1] as f32).contains(&y) {
            return Ok(());
        }
        Err(format!("{word}: outside the touch panel's {}x{}", extent[0], extent[1]))
    };
    let numbers = |list: &str| list.split(',').map(|n| n.parse::<f32>().ok()).collect::<Option<Vec<f32>>>();
    script
        .split_whitespace()
        .map(|word| {
            let (tick, name) = word
                .split_once(':')
                .ok_or_else(|| format!("{word}: not <tick>:<event>"))?;
            let tick: u32 = tick.parse().map_err(|_| format!("{word}: bad tick"))?;
            let event = if name == "shot" {
                Event::Shot
            } else if let Some(at) = name.strip_prefix("tap@") {
                let Some(&[x, y]) = numbers(at).as_deref() else {
                    return Err(format!("{word}: tap@x,y needs two numbers"));
                };
                point(word, x, y)?;
                Event::Tap(x, y)
            } else if let Some(at) = name.strip_prefix("drag@") {
                let Some(&[x0, y0, x1, y1]) = numbers(at).as_deref() else {
                    return Err(format!("{word}: drag@x,y,x,y needs four numbers"));
                };
                point(word, x0, y0)?;
                point(word, x1, y1)?;
                Event::Drag([x0, y0, x1, y1])
            } else if let Some(text) = name.strip_prefix("text=") {
                Event::Text(TextEvent::Commit(text.into()))
            } else if let Some(key) = name.strip_prefix("key=") {
                Event::Text(TextEvent::Key { key: key.into(), pressed: true, repeat: false })
            } else {
                let (name, ticks) = match name.split_once('*') {
                    Some((name, ticks)) => (name, ticks.parse().map_err(|_| format!("{word}: bad hold"))?),
                    None => (name, HOLD_TICKS),
                };
                Event::Press(button(name).ok_or_else(|| format!("{word}: unknown button"))?, ticks)
            };
            Ok((tick, event))
        })
        .collect()
}

pub fn attach(
    runtime: &mut Runtime,
    renderer: RendererId,
    sizes: [[u32; 2]; 2],
    // the surface touch lands on, and its logical size
    (surface, extent): (u32, [u32; 2]),
    directory: PathBuf,
    script: &str,
) -> Result<Shot, Box<dyn Error>> {
    let events = parse(script, extent)?;
    if events.is_empty() {
        return Err("--shot needs a --script with at least one event".into());
    }
    std::fs::create_dir_all(&directory)?;
    let mut screens = Vec::new();
    for (size, role) in sizes
        .into_iter()
        .zip([DisplayRole::Primary, DisplayRole::Auxiliary])
    {
        let screen = Rc::new(RefCell::new(vec![
            0u8;
            size[0] as usize * size[1] as usize * 4
        ]));
        let panel = Panel {
            screen: screen.clone(),
            width: size[0] as usize,
        };
        runtime
            .add_display(Display::new(panel, size)?.with_role(role), renderer)
            .map_err(|e| format!("{e:?}"))?;
        screens.push(screen);
    }
    let tick = Rc::new(Cell::new(0));
    let (mut presses, mut fingers, mut texts, mut shots, mut last) = (Vec::new(), Vec::new(), Vec::new(), Vec::new(), 0);
    for (at, event) in events {
        last = last.max(at);
        match event {
            Event::Press(mask, ticks) => presses.push((at, mask, ticks)),
            Event::Tap(x, y) => fingers.push((at, HOLD_TICKS, [x, y, x, y])),
            Event::Drag(path) => fingers.push((at, DRAG_TICKS, path)),
            Event::Text(event) => texts.push((at, event)),
            Event::Shot => shots.push(at),
        }
    }
    runtime
        .add_input_source(Box::new(Script {
            tick: tick.clone(),
            presses,
            fingers,
            texts,
            surface,
        }))
        .map_err(|e| format!("{e:?}"))?;
    let [a, b]: [_; 2] = screens.try_into().unwrap();
    Ok(Shot {
        tick,
        shots,
        last,
        directory,
        screens: [a, b],
    })
}

impl Shot {
    /// False once the script's last event has run.
    pub fn before_tick(&mut self) -> bool {
        self.tick.get() <= self.last
    }

    pub fn after_tick(&mut self) -> io::Result<()> {
        let tick = self.tick.get();
        if self.shots.contains(&tick) {
            for (name, screen) in ["top", "bottom"].iter().zip(&self.screens) {
                std::fs::write(
                    self.directory.join(format!("{tick}-{name}.xrgb")),
                    &*screen.borrow(),
                )?;
            }
        }
        self.tick.set(tick + 1);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_script_names_ticks_buttons_taps_and_shots() {
        let events = parse("3:DOWN 9:ZL*30 10:tap@256,190 12:shot 14:drag@1,2,3,4 15:key=Control+c 16:text=ls", [512, 384]).unwrap();
        assert!(matches!(events[0], (3, Event::Press(mask, HOLD_TICKS)) if mask == btn::DOWN));
        assert!(matches!(events[1], (9, Event::Press(mask, 30)) if mask == btn::ZL));
        assert!(matches!(events[2], (10, Event::Tap(x, y)) if x == 256.0 && y == 190.0));
        assert!(matches!(events[3], (12, Event::Shot)));
        assert!(matches!(events[4], (14, Event::Drag([1.0, 2.0, 3.0, 4.0]))));
        assert!(matches!(&events[5], (15, Event::Text(TextEvent::Key { key, .. })) if key == "Control+c"));
        assert!(matches!(&events[6], (16, Event::Text(TextEvent::Commit(text))) if text == "ls"));
        assert!(parse("4:JUMP", [512, 384]).is_err());
        assert!(parse("4:tap@600,10", [512, 384]).is_err());
        assert!(parse("DOWN", [512, 384]).is_err());
    }
}
