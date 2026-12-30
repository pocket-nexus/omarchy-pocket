// Omarchy's menu on the f9900. The phone runs Droidian, not Arch: a row whose
// command installs with pacman, edits Hyprland's files or reads a laptop's
// hardware has nothing to act on there, so the menu holds the rows that do
// something, in Omarchy's order and under Omarchy's names, with the phone's
// own settings under Setup. The commands are f9900/bin's.
import { row, type MenuItem } from "./menu.ts";

const find = (items: MenuItem[], id: string): MenuItem | undefined => {
  for (const item of items) {
    if (item.id === id) return item;
    const inside = find(item.children, id);
    if (inside) return inside;
  }
};

const summon = (panel: string) => `omarchy-shell shell summon omarchy.${panel}`;

export function phoneMenu(menu: MenuItem[]): MenuItem[] {
  /** Omarchy's own rows by id, those that exist */
  const own = (...ids: string[]) => ids.map((id) => find(menu, id)).filter((item) => item !== undefined);
  /** one of Omarchy's rows with other children */
  const level = (id: string, children: MenuItem[]): MenuItem[] => own(id).map((item) => ({ ...item, children }));
  const act = (id: string, action: string): MenuItem[] => own(id).map((item) => ({ ...item, action, when: "" }));
  return [
    ...own("apps"),
    // what Phosh's overview was for: Omarchy is in its place (f9900/phosh)
    { ...row("windows", "\u{f05b0}", "Open Apps", ""), provider: "phone-windows", when: "omarchy-pocket-windows any" },
    row("notifications", "\u{f009a}", "Notifications", "omarchy-pocket-session notifications"),
    ...level("learn", [
      ...own("learn.keybindings").map((item) => ({ ...item, action: "", open: "keys" })),
      ...own("learn.omarchy", "learn.hyprland", "learn.arch", "learn.neovim", "learn.bash"),
    ]),
    ...level("appearance", [
      ...own("appearance.theme", "appearance.background"),
      ...level("appearance.top-bar", [
        ...own("appearance.top-bar.hide", "appearance.top-bar.show"),
        ...level("appearance.top-bar.position", own("appearance.top-bar.position.top", "appearance.top-bar.position.bottom")),
        ...own("appearance.top-bar.background"),
        row("appearance.top-bar.24h", "\u{f0954}", "Clock 14:30", 'omarchy-bar set omarchy.clock format "HH:mm"'),
        row("appearance.top-bar.12h", "\u{f0954}", "Clock 2:30 PM", 'omarchy-bar set omarchy.clock format "h:mm AP"'),
      ]),
    ]),
    ...level("trigger", [...own("trigger.capture.screenshot"), row("trigger.background", "\u{f02e9}", "Next Background", "omarchy-theme-bg-next")]),
    ...level("setup", [
      row("setup.wifi", "\u{f05a9}", "Wi-Fi", summon("network")),
      row("setup.bluetooth", "\u{f00af}", "Bluetooth", summon("bluetooth")),
      row("setup.audio", "\u{f057e}", "Sound", summon("audio")),
      row("setup.power", "\u{f00df}", "Brightness", summon("power")),
      ...own("setup.tailscale"),
      row("setup.phone", "\u{f0493}", "Phone Settings", "omarchy-pocket-launch org.gnome.Settings"),
      row("setup.mobile", "\u{f011c}", "Mobile Settings", "omarchy-pocket-launch mobi.phosh.MobileSettings"),
    ]),
    ...own("about"),
    ...level("system", [
      ...own("system.screensaver"),
      ...act("system.lock", "omarchy-pocket-session lock"),
      ...act("system.reboot", "omarchy-pocket-session reboot"),
      ...act("system.shutdown", "omarchy-pocket-session shutdown"),
    ]),
  ];
}
