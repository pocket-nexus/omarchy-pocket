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

phosh-top-panel, phosh-lockscreen, phosh-lockscreen button, phosh-lockscreen entry {
  font-family: "JetBrainsMono Nerd Font", monospace;
}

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
