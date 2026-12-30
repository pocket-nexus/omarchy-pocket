//! What the f9900 phone's window hands the shell, and when: the seat's keys
//! and fingers between two ticks, and the times ticks fall on (window.rs
//! holds the Wayland side).
//!
//! The phone's keyboard reaches a Wayland client as a US one whose arrows,
//! Enter, Tab, Escape and Home are its trackpad, Menu and Back keys. Its Phone
//! key arrives as the right Alt: here it is START, the uConsole's SUPER key
//! (held with a letter it commands the windows, tapped it opens the menu).
use crate::uconsole::{repeats, Keys};
use pocket_drivers::{CancelledContact, Contact, InputClasses, InputFrameBuilder, InputSource};
use pocket_spec::btn;
use std::{
    cell::RefCell,
    rc::Rc,
    time::{Duration, Instant},
};

/// KEY_RIGHTALT: the Phone key.
const PHONE_KEY: u32 = 100;
/// KEY_LEFTMETA: SUPER as a plain modifier.
const SUPER_KEY: u16 = 125;

struct Finger {
    /// the seat's id for it; `None` once the finger is up
    seat: Option<i32>,
    id: u32,
    at: [f32; 2],
    seen: bool,
}

pub struct Seat {
    /// (code, value) as evdev counts them: 1 down, 2 repeat, 0 up
    events: Vec<(u16, i32)>,
    keys: Keys,
    /// keys down now, in the order they went down
    down: Vec<u16>,
    phone: bool,
    /// the Phone key went down since the last sample
    phone_tapped: bool,
    /// the Phone key came down in another window and is still held: SUPER, and no tap when it goes up
    phone_carried: bool,
    /// the key that repeats and when next
    repeat: Option<(u16, Instant)>,
    /// the compositor's delay before a held key repeats, and the time between two
    rate: (Duration, Duration),
    fingers: Vec<Finger>,
    cancelled: Vec<u32>,
}

impl Default for Seat {
    fn default() -> Self {
        Self {
            events: Vec::new(),
            keys: Keys::default(),
            down: Vec::new(),
            phone: false,
            phone_tapped: false,
            phone_carried: false,
            repeat: None,
            rate: (Duration::from_millis(400), Duration::from_millis(40)),
            fingers: Vec::new(),
            cancelled: Vec::new(),
        }
    }
}

impl Seat {
    /// wl_keyboard's repeat_info: keys a second (0: none) and the delay in ms.
    pub fn repeat_info(&mut self, rate: i32, delay: i32) {
        let period = if rate > 0 { Duration::from_secs(1) / rate as u32 } else { Duration::MAX };
        self.rate = (Duration::from_millis(delay.max(0) as u64), period);
    }

    pub fn key(&mut self, code: u32, pressed: bool, now: Instant) {
        if code == PHONE_KEY {
            if self.drop_carried() && !pressed {
                return;
            }
            self.phone = pressed;
            self.phone_tapped |= pressed;
            return;
        }
        let Ok(code) = u16::try_from(code) else { return };
        self.down.retain(|k| *k != code);
        if pressed {
            self.down.push(code);
        }
        self.events.push((code, i32::from(pressed)));
        if pressed && repeats(code) && self.rate.1 != Duration::MAX {
            self.repeat = Some((code, now + self.rate.0));
        } else if self.repeat.is_some_and(|(held, _)| held == code) {
            self.repeat = None;
        }
    }

    /// The keyboard came from another window with `held` down. A shortcut there
    /// (f9900/phosh) brings the shell forward while the Phone key is still held.
    pub fn enter(&mut self, held: impl IntoIterator<Item = u32>) {
        if held.into_iter().any(|code| code == PHONE_KEY) && !self.phone && !self.phone_carried {
            self.phone_carried = true;
            self.events.push((SUPER_KEY, 1));
        }
    }

    fn drop_carried(&mut self) -> bool {
        let carried = std::mem::take(&mut self.phone_carried);
        if carried {
            self.events.push((SUPER_KEY, 0));
        }
        carried
    }

    /// The keyboard went to another window: nothing is held here any more.
    pub fn release_keys(&mut self) {
        self.drop_carried();
        for code in std::mem::take(&mut self.down) {
            self.events.push((code, 0));
        }
        self.repeat = None;
        self.phone = false;
    }

    pub fn touch_down(&mut self, seat: i32, at: [f32; 2]) {
        self.touch_up(seat);
        // the lowest id no finger holds: a lifted one keeps its own until the
        // shell has seen it end
        if let Some(id) = (0..10).find(|id| self.fingers.iter().all(|f| f.id != *id)) {
            self.fingers.push(Finger { seat: Some(seat), id, at, seen: false });
        }
    }

    pub fn touch_move(&mut self, seat: i32, at: [f32; 2]) {
        if let Some(finger) = self.fingers.iter_mut().find(|f| f.seat == Some(seat)) {
            finger.at = at;
        }
    }

    pub fn touch_up(&mut self, seat: i32) {
        if let Some(finger) = self.fingers.iter_mut().find(|f| f.seat == Some(seat)) {
            finger.seat = None;
        }
    }

    /// The phone's own desktop took the gesture (its home bar's swipe). A
    /// finger already lifted ended as itself: its tap still counts.
    pub fn touch_cancel(&mut self) {
        self.cancelled.extend(self.fingers.iter().filter(|f| f.seat.is_some() && f.seen).map(|f| f.id));
        self.fingers.retain(|f| f.seat.is_none());
    }

    /// Whether something is held or waits to be sampled.
    pub fn busy(&self) -> bool {
        !self.events.is_empty() || !self.down.is_empty() || self.phone || self.phone_tapped || self.phone_carried || !self.fingers.is_empty() || !self.cancelled.is_empty()
    }

    fn sample(&mut self, frame: &mut InputFrameBuilder, now: Instant) {
        if let Some((code, due)) = self.repeat.as_mut() {
            if now >= *due {
                self.events.push((*code, 2));
                // a late tick repeats once, not once for each it missed
                *due = now + self.rate.1;
            }
        }
        for (code, value) in std::mem::take(&mut self.events) {
            self.keys.key(code, value, frame);
        }
        frame.buttons |= self.keys.buttons();
        if self.phone || std::mem::take(&mut self.phone_tapped) {
            self.phone_tapped = false;
            frame.buttons |= btn::START;
        }
        self.fingers.retain(|f| f.seat.is_some() || !f.seen);
        for finger in &mut self.fingers {
            finger.seen = true;
            frame.contacts.push(Contact { surface: 0, id: finger.id, x: finger.at[0], y: finger.at[1], cancelled: false });
        }
        for id in self.cancelled.drain(..) {
            frame.cancelled.push(CancelledContact { surface: 0, id });
        }
    }
}

pub type SharedSeat = Rc<RefCell<Seat>>;

/// The seat as the runtime's input source.
pub struct Input(pub SharedSeat);

impl InputSource for Input {
    fn classes(&self) -> InputClasses {
        InputClasses::from_bits(InputClasses::BUTTONS.bits() | InputClasses::CONTACT.bits() | InputClasses::TEXT.bits())
    }
    fn poll(&mut self, frame: &mut InputFrameBuilder) {
        self.0.borrow_mut().sample(frame, Instant::now());
    }
}

/// How fast the shell ticks. A phone is on all day: the shell runs at the
/// display's rate while something moves or is touched, slows down once nothing
/// has for a while (its toasts and fades, counted in ticks, are over by then),
/// and only keeps up with its daemon while no one can see it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rate {
    Full,
    Idle,
    Hidden,
}

pub struct Pace {
    period: Duration,
    /// when the next full-rate tick is due
    due: Instant,
    ticked: Instant,
    /// the last tick something happened on
    active: Instant,
}

impl Pace {
    const SETTLE: Duration = Duration::from_secs(8);
    const IDLE: Duration = Duration::from_millis(100);
    const HIDDEN: Duration = Duration::from_millis(500);

    pub fn new(hz: u32, now: Instant) -> Self {
        Self { period: Duration::from_secs(1) / hz.max(1), due: now, ticked: now, active: now }
    }

    pub fn period(&self) -> Duration {
        self.period
    }

    pub fn rate(&self, hidden: bool, now: Instant) -> Rate {
        if hidden {
            Rate::Hidden
        } else if now.saturating_duration_since(self.active) < Self::SETTLE {
            Rate::Full
        } else {
            Rate::Idle
        }
    }

    /// Time left before the next tick. A frame callback up to an eighth of a
    /// period early is on time: the display's clock and this one drift apart.
    pub fn wait(&self, rate: Rate, now: Instant) -> Duration {
        let due = match rate {
            Rate::Full => self.due - self.period / 8,
            Rate::Idle => self.ticked + Self::IDLE,
            Rate::Hidden => self.ticked + Self::HIDDEN,
        };
        due.saturating_duration_since(now)
    }

    /// A tick at `now`. A late one moves the grid, so no burst follows it.
    pub fn tick(&mut self, now: Instant) {
        self.ticked = now;
        self.due = (self.due + self.period).max(now + self.period / 2);
    }

    /// Something moved, was touched or arrived.
    pub fn wake(&mut self, now: Instant) {
        self.active = now;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pocket_drivers::TextEvent;

    const MS: Duration = Duration::from_millis(1);

    fn sample(seat: &mut Seat, now: Instant) -> InputFrameBuilder {
        let mut frame = InputFrameBuilder::new();
        seat.sample(&mut frame, now);
        frame
    }

    fn texts(frame: &InputFrameBuilder) -> Vec<String> {
        frame
            .text
            .iter()
            .map(|e| match e {
                TextEvent::Commit(t) => t.clone(),
                TextEvent::Key { key, pressed, repeat } => format!("{}{key}", if *repeat { "again " } else if *pressed { "down " } else { "up " }),
                _ => String::new(),
            })
            .collect()
    }

    #[test]
    fn the_phone_key_is_super_and_leaves_letters_as_they_are() {
        let (mut seat, now) = (Seat::default(), Instant::now());
        seat.key(100, true, now);
        seat.key(37, true, now); // k
        let frame = sample(&mut seat, now);
        assert_eq!(frame.buttons, btn::START);
        assert_eq!(texts(&frame), ["k"]);
        seat.key(37, false, now);
        seat.key(100, false, now);
        assert_eq!(sample(&mut seat, now).buttons, 0);
    }

    #[test]
    fn a_tap_between_two_ticks_is_reported_once() {
        let (mut seat, now) = (Seat::default(), Instant::now());
        for code in [100, 103] {
            seat.key(code, true, now);
            seat.key(code, false, now);
        }
        seat.touch_down(3, [10.0, 20.0]);
        seat.touch_up(3);
        assert!(seat.busy());
        let frame = sample(&mut seat, now);
        assert_eq!(frame.buttons, btn::START | btn::UP);
        assert_eq!((frame.contacts.len(), frame.contacts[0].x, frame.contacts[0].y), (1, 10.0, 20.0));
        let frame = sample(&mut seat, now);
        assert!(frame.buttons == 0 && frame.contacts.is_empty() && frame.cancelled.is_empty());
        assert!(!seat.busy());
    }

    #[test]
    fn a_held_key_repeats_after_the_delay_until_it_is_released() {
        let (mut seat, start) = (Seat::default(), Instant::now());
        seat.repeat_info(25, 400);
        seat.key(14, true, start); // backspace
        assert_eq!(texts(&sample(&mut seat, start)), ["down Backspace"]);
        assert!(texts(&sample(&mut seat, start + 390 * MS)).is_empty());
        assert_eq!(texts(&sample(&mut seat, start + 400 * MS)), ["again Backspace"]);
        assert!(texts(&sample(&mut seat, start + 420 * MS)).is_empty());
        assert_eq!(texts(&sample(&mut seat, start + 2000 * MS)), ["again Backspace"]);
        seat.key(14, false, start + 2001 * MS);
        assert_eq!(texts(&sample(&mut seat, start + 3000 * MS)), ["up Backspace"]);
    }

    #[test]
    fn a_window_that_loses_the_keyboard_holds_nothing() {
        let (mut seat, now) = (Seat::default(), Instant::now());
        for code in [29, 100, 105] {
            seat.key(code, true, now);
        }
        sample(&mut seat, now);
        seat.release_keys();
        let frame = sample(&mut seat, now + Duration::from_secs(5));
        assert_eq!(frame.buttons, 0);
        assert_eq!(texts(&frame), ["up Control", "up ArrowLeft"]);
        assert!(!seat.busy());
    }

    #[test]
    fn the_phone_key_held_from_another_window_is_super_until_it_goes_up() {
        let (mut seat, now) = (Seat::default(), Instant::now());
        seat.enter([2, 100]);
        seat.key(3, true, now); // 2
        let frame = sample(&mut seat, now);
        assert_eq!((frame.buttons, texts(&frame)), (0, vec!["down Meta".to_owned(), "down Meta+2".to_owned()]));
        seat.key(3, false, now);
        seat.key(100, false, now);
        let frame = sample(&mut seat, now);
        assert_eq!((frame.buttons, texts(&frame).last().map(String::as_str)), (0, Some("up Meta")));
        assert!(!seat.busy());
        // its next press is one of its own
        seat.key(100, true, now);
        assert_eq!(sample(&mut seat, now).buttons, btn::START);
        // and the keyboard may leave again first
        seat.release_keys();
        seat.enter([100]);
        seat.release_keys();
        assert_eq!(texts(&sample(&mut seat, now)), ["down Meta", "up Meta"]);
    }

    #[test]
    fn a_new_finger_never_takes_the_id_of_one_not_yet_seen_to_end() {
        let (mut seat, now) = (Seat::default(), Instant::now());
        seat.touch_down(0, [1.0, 1.0]);
        seat.touch_up(0);
        seat.touch_down(0, [2.0, 2.0]);
        let frame = sample(&mut seat, now);
        assert_ne!(frame.contacts[0].id, frame.contacts[1].id);
        seat.touch_cancel();
        assert_eq!(sample(&mut seat, now).cancelled.len(), 1); // the other had ended
    }

    #[test]
    fn ticks_keep_the_cadence_whatever_the_callbacks_do() {
        let start = Instant::now();
        let ticks = |vblank: Duration| {
            let (mut pace, mut now, mut count) = (Pace::new(60, start), start, 0);
            while now < start + 10_000 * MS {
                now += pace.wait(Rate::Full, now);
                pace.tick(now);
                count += 1;
                now += MS;
                if !vblank.is_zero() {
                    let shown = (now - start).as_nanos() / vblank.as_nanos() + 1;
                    now = start + vblank * shown as u32;
                }
            }
            count
        };
        assert!((597..=602).contains(&ticks(Duration::ZERO)));
        assert!((595..=602).contains(&ticks(Duration::from_micros(16_700))));
    }

    #[test]
    fn an_untouched_shell_slows_down_and_wakes_at_once() {
        let start = Instant::now();
        let mut pace = Pace::new(60, start);
        assert_eq!(pace.rate(false, start + 7_000 * MS), Rate::Full);
        let later = start + 9_000 * MS;
        assert_eq!(pace.rate(false, later), Rate::Idle);
        assert_eq!(pace.rate(true, later), Rate::Hidden);
        pace.tick(later);
        assert_eq!(pace.wait(Rate::Idle, later), 100 * MS);
        pace.wake(later);
        assert_eq!(pace.rate(false, later), Rate::Full);
        assert!(pace.wait(Rate::Full, later) <= pace.period());
    }
}
