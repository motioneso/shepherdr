import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, run, props, window, shared, setShared, updates, layout, exec, openOverlay, focused } from "herdr";
// Namespace import: setWindowTitle only exists from Herdr 0.1.16, and a missing named import would fail the mod.
import * as herdrApi from "herdr";
import { openSettings } from "./ui.js";
import { machineOfSpace } from "./core/notify.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

// The megaphone's box (one message to every coordinator) lives in mods/coordinator.
const broadcastOpen = () => openOverlay({ mod: "coordinator", kind: "dialog", width: 520, height: 460, props: { view: "broadcast" } });

// The restart screens live in mods/coordinator. A run in progress opens the waiting screen, none the confirm.
// Empty string pins this computer; null means no run is pinned.
const restartMachine = () => {
  const pinned = shared("restart.machine");
  if (pinned != null) return pinned;
  const machine = machineOfSpace(focused()?.space);
  return machine === "local" ? "" : machine;
};
const restartScreen = (view, height, machine) => openOverlay({ mod: "coordinator", kind: "dialog", width: 520, height, props: { view, machine } });
async function restartOpen() {
  const machine = restartMachine();
  const r = await exec("herdr-task", ["restart", "status", "--json"], machine ? { on: machine } : {}).catch(() => ({ code: 1, stdout: "" }));
  let run = null;
  if (!r.code) try { run = JSON.parse(r.stdout || "{}"); } catch { /* failed read */ }
  if (run && !run.id && shared("restart.machine") != null) {
    // An empty successful status ends a persisted pin, even if a newer run replaced its history.
    // Choose the focused space again now that the previous run is known to have ended.
    setShared("restart.machine", null);
    setShared("restart.run", null);
    return restartOpen();
  }
  if (run?.id || (!run && shared("restart.run"))) {
    setShared("restart.machine", machine);
    if (run?.id) setShared("restart.run", run.id);
    restartScreen("restart-wait", 460, machine);
  } else restartScreen("restart-confirm", 340, machine);
}

// The newest saved run on the selected machine, or null while it cannot be reached.
async function lastRestart(machine) {
  const r = await exec("sh", ["-c", 'f=$(ls -d "$HOME"/.herdr/restart/*/run.json 2>/dev/null | sort | tail -n1); [ -n "$f" ] && cat "$f"; true'], machine ? { on: machine } : {}).catch(() => null);
  try { return r?.stdout ? JSON.parse(r.stdout) : null; } catch { return null; }
}

export default class WorkspaceChrome extends View {
  // After a restart, once per finished run, the "Back up" screen opens by itself.
  init(_props, cx) {
    // The OS window's title (taskbar, window switchers).
    herdrApi.setWindowTitle?.("Bellwethr");
    if (props()?.footer) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const machine = restartMachine();
        const last = await lastRestart(machine);
        if (last?.phase === "done" && (shared("restart.run") == null || last.id === shared("restart.run")) && `${machine}/${last.id}` !== shared("restart.seen")) {
          setShared("restart.seen", `${machine}/${last.id}`);
          restartScreen("restart-after", 460, machine);
        }
        if (last && last.id === shared("restart.run") && ["done", "cancelled"].includes(last.phase) && shared("restart.machine") === machine) {
          setShared("restart.machine", null);
          setShared("restart.run", null);
        }
        await cx.sleep(5000);
      }
    });
  }

  button(id, label, action) {
    const t = theme();
    return div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer().text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(label);
  }
  render() {
    const t = theme();
    const collapsed = narrow();
    if (props()?.footer) {
      const row = (id, icon, label, action) => h_flex().id(id).h(28).px(8).gap(9).items_center().rounded(8)
        .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
        .on_click(action).child(svg(`mods/workspace-chrome-shepherdr/${icon}.svg`).size(14))
        .when(!collapsed, el => el.child(label));
      return v_flex().size_full().bg(t.chrome).border_t(1).border_color(t.border).px(8).pt(4).pb(8).text_size(13)
        // Herdr's own settings, as shipped (with its update dot), then Shepherdr's
        // (mods/shepherdr-settings) under Shepherdr's mark, the crook.
        .child(row("settings", "settings", "Settings", () => run("app.settings"))
          .when(Boolean(updates().app.ready), el => el.child(div().size(6).rounded_full().bg(t.accent))))
        .child(row("shepherdr", "crook", "Bellwethr", () => openSettings()))
        .child(row("machine", "plus", "Add machine", () => run("mod.open", { name: "machine-add-chat" })));
    }
    return h_flex().size_full().bg(t.chrome).pl(collapsed ? 6 : 14).pr(10).gap(4).items_center().text_size(13.5)
      .when(window()?.platform === "macos" && !window()?.fullscreen && !collapsed, el => el.pl(76))
      .when(!collapsed, el => el.child(h_flex().flex_1().gap(8).items_center().child(image("frame/welcome/herdr.png").size(20).rounded(5)).child(div().font_semibold().text_color(t.foreground).child("Herdr"))))
      .when(!collapsed, el => el.child(this.button("search", svg("mods/workspace-chrome-shepherdr/search.svg").size(15), () => run("mod.open", { name: "jump" }))))
      .when(!collapsed, el => el.child(this.button("broadcast", svg("mods/workspace-chrome-shepherdr/megaphone.svg").size(15), broadcastOpen)))
      .when(!collapsed, el => el.child(this.button("restart", svg("mods/workspace-chrome-shepherdr/power.svg").size(15), restartOpen)))
      // On the macOS rail the traffic lights fill the row; the agents list's » unfolds it.
      .when(!(collapsed && window()?.platform === "macos"), el => el.child(this.button("sidebar-toggle", svg("mods/workspace-chrome-shepherdr/sidebar.svg").size(15), toggleSidebar)));
  }
}
