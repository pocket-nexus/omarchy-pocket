// The Omarchy theme as Phosh wears it on the f9900: the style sheet
// f9900/phosh/omarchy-phosh.c loads into it, and loads again when it changes.
// Phosh's own sheet draws with named colours, so naming them anew covers its
// bars, panel, notifications and prompts; the lock screen (f9900/phosh/
// lockscreen.ui) gets Omarchy's own look on top.

/** `name = "#rrggbb"` lines of a theme's toml. */
export function hexes(toml: string): Record<string, string> {
  return Object.fromEntries([...toml.matchAll(/^\s*([\w-]+)\s*=\s*"(#[0-9a-fA-F]{6})"/gm)].map((m) => [m[1]!, m[2]!]));
}

/** The style sheet for a theme's colors.toml and its shell.lock.toml ("" without one), with `picture`, a file: URL, behind the lock. */
export function phoshStyle(colors: string, lock = "", picture = ""): string {
  const c = hexes(colors);
  const l = hexes(lock);
  const bg = c.background ?? "#1a1b26";
  const fg = c.foreground ?? "#a9b1d6";
  const bright = c.bright_foreground ?? fg;
  const accent = c.accent ?? c.blue ?? fg;
  const raised = c.lighter_background ?? c.selection ?? bg;
  const red = c.red ?? bright;
  const border = l["border-active"] ?? l.border ?? fg;
  const text = l.text ?? fg;
  return `/* written by omarchy-theme-set */
@define-color phosh_fg_color ${bright};
@define-color phosh_bg_color ${bg};
@define-color phosh_borders_color alpha(${fg}, 0.25);
@define-color phosh_notification_bg_color ${raised};
@define-color phosh_action_bg_color ${c.selection ?? raised};
@define-color phosh_activity_bg_color alpha(${bg}, 0.7);
@define-color phosh_splash_bg_color ${bg};
@define-color phosh_splash_fg_color ${bright};
@define-color phosh_button_bg_color ${raised};
@define-color phosh_button_hover_bg_color ${c.selection ?? raised};
@define-color phosh_button_active_bg_color ${c.selection ?? raised};
@define-color theme_selected_bg_color ${accent};
@define-color theme_selected_fg_color ${bg};

/* Omarchy is the home screen: the wallpaper alone shows on the way there */
phosh-home.omarchy phosh-overview, phosh-home.omarchy phosh-overview * { opacity: 0; }
/* a swipe up from the edge still leads there; its line would lie on the app */
phosh-home.omarchy #powerbar { opacity: 0; }
phosh-home.omarchy .phosh-home-bar { background: none; }

/* a notification as Omarchy's mako draws it */
phosh-notification-frame .notification-container { background-color: ${bg}; border: 2px solid ${accent}; border-radius: 0; }
phosh-notification-banner .notification-container { box-shadow: none; }
phosh-notification-banner label { font-size: 22px; }
phosh-notification-banner .message-area label:first-child { font-size: 26px; }
phosh-notification-frame, phosh-notification-frame * { font-family: "JetBrainsMono Nerd Font", monospace; }
phosh-notification-content .message-area image { border-radius: 0; }
phosh-notification-content .actions-area button,
phosh-notification-content .actions-area button:first-child,
phosh-notification-content .actions-area button:last-child,
phosh-notification-content .actions-area button:only-child { border-radius: 0; border-width: 1px 0 0 0; color: ${accent}; }

phosh-top-panel, phosh-lockscreen, phosh-lockscreen button, phosh-lockscreen entry {
  font-family: "JetBrainsMono Nerd Font", monospace;
}

/* what else of the phone shows over Omarchy: its loading screen, volume
   display, prompts, power menu and panel, laid out as the phone has them
   (/etc/phosh/overrides), in the theme's colours and with Omarchy's corners */
phosh-splash.dark, phosh-splash.light { background-color: ${bg}; color: ${bright}; }
phosh-osd-window *, phosh-top-panel *, .phosh-system-modal-dialog, .phosh-system-modal-dialog * { border-radius: 0; }
phosh-osd-window, .phosh-system-modal-dialog { font-family: "JetBrainsMono Nerd Font", monospace; }
#osd-bubble { background-color: ${bg}; color: ${bright}; border: 2px solid ${accent}; box-shadow: none; margin-top: 14px; }
#osd-label { font-size: 22px; }
phosh-osd-window levelbar block.low, phosh-osd-window levelbar block.high, phosh-osd-window levelbar block.full { background-color: ${accent}; min-height: 6px; }
.phosh-system-modal-dialog { background-color: ${bg}; border: 2px solid ${accent}; box-shadow: none; }
.phosh-system-modal-dialog button, .phosh-system-modal-dialog button.f9900-m3-pwr-primary { background: ${raised}; color: ${bright}; border-color: transparent; }
.phosh-system-modal-dialog button:active, .phosh-system-modal-dialog button:hover:active { background: ${accent}; color: ${bg}; }
.phosh-system-modal-dialog label { color: ${bright}; }
.phosh-system-modal-dialog button.f9900-m3-pwr-danger, .phosh-system-modal-dialog .f9900-m3-pwr-lbl-danger { color: ${red}; }
phosh-top-panel-bg, #f9900-drawer-header, .phosh-settings-menu, .phosh-settings-menu > scrolledwindow { background-color: ${bg}; }
#f9900-drawer-header .phosh-topbar-clock { color: ${bright}; }
#f9900-drawer-header .phosh-topbar-date { color: ${fg}; }
button.f9900-top-pill, #phosh-notifications-clear-all-btn, #f9900-bright-overlay, #f9900-audio-settings > box > box:first-child,
#f9900-scale-bright trough, #f9900-audio-settings scale trough { background-color: ${raised}; color: ${bright}; }
#f9900-scale-bright trough > highlight, #f9900-audio-settings scale trough > highlight { background-color: ${accent}; }
.f9900-slider-overlay-left.on-track label, .f9900-slider-overlay-left.on-track image, .f9900-slider-overlay-right.on-track,
#f9900-audio-settings button.phosh-settings-details { color: ${bright}; }
.f9900-slider-overlay-left.on-fill label, .f9900-slider-overlay-left.on-fill image, .f9900-slider-overlay-right.on-fill { color: ${bg}; }
phosh-quick-setting, phosh-quick-setting:disabled { background-color: ${raised}; border-color: transparent; }
phosh-quick-setting button, phosh-quick-setting label, phosh-quick-setting image { color: ${bright}; }
phosh-quick-setting separator { background-color: alpha(${fg}, 0.3); }
phosh-quick-setting:checked, phosh-quick-setting.f9900-pm-balanced, button.f9900-top-pill:checked { background-color: ${accent}; }
phosh-quick-setting.f9900-pm-performance { background-color: ${c.yellow ?? accent}; }
phosh-quick-setting.f9900-pm-powersave { background-color: ${c.green ?? accent}; }
phosh-quick-setting:checked button, phosh-quick-setting:checked label, phosh-quick-setting:checked image,
phosh-quick-setting.f9900-pm-balanced button, phosh-quick-setting.f9900-pm-balanced label, phosh-quick-setting.f9900-pm-balanced image,
phosh-quick-setting.f9900-pm-performance button, phosh-quick-setting.f9900-pm-performance label, phosh-quick-setting.f9900-pm-performance image,
phosh-quick-setting.f9900-pm-powersave button, phosh-quick-setting.f9900-pm-powersave label, phosh-quick-setting.f9900-pm-powersave image,
button.f9900-top-pill:checked, button.f9900-top-pill:checked image, button.f9900-top-pill:checked label { color: ${bg}; }

/* the lock: Omarchy's, over the dimmed wallpaper. Phosh reads its own copy of
   the wallpaper late, and after a start the first lock is left without one */
phosh-lockscreen-bg { background: ${bg}${picture && ` url("${picture}") center / cover no-repeat`}; }
phosh-lockscreen { background-color: alpha(${bg}, 0.85); color: ${fg}; }
phosh-lockscreen * { text-shadow: none; -gtk-icon-shadow: none; border-radius: 0; }
.omarchy-lock { font-size: 54px; color: ${accent}; }
#phosh-lockscreen-clock, .p-small #phosh-lockscreen-clock {
  font-size: 104px; font-weight: 700; color: ${bright}; margin: 0; padding: 0;
}
.p-small #phosh-lockscreen-clock { font-size: 60px; }
#omarchy-clock { font-size: 60px; font-weight: 700; color: ${bright}; }
#phosh-lockscreen-date, .p-small #phosh-lockscreen-date { font-size: 26px; font-weight: 400; color: ${fg}; margin: 0; }
.omarchy-field, .omarchy-field:focus, .omarchy-field:hover, .omarchy-field:active,
.phosh-lockscreen-pin.omarchy-field, .phosh-lockscreen-pin.omarchy-field:focus, .phosh-lockscreen-pin.omarchy-field:disabled {
  font-size: 26px; font-weight: 400;
  color: ${text};
  background: alpha(${bg}, 0.8);
  border: 3px solid ${border};
  border-radius: 0;
  box-shadow: none;
  padding: 0 14px;
}
.omarchy-field:active { border-color: ${accent}; }
.phosh-lockscreen-pin.omarchy-field { caret-color: ${accent}; }
#omarchy-status { font-size: 22px; color: ${fg}; }
phosh-lockscreen .omarchy-submit, phosh-lockscreen .omarchy-back {
  font-size: 24px; font-weight: 700; color: ${accent};
  background: none; border: none; box-shadow: none; padding: 0 28px;
}
phosh-lockscreen .omarchy-submit:disabled { color: alpha(${fg}, 0.35); }
phosh-keypad button { font-family: inherit; color: ${bright}; border-radius: 0; }
phosh-keypad button:active, phosh-keypad button:hover, phosh-keypad button:hover:active { background: ${c.selection ?? raised}; }
phosh-keypad button:focus { background: none; }
phosh-keypad label.digit { font-size: 32px; font-weight: 400; }
`;
}

/** The first line of a fuzzel.ini written here: one of the user's own is left alone. */
export const FUZZEL_MARK = "# written by omarchy-theme-set";

/** The phone's quick launcher (its ALT key with Space, fuzzel) in the theme's
 *  colours, over `base`, the system's own settings for it. */
export function fuzzelStyle(colors: string, base = ""): string {
  const c = hexes(colors);
  const bg = c.background ?? "#1a1b26";
  const fg = c.foreground ?? "#a9b1d6";
  const bright = c.bright_foreground ?? fg;
  const accent = c.accent ?? c.blue ?? fg;
  const raised = c.selection ?? c.lighter_background ?? bg;
  const as = (colour: string) => `${colour.slice(1)}ff`;
  return `${FUZZEL_MARK}
[main]
${base && `include=${base}\n`}font=JetBrainsMono Nerd Font:size=12.5,Noto Sans CJK SC:size=12.5

[colors]
background=${as(bg)}
text=${as(fg)}
prompt=${as(accent)}
placeholder=${as(fg)}
input=${as(bright)}
match=${as(accent)}
selection=${as(raised)}
selection-text=${as(bright)}
selection-match=${as(accent)}
counter=${as(fg)}
border=${as(accent)}

[border]
width=2
radius=0
`;
}
