// Omarchy inside Phosh, the f9900's phone shell. Phosh keeps what makes the
// phone a phone (the lock and its password check, calls, notifications, sleep,
// SIM and system prompts); this library, loaded into its process by
// omarchy-phosh, puts Omarchy in the place of its home screen:
//
//   - whatever opens Phosh's home (a swipe up, the Super key, the last app
//     closing) folds it again and brings Omarchy's window to the front;
//   - Phosh's top bar lies out of sight under the windows, and the phone's
//     apps start below Omarchy's bar, which its window puts there over them
//     (host/src/window/bar.rs);
//   - while Omarchy's window is in front Phosh's home bar lies under it too,
//     so a touch at the screen's edge no longer draws it over Omarchy. Over a
//     phone app it is there to swipe up from, unseen, and takes no room;
//   - swipes on Phosh's bars are found here, not by the compositor, which a
//     quick slanted one crashed, and the whole session with it (`swipes`);
//   - over a phone app the Phone key with a key of `shortcuts` below is
//     Omarchy's SUPER with that key, and goes to its shell. Its other keys
//     stay the app's own Alt: Enter, B and F are a terminal's;
//   - Phosh wears the Omarchy theme's colours, and changes with it;
//   - dev.omarchy.Phosh on the session bus: `notifications` pulls Phosh's
//     panel down over Omarchy, `open` starts an app or brings it to the front.
//
// When Omarchy is not running Phosh's own home screen works as before. The
// library only uses GObject properties and signals by name and never waits:
// the phone's watchdog kills a Phosh whose main loop stands still. Nothing it
// looks for is required: what is not found is left alone.
//
// There are no GTK headers in the cross build (tools/f9900.ts), so what is
// used of GTK, GLib and libwayland is declared here; Phosh has all three
// loaded, which is where the names resolve.
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#define APP_ID "dev.omarchy.pocket"
/** The height of Omarchy's bar and of Phosh's, in pixels: the room at the top the phone's apps leave. */
#define BAR 52
#define PHOSH_BAR 32
#define PHOSH_HOME_BAR 15
/** How far a finger goes from a bar for a swipe, in pixels: 2.6 mm. */
#define SWIPE 32
/** Omarchy's shell as commands reach it, in the runtime directory (daemon/paths.ts). */
#define SHELL_SOCKET "omarchy-shell-f9900.sock"
/** How long the shell has to answer a shortcut before its window comes to the front regardless. */
#define ANSWER_MS 1500
/** How long Phosh's own home stays out of sight with no Omarchy window: at login, and while the shell restarts. */
#define GRACE_MS 20000

// ---- GLib, GTK, GDK ---------------------------------------------------------

typedef void *Object;
typedef struct List { void *data; struct List *next, *prev; } List;
typedef struct { const char *name; void (*activate)(Object, void *, void *); const char *type, *state; void (*change)(Object, void *, void *); size_t padding[3]; } ActionEntry;

extern unsigned g_timeout_add(unsigned ms, int (*f)(void *), void *data);
extern unsigned g_idle_add(int (*f)(void *), void *data);
extern int g_source_remove(unsigned id);
extern void g_object_get(Object, const char *, ...);
extern void g_object_set(Object, const char *, ...);
extern Object g_object_new(size_t type, const char *, ...);
extern Object g_object_ref_sink(Object);
extern void g_object_unref(Object);
extern size_t g_type_from_name(const char *);
extern Object g_initable_new(size_t type, void *cancel, void **error, const char *, ...);
extern const char *g_action_get_name(Object);
extern const char *g_variant_get_string(void *, size_t *length);
extern Object g_desktop_app_info_new_from_filename(const char *);
extern unsigned long g_signal_connect_data(Object, const char *, void (*f)(void), void *data, void *destroy, int flags);
extern void g_signal_emit_by_name(Object, const char *, ...);
extern const char *g_type_name_from_instance(Object);
extern void g_list_free(List *);
extern Object g_file_new_for_path(const char *);
extern Object g_file_monitor_file(Object, int flags, void *cancel, void **error);
extern unsigned g_bus_own_name(int bus, const char *name, int flags, void (*bus_ready)(Object, const char *, void *), void *name_ready, void *lost, void *data, void *free);
extern unsigned g_dbus_connection_export_action_group(Object, const char *path, Object group, void **error);
extern Object g_simple_action_group_new(void);
extern void g_action_map_add_action_entries(Object, const ActionEntry *, int n, void *data);

extern List *gtk_window_list_toplevels(void);
extern void gtk_widget_destroy(Object);
extern Object gtk_widget_get_style_context(Object);
extern void gtk_style_context_add_class(Object, const char *);
extern void gtk_style_context_remove_class(Object, const char *);
extern Object gtk_css_provider_new(void);
extern int gtk_css_provider_load_from_path(Object, const char *, void **error);
extern void gtk_style_context_add_provider_for_screen(Object screen, Object provider, unsigned priority);
extern Object gtk_widget_get_window(Object);
extern Object gtk_gesture_drag_new(Object widget);
extern int gtk_gesture_drag_get_start_point(Object, double *x, double *y);
extern int gtk_gesture_set_state(Object, int state);
extern void gtk_event_controller_set_propagation_phase(Object, int phase);
extern Object gdk_display_get_default(void);
extern Object gdk_display_get_default_seat(Object);
extern Object gdk_screen_get_default(void);
extern struct wl_display *gdk_wayland_display_get_wl_display(Object);
extern struct wl_seat *gdk_wayland_seat_get_wl_seat(Object);
extern struct wl_surface *gdk_wayland_window_get_wl_surface(Object);

// Phosh's own, for its plugins
extern Object phosh_shell_get_default(void);
extern int phosh_shell_get_locked(Object);

// ---- the list of windows (wlr-foreign-toplevel-management-unstable-v1) ------

struct wl_proxy;
struct wl_array { size_t size, alloc; void *data; };
struct wl_interface { const char *name; int version, method_count; const struct wl_message *methods; int event_count; const struct wl_message *events; };
struct wl_message { const char *name, *signature; const struct wl_interface **types; };
extern const struct wl_interface wl_registry_interface, wl_seat_interface, wl_output_interface, wl_surface_interface;
extern struct wl_proxy *wl_proxy_marshal_constructor(struct wl_proxy *, uint32_t op, const struct wl_interface *, ...);
extern struct wl_proxy *wl_proxy_marshal_constructor_versioned(struct wl_proxy *, uint32_t op, const struct wl_interface *, uint32_t version, ...);
extern void wl_proxy_marshal(struct wl_proxy *, uint32_t op, ...);
extern int wl_proxy_add_listener(struct wl_proxy *, void (**)(void), void *data);
extern void wl_proxy_destroy(struct wl_proxy *);
enum { WL_DISPLAY_GET_REGISTRY = 1, WL_REGISTRY_BIND = 0, WL_SURFACE_COMMIT = 6 };
enum { HANDLE_ACTIVATE = 4, HANDLE_DESTROY = 7, HANDLE_SET_FULLSCREEN = 8, STATE_ACTIVATED = 2, STATE_FULLSCREEN = 3 };

static const struct wl_interface handle_interface;
static const struct wl_interface *none[] = { NULL, NULL, NULL, NULL };
static const struct wl_interface *a_handle[] = { &handle_interface };
static const struct wl_interface *a_seat[] = { &wl_seat_interface };
static const struct wl_interface *an_output[] = { &wl_output_interface };
static const struct wl_interface *a_rectangle[] = { &wl_surface_interface, NULL, NULL, NULL, NULL };
static const struct wl_message handle_requests[] = {
  { "set_maximized", "", none }, { "unset_maximized", "", none }, { "set_minimized", "", none }, { "unset_minimized", "", none },
  { "activate", "o", a_seat }, { "close", "", none }, { "set_rectangle", "oiiii", a_rectangle }, { "destroy", "", none },
  { "set_fullscreen", "2?o", an_output }, { "unset_fullscreen", "2", none },
};
static const struct wl_message handle_events[] = {
  { "title", "s", none }, { "app_id", "s", none }, { "output_enter", "o", an_output }, { "output_leave", "o", an_output },
  { "state", "a", none }, { "done", "", none }, { "closed", "", none },
};
static const struct wl_interface handle_interface = { "zwlr_foreign_toplevel_handle_v1", 2, 10, handle_requests, 7, handle_events };
static const struct wl_message manager_requests[] = { { "stop", "", none } };
static const struct wl_message manager_events[] = { { "toplevel", "n", a_handle }, { "finished", "", none } };
static const struct wl_interface manager_interface = { "zwlr_foreign_toplevel_manager_v1", 2, 1, manager_requests, 2, manager_events };

typedef struct Window { struct wl_proxy *handle; bool omarchy, activated, fullscreen, asked; } Window;

// ---- what is known ----------------------------------------------------------

/** Phosh's own surfaces by their type's name. Each lives as long as its pointer here. */
enum { HOME, HOME_BACK, PANEL, PANEL_BACK, SURFACES };
static Object surfaces[SURFACES];
static Window *omarchy; // its window, while it has one
static Window *latest;  // the window last in front, a phone app's or Omarchy's; a prompt or the lock over it changes nothing
static bool waiting = true;  // no Omarchy window, but one is expected
static bool leaving;    // Phosh's home is folding to show Omarchy
static bool pulled;     // Phosh's panel is down, from Omarchy's menu
static bool raised;     // for that it is over everything
/** What a bar keeps free at its edge, which it does not tell. */
static int room[SURFACES] = { [HOME] = PHOSH_HOME_BAR, [PANEL] = PHOSH_BAR };
static unsigned waiting_timer, arrange_idle, search_timer, reload_timer;
static Object colours;
static const char *colours_path;

static bool locked(void) {
  Object shell = phosh_shell_get_default();
  return shell && phosh_shell_get_locked(shell);
}

static int number(Object object, const char *property) {
  int value = -1;
  g_object_get(object, property, &value, NULL);
  return value;
}

// ---- where Phosh's bars are -------------------------------------------------

enum { LAYER_BACKGROUND = 0, LAYER_BOTTOM = 1, LAYER_TOP = 2, LAYER_OVERLAY = 3 };

static void commit(Object widget) {
  Object window = gtk_widget_get_window(widget);
  struct wl_surface *surface = window ? gdk_wayland_window_get_wl_surface(window) : NULL;
  if (surface) wl_proxy_marshal((struct wl_proxy *)surface, WL_SURFACE_COMMIT);
}

static void put(Object surface, int layer, bool ours) {
  // over the lock Phosh has them in the overlay layer, and there they stay
  int now = number(surface, "layer");
  if (now == layer || now < LAYER_BACKGROUND || (now == LAYER_OVERLAY && (!ours || locked()))) return;
  g_object_set(surface, "layer", layer, NULL);
  commit(surface);
}

static void keep_free(int bar, int height) {
  if (!surfaces[bar] || room[bar] == height) return;
  // the compositor counts it when the bar next moves: a pixel out of sight, and back
  int by = height == (bar == HOME ? PHOSH_HOME_BAR : PHOSH_BAR) ? 1 : -1;
  room[bar] = height;
  g_object_set(surfaces[bar], "exclusive", height, "margin-folded", number(surfaces[bar], "margin-folded") + by, NULL);
  commit(surfaces[bar]);
}

static void take_keys(bool take);

static int arrange(void *_) {
  arrange_idle = 0;
  bool front = omarchy && latest == omarchy;
  // The home screen goes under Omarchy and over an app, with every switch. The
  // compositor gives the layers their room from the top one down: with the panel,
  // which keeps the bar's free, in the lowest, the home screen has the whole
  // display in both places. Resized each time, Phosh slid it, and its wallpaper
  // shone through the app.
  for (int i = 0; i < SURFACES; i++) {
    if (!surfaces[i]) continue;
    bool panel = i == PANEL || i == PANEL_BACK;
    int layer = panel ? (pulled ? LAYER_OVERLAY : omarchy ? LAYER_BACKGROUND : LAYER_TOP) : front ? LAYER_BOTTOM : LAYER_TOP;
    put(surfaces[i], layer, panel && raised);
  }
  raised = pulled;
  keep_free(PANEL, omarchy ? BAR : PHOSH_BAR);
  keep_free(HOME, omarchy ? 0 : PHOSH_HOME_BAR);
  // Omarchy hears its own keys when it is in front
  take_keys(omarchy && latest && !front);
  for (int i = HOME; i <= HOME_BACK; i++) {
    if (!surfaces[i]) continue;
    Object style = gtk_widget_get_style_context(surfaces[i]);
    (omarchy || waiting ? gtk_style_context_add_class : gtk_style_context_remove_class)(style, "omarchy");
  }
  return 0;
}

static void arrange_soon(void) {
  if (!arrange_idle) arrange_idle = g_idle_add(arrange, NULL);
}

// ---- home -------------------------------------------------------------------

enum { FOLDED = 0, UNFOLDED = 1 }; // PhoshHomeState and PhoshTopPanelState

static void bring_omarchy(void) {
  Object display = gdk_display_get_default();
  Object seat = display ? gdk_display_get_default_seat(display) : NULL;
  if (omarchy && seat) wl_proxy_marshal(omarchy->handle, HANDLE_ACTIVATE, gdk_wayland_seat_get_wl_seat(seat));
}

static int go_home(void *_) {
  if (!omarchy || !surfaces[HOME] || number(surfaces[HOME], "state") != UNFOLDED) return 0;
  leaving = true;
  g_object_set(surfaces[HOME], "state", FOLDED, NULL);
  bring_omarchy();
  return 0;
}

static void home_changed(void) {
  int state = number(surfaces[HOME], "state");
  // Phosh is in the middle of its own change here, so ours comes after it
  if (state == UNFOLDED && omarchy) g_idle_add(go_home, NULL);
  if (state == FOLDED && leaving) {
    leaving = false;
    bring_omarchy(); // the home screen had the keyboard until now
  }
}

// ---- Omarchy's shortcuts over a phone app -----------------------------------

/** What the compositor calls them, and the shell (superAction in shell/src/superkeys.ts).
 *  Tab and Escape are the compositor's own: they go through the open windows. */
static const struct { const char *keys, *name; bool shift; } shortcuts[] = {
  { "<Alt>1", "1", false }, { "<Alt>2", "2", false }, { "<Alt>3", "3", false }, { "<Alt>4", "4", false }, { "<Alt>5", "5", false },
  { "<Alt><Shift>1", "1", true }, { "<Alt><Shift>2", "2", true }, { "<Alt><Shift>3", "3", true }, { "<Alt><Shift>4", "4", true }, { "<Alt><Shift>5", "5", true },
  { "<Alt>Left", "Left", false }, { "<Alt>Right", "Right", false }, { "<Alt><Shift>Left", "Left", true }, { "<Alt><Shift>Right", "Right", true },
  { "<Alt>w", "w", false }, { "<Alt>q", "q", false }, { "<Alt>k", "k", false }, { "<Alt>space", " ", false },
};
enum { SHORTCUTS = sizeof shortcuts / sizeof *shortcuts };

static int answered(void *data) {
  int fd = (int)(intptr_t)data;
  char answer[2];
  // no shell, or one that hangs: at least its window is there
  if (read(fd, answer, sizeof answer) != sizeof answer || memcmp(answer, "OK", sizeof answer) != 0) bring_omarchy();
  close(fd);
  return 0;
}

static void shortcut(Object action, void *parameter, void *_) {
  const char *keys = g_action_get_name(action), *runtime = getenv("XDG_RUNTIME_DIR");
  int i = 0;
  while (i < SHORTCUTS && strcmp(shortcuts[i].keys, keys) != 0) i++;
  if (i == SHORTCUTS || !runtime || locked()) return;
  struct sockaddr_un to = { .sun_family = AF_UNIX };
  char line[64];
  int length = snprintf(line, sizeof line, "pocket.keys\x1fsuper\x1f%s\x1f%s\x1e", shortcuts[i].name, shortcuts[i].shift ? "shift" : "");
  snprintf(to.sun_path, sizeof to.sun_path, "%s/" SHELL_SOCKET, runtime);
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
  if (fd < 0) return bring_omarchy();
  // a full queue or no one there: `answered` finds no answer
  if (connect(fd, (struct sockaddr *)&to, sizeof to) == 0 && send(fd, line, length, MSG_NOSIGNAL) == length) g_timeout_add(ANSWER_MS, answered, (void *)(intptr_t)fd);
  else answered((void *)(intptr_t)fd);
}

static void take_keys(bool take) {
  static Object keys; // Phosh's own way to a global shortcut; without it, as it goes, the shortcuts are gone
  if (take == !!keys) return;
  if (!take) {
    g_object_unref(keys);
    keys = NULL;
    return;
  }
  size_t type = g_type_from_name("PhoshKeyboardEvents");
  if (type) keys = g_initable_new(type, NULL, NULL, NULL);
  if (!keys) return;
  ActionEntry entries[SHORTCUTS] = { 0 };
  for (int i = 0; i < SHORTCUTS; i++) entries[i].name = shortcuts[i].keys, entries[i].activate = shortcut;
  g_action_map_add_action_entries(keys, entries, SHORTCUTS, NULL);
}

// ---- swipes -----------------------------------------------------------------

/**
 * phoc 0.47 reads a touch it has just freed when a finger leaves a bar at more
 * than 1500 pixels a second without having dragged it, which is what a short or
 * slanted swipe does (phoc_cursor_handle_touch_up after on_swipe). It looks at
 * one thing first, whether the finger is on the part of the bar to drag it by.
 * So that part goes where no finger is, and the bars hear the swipes themselves.
 */
static int grip[SURFACES]; // where Phosh wants it: the panel's from here down, the home screen's down to here
static bool swiping;       // a finger is down, and has done nothing yet

static void grip_changed(Object surface) {
  int bar = surface == surfaces[HOME] ? HOME : PANEL, nowhere = bar == HOME ? 0 : 1 << 20;
  int now = number(surface, "drag-handle");
  if (now == nowhere) return;
  grip[bar] = now;
  g_object_set(surface, "drag-handle", nowhere, NULL); // sent with what Phosh is about to commit
}

static void swipe_begins(Object gesture, double x, double y, void *_) {
  swiping = true;
}

static void swipe(Object gesture, double x, double y, void *slot) {
  Object surface = *(Object *)slot;
  double from_x, from_y, up = -y, across = x < 0 ? -x : x;
  if (!swiping || !surface || (y < 0 ? up : y) < SWIPE || across > (y < 0 ? up : y)) return;
  swiping = false;
  if (!gtk_gesture_drag_get_start_point(gesture, &from_x, &from_y)) return;
  bool home = slot == &surfaces[HOME], folded = number(surface, "state") == FOLDED;
  if (home ? from_y >= grip[HOME] : from_y <= grip[PANEL]) return;
  if ((home ? up > 0 : y > 0) != folded) return; // away from its edge opens it, back closes it
  gtk_gesture_set_state(gesture, 1 /* CLAIMED */);
  if (!home) g_signal_emit_by_name(surface, "activated"); // as a click on Phosh's top bar
  else if (folded && omarchy) bring_omarchy();
  else g_object_set(surface, "state", folded ? UNFOLDED : FOLDED, NULL);
}

static void hear_swipes(int bar) {
  Object gesture = gtk_gesture_drag_new(surfaces[bar]); // goes with the bar, which is never unmade but with Phosh's screen
  gtk_event_controller_set_propagation_phase(gesture, 1 /* CAPTURE */);
  g_signal_connect_data(gesture, "drag-begin", (void (*)(void))swipe_begins, NULL, NULL, 0);
  g_signal_connect_data(gesture, "drag-update", (void (*)(void))swipe, &surfaces[bar], NULL, 0);
  g_signal_connect_data(surfaces[bar], "notify::drag-handle", (void (*)(void))grip_changed, NULL, NULL, 0);
  grip_changed(surfaces[bar]);
  commit(surfaces[bar]);
}

// ---- the panel, pulled down from Omarchy ------------------------------------

static int pull_failed(void *_) {
  if (pulled && surfaces[PANEL] && number(surfaces[PANEL], "state") == FOLDED) pulled = false, arrange_soon();
  return 0;
}

static void pull_panel(Object action, void *parameter, void *_) {
  if (!surfaces[PANEL] || locked()) return;
  pulled = true;
  arrange(NULL);
  g_signal_emit_by_name(surfaces[PANEL], "activated"); // as a click on Phosh's top bar
  g_timeout_add(1500, pull_failed, NULL);
}

static void panel_changed(void) {
  if (pulled && number(surfaces[PANEL], "state") == FOLDED) pulled = false, arrange_soon();
}

// ---- apps -------------------------------------------------------------------

/**
 * Opens an app by its desktop file, as a tap on its icon in Phosh's app grid
 * does: an open window comes to the front, else the app starts under Phosh's
 * loading screen. An app started from outside has no leave of the compositor
 * to bring its window to the front, so one already open stayed behind Omarchy.
 */
static void open_app(Object action, void *parameter, void *_) {
  const char *file = g_variant_get_string(parameter, NULL);
  size_t button_type = g_type_from_name("PhoshAppGridButton");
  Object app = g_desktop_app_info_new_from_filename(file);
  if (!app || !button_type) {
    fprintf(stderr, "omarchy-phosh: cannot open %s: %s\n", file, app ? "Phosh has no app grid" : "no such app");
    if (app) g_object_unref(app);
    return;
  }
  Object button = g_object_ref_sink(g_object_new(button_type, "app-info", app, NULL));
  g_signal_emit_by_name(button, "activate");
  gtk_widget_destroy(button);
  g_object_unref(button);
  g_object_unref(app);
}

static void bus_ready(Object connection, const char *name, void *_) {
  static const ActionEntry entries[] = { { "notifications", pull_panel, NULL, NULL, NULL, { 0 } }, { "open", open_app, "s", NULL, NULL, { 0 } } };
  Object group = g_simple_action_group_new();
  g_action_map_add_action_entries(group, entries, sizeof entries / sizeof *entries, NULL);
  g_dbus_connection_export_action_group(connection, "/dev/omarchy/Phosh", group, NULL);
}

// ---- windows ----------------------------------------------------------------

static int waited(void *_) {
  waiting_timer = 0;
  waiting = false;
  arrange_soon();
  return 0;
}

static void wait_for_omarchy(void) {
  waiting = true;
  if (waiting_timer) g_source_remove(waiting_timer);
  waiting_timer = g_timeout_add(GRACE_MS, waited, NULL);
}

static void on_text(void *data, void *handle, const char *text) {}
static void on_output(void *data, void *handle, void *output) {}
static void on_app_id(void *data, void *handle, const char *id) {
  ((Window *)data)->omarchy = strcmp(id, APP_ID) == 0;
}
static void on_state(void *data, void *handle, struct wl_array *states) {
  Window *window = data;
  window->activated = window->fullscreen = false;
  for (size_t i = 0; i < states->size / 4; i++) {
    uint32_t state = ((uint32_t *)states->data)[i];
    window->activated |= state == STATE_ACTIVATED;
    window->fullscreen |= state == STATE_FULLSCREEN;
  }
}
static void on_done(void *data, void *handle) {
  Window *window = data;
  if (window->activated) latest = window;
  // the compositor takes full screen from a window when another opens over it; once each time it is back
  if (window->omarchy && window->activated && !window->fullscreen && !window->asked) {
    window->asked = true;
    wl_proxy_marshal(window->handle, HANDLE_SET_FULLSCREEN, NULL);
  }
  if (!window->activated || window->fullscreen) window->asked = false;
  if (window->omarchy && omarchy != window) {
    omarchy = window;
    waiting = false;
    if (waiting_timer) g_source_remove(waiting_timer), waiting_timer = 0;
    g_idle_add(go_home, NULL); // Phosh opened its home while there was no window
  }
  arrange_soon();
}
static void on_closed(void *data, void *handle) {
  Window *window = data;
  if (latest == window) latest = NULL;
  if (omarchy == window) omarchy = NULL, wait_for_omarchy();
  wl_proxy_marshal(window->handle, HANDLE_DESTROY);
  wl_proxy_destroy(window->handle);
  free(window);
  arrange_soon();
}

static void on_toplevel(void *data, void *manager, struct wl_proxy *handle) {
  static void (*listener[])(void) = {
    (void (*)(void))on_text, (void (*)(void))on_app_id, (void (*)(void))on_output, (void (*)(void))on_output,
    (void (*)(void))on_state, (void (*)(void))on_done, (void (*)(void))on_closed,
  };
  Window *window = calloc(1, sizeof *window);
  if (!window) return;
  window->handle = handle;
  wl_proxy_add_listener(handle, listener, window);
}
static void on_finished(void *data, void *manager) {}

static void on_global(void *data, struct wl_proxy *registry, uint32_t name, const char *interface, uint32_t version) {
  static void (*listener[])(void) = { (void (*)(void))on_toplevel, (void (*)(void))on_finished };
  if (strcmp(interface, manager_interface.name) != 0 || version < 2) return;
  struct wl_proxy *manager = wl_proxy_marshal_constructor_versioned(registry, WL_REGISTRY_BIND, &manager_interface, 2, name, manager_interface.name, 2, NULL);
  if (manager) wl_proxy_add_listener(manager, listener, NULL);
}
static void on_global_remove(void *data, struct wl_proxy *registry, uint32_t name) {}

// ---- colours ----------------------------------------------------------------

static int load_colours(void *_) {
  reload_timer = 0;
  gtk_css_provider_load_from_path(colours, colours_path, NULL);
  return 0;
}
static void colours_changed(void) {
  if (!reload_timer) reload_timer = g_timeout_add(150, load_colours, NULL);
}

// ---- start ------------------------------------------------------------------

static void surface_destroyed(Object widget, void *slot);

static int find_surfaces(void *_) {
  static const char *const types[SURFACES] = { "PhoshHome", "PhoshBackground", "PhoshTopPanel", "PhoshTopPanelBg" };
  static int tries;
  bool missing = false;
  List *windows = gtk_window_list_toplevels();
  for (int i = 0; i < SURFACES; i++) {
    if (surfaces[i]) continue;
    for (List *l = windows; l; l = l->next) {
      const char *type = g_type_name_from_instance(l->data);
      // the wallpaper is a PhoshBackground too, in the lowest layer
      if (!type || strcmp(type, types[i]) != 0 || (i == HOME_BACK && number(l->data, "layer") < LAYER_BOTTOM)) continue;
      surfaces[i] = l->data;
      g_signal_connect_data(l->data, "destroy", (void (*)(void))surface_destroyed, &surfaces[i], NULL, 0);
      g_signal_connect_data(l->data, "notify::layer", (void (*)(void))arrange_soon, NULL, NULL, 0);
      if (i == HOME) g_signal_connect_data(l->data, "notify::state", (void (*)(void))home_changed, NULL, NULL, 0);
      if (i == PANEL) g_signal_connect_data(l->data, "notify::state", (void (*)(void))panel_changed, NULL, NULL, 0);
      if (i == HOME || i == PANEL) hear_swipes(i);
      break;
    }
    missing |= !surfaces[i];
  }
  g_list_free(windows);
  arrange_soon();
  if (missing && ++tries < 300) return 1;
  fprintf(stderr, "omarchy-phosh: home %s, home bar %s, top bar %s\n", surfaces[HOME] ? "found" : "missing", surfaces[HOME_BACK] ? "found" : "missing", surfaces[PANEL] ? "found" : "missing");
  tries = 0;
  search_timer = 0;
  return 0;
}

/** Phosh makes its bars anew when its screen changes. */
static void surface_destroyed(Object widget, void *slot) {
  *(Object *)slot = NULL;
  if (slot == &surfaces[PANEL]) room[PANEL] = PHOSH_BAR;
  if (slot == &surfaces[HOME]) room[HOME] = PHOSH_HOME_BAR;
  if (!search_timer) search_timer = g_timeout_add(200, find_surfaces, NULL);
}

static int start(void *_) {
  static void (*listener[])(void) = { (void (*)(void))on_global, (void (*)(void))on_global_remove };
  static int tries;
  Object display = gdk_display_get_default();
  if (!display) return ++tries < 600; // Phosh is still starting
  if (colours_path) {
    colours = gtk_css_provider_new();
    load_colours(NULL);
    gtk_style_context_add_provider_for_screen(gdk_screen_get_default(), colours, 700); // over the application's, under the user's
    Object monitor = g_file_monitor_file(g_file_new_for_path(colours_path), 1 << 3 /* WATCH_MOVES */, NULL, NULL);
    if (monitor) g_signal_connect_data(monitor, "changed", (void (*)(void))colours_changed, NULL, NULL, 0);
  }
  struct wl_proxy *registry = wl_proxy_marshal_constructor((struct wl_proxy *)gdk_wayland_display_get_wl_display(display), WL_DISPLAY_GET_REGISTRY, &wl_registry_interface, NULL);
  if (registry) wl_proxy_add_listener(registry, listener, NULL);
  search_timer = g_timeout_add(100, find_surfaces, NULL);
  wait_for_omarchy();
  g_bus_own_name(2 /* session */, "dev.omarchy.Phosh", 0, bus_ready, NULL, NULL, NULL, NULL);
  return 0;
}

/** Runs as Phosh loads. What Phosh starts itself gets the environment omarchy-phosh found. */
__attribute__((constructor)) static void loaded(void) {
  const char *before = getenv("OMARCHY_PHOSH_PRELOAD");
  if (!before) return; // not started by omarchy-phosh
  before = strdup(before);
  if (*before) setenv("LD_PRELOAD", before, 1);
  else unsetenv("LD_PRELOAD");
  unsetenv("OMARCHY_PHOSH_PRELOAD");
  const char *css = getenv("OMARCHY_PHOSH_CSS");
  if (css) colours_path = strdup(css);
  unsetenv("OMARCHY_PHOSH_CSS");
  g_timeout_add(50, start, NULL);
}
