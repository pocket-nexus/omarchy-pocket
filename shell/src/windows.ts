// What a workspace can hold, by name: "terminal" (a new Pocket Term session),
// "agent" (one running Omarchy's default coding agent, `omarchy-agent
// --inline --pick`) or one of the shell's applets. The Apps list opens these, and
// `omarchy-shell pocket.window open <name>` does over SSH;
// `omarchy-shell pocket.window app <path.pkb> [title] [aux]` opens a
// bundle in a window, as its Apps row does; `slow <factor>` stretches the
// window transitions to watch or film them.
import { applets, appletById, openApplet } from "./applets/applet.ts";
import "./applets/activity.tsx";
import "./applets/clock.tsx";
import "./applets/notes.tsx";
import "./applets/pictures.tsx";
import { request } from "./bridge.ts";
import { closePackage, openPackage } from "./packages.ts";
import "./phone/apps.ts";
import { F9900 } from "./screen.ts";
import { serve } from "./system.ts";
import { closeTerminal, openTerminal } from "./term/store.ts";
import { closeWindow, current, find, focus, focused, setSlowMotion, WORKSPACES, windowsOn, type Win } from "./workspaces.ts";

export function openWindow(name: string): boolean {
  if (name === "terminal") openTerminal();
  // the f9900 has no omarchy-agent; pi is the coding agent it carries
  else if (name === "agent" && F9900) openTerminal(["pi"], "Agent");
  else if (name === "agent") openTerminal(["omarchy-agent", "--inline", "--pick"], "Agent");
  else if (appletById(name)) openApplet(name);
  else if (name) openPackageNamed(name);
  else return false;
  return true;
}

/** Closes a window, and what runs in it ends. */
export function endWindow(w: Win) {
  if (w.kind === "terminal") closeTerminal(w.sid);
  else if (w.kind === "app") closePackage(w.app);
  else closeWindow(w.id);
}

/** A package from the daemon's list by its file, its file's stem or its name
 *  (`pocket.window open youtube`); the menu's Apps rows open the same way. */
function openPackageNamed(name: string) {
  const wanted = name.toLowerCase();
  void request<{ id: string; name: string; applet?: string; aux?: boolean; appletSurface?: boolean; pad?: boolean; hover?: boolean }[]>({ method: "apps" }).then((apps) => {
    // the f9900's own apps are in the list too, and it has a Weather of its own
    const app = apps.filter((a) => a.applet).find((a) => {
      const id = a.id.toLowerCase();
      return id === wanted || id === `${wanted}.pkb` || a.name.toLowerCase() === wanted;
    });
    if (app?.applet) openPackage(app.applet, app.name, app.aux === true, app.appletSurface === true, { pad: app.pad === true, hover: app.hover === true });
  });
}

serve("pocket.window", {
  open: (name) => (openWindow(name ?? "") ? "ok" : `no window ${name}`),
  focus: (n) => (focus(Number(n) - 1), "ok"),
  list: () =>
    Array.from({ length: WORKSPACES }, (_, i) => {
      const names = windowsOn(i).map((w) => `${w.kind === "terminal" ? `terminal:${w.sid}` : w.kind === "app" ? `app:${w.app}:${w.title}` : w.applet}${focused()?.id === w.id ? "*" : ""}`);
      return `${i + 1}${i === current() ? ">" : " "} ${names.join(" ") || "-"}`;
    }).join("\n"),
  focused: () => JSON.stringify(focused()),
  applets: () => applets().map((a) => a.id).join(" "),
  /** every transition `factor` times slower, 1 to restore */
  slow: (factor) => (setSlowMotion(Number(factor) || 1), "ok"),
  /** ends the package window numbered as `list` numbers it: `closeapp <id>` */
  closeapp: (id) => (closePackage(Number(id)), "ok"),
  /** a bundle in a window: `app <path.pkb> [title] [aux|applet]` */
  app: (path, title, aux) => {
    // a package opened again starts over: `pocket-applet run` after a build
    const running = find((w) => w.kind === "app" && w.path === path);
    if (running?.kind === "app") closePackage(running.app);
    openPackage(path ?? "", title || (path ?? "").split("/").pop()!.replace(/\.pkb$/, ""), aux === "aux" || aux === "applet", aux === "applet");
    return "ok";
  },
});
