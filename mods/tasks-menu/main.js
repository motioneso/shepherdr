// The Tasks panel's small menus (mods/tasks), as popups at the pointer in the look of Herdr's
// own menu. props().menu:
//   "group"   the header's ⋯: group the list by status, space, machine, or machine then space
//             (shared "tasks.groupby", kept); the machine ones only when props().machines (more
//             than one machine has tasks)
//   "filter"  the filter row's More: the statuses that don't get a chip of their own;
//             props().items = [{ key, label, count }], props().current. A pick goes to the
//             panel as shared "tasks.filterreq" = { key, at }.
//   "spaces"  the filter row's Spaces picker (multi-select in All mode):
//             props().items = [{ key, label, count }], props().selected = [key, ...].
//             "__all__" clears the filter (closes menu); a space key toggles it in place
//             via shared "tasks.spacereq" = { selected, at, seq } (empty array clears).
//   "row"     a task row's right-click: Pin or Unpin (props().on) the task props().key, in shared
//             "tasks.pinned" (mods/tasks keeps the same list). A To do task (props().place =
//             { at, of }) also offers Move to top, up, down and bottom: a pick goes to the panel as
//             shared "tasks.orderreq" = { key, how, at }, and the panel runs `herdr-task order`.
// ↑/↓ move, Enter picks, Esc closes.

import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { props, closeOverlay, theme, shared, setShared } from "herdr";
import { menuRow, heading, TEXT } from "./ui.js";
import { taskMenu } from "./core/menus.js";

// Shepherdr's GROUP_WORDS. "folder" was Space's old key.
const GROUPS = [{ key: "status", label: "Status" }, { key: "space", label: "Space" },
  { key: "machine", label: "Machine" }, { key: "machine-space", label: "Machine › Space" }];
let spaceReqSeq = 0;

// The menu's sections, each a title (or none), its items, which is checked and what a pick does.
function sections(selectedSpaces = null) {
  const p = props() ?? {};
  if (p.menu === "row") return [{ title: null, checks: false, current: null,
    items: taskMenu({ pinned: p.on, place: p.place, hold: p.hold }).map((it) => ({ key: it.id, label: it.label, icon: it.icon ? `mods/workspace-chrome/${it.icon}.svg` : null })),
    pick: (key) => {
      if (key === "hold" || key === "unhold") return setShared("tasks.holdreq", { key: p.key, on: key === "hold", at: Date.now() });
      if (key.startsWith("move-")) return setShared("tasks.orderreq", { key: p.key, how: key, at: Date.now() });
      const v = shared("tasks.pinned");
      const rest = (Array.isArray(v) ? v : []).filter((k) => k !== p.key);
      setShared("tasks.pinned", p.on ? rest : [...rest, p.key]);
    } }];
  if (p.menu === "filter") return [{ title: null, items: p.items ?? [], current: p.current,
    pick: (key) => setShared("tasks.filterreq", { key, at: Date.now() }) }];
  if (p.menu === "spaces") {
    const picked = selectedSpaces ?? new Set(Array.isArray(p.selected) ? p.selected : []);
    const allItem = { key: "__all__", label: "All spaces", count: 0 };
    return [{
      title: "Spaces",
      multi: true,
      items: [allItem, ...(p.items ?? [])],
      checked: (key) => (key === "__all__" ? picked.size === 0 : picked.has(key)),
      pick: (key) => {
        if (key === "__all__") {
          picked.clear();
          setShared("tasks.spacereq", { selected: [], at: Date.now(), seq: ++spaceReqSeq });
          return true; // close menu
        }
        if (picked.has(key)) picked.delete(key);
        else picked.add(key);
        setShared("tasks.spacereq", { selected: [...picked], at: Date.now(), seq: ++spaceReqSeq });
        return false; // keep open for multi-select
      },
    }];
  }
  const items = GROUPS.filter((g) => p.machines || !g.key.startsWith("machine"));
  // What the list shows now: by machine with one machine is by status, Machine › Space by space.
  const by = shared("tasks.groupby") === "folder" ? "space" : shared("tasks.groupby");
  const current = items.some((g) => g.key === by) ? by : by === "machine-space" ? "space" : "status";
  return [{ title: "Group by", items, current, pick: (key) => setShared("tasks.groupby", key) }];
}

// Every item in order, with its section: ↑/↓ run through all of them.
const flat = (selectedSpaces = null) => sections(selectedSpaces).flatMap((s) => s.items.map((x) => ({ ...x, s })));

export default class TasksMenu extends View {
  init(_props, cx) {
    this.selectedSpaces = new Set(Array.isArray(props()?.selected) ? props().selected : []);
    const s0 = sections(this.selectedSpaces)[0];
    this.at = Math.max(0, flat(this.selectedSpaces).findIndex((x) => x.s.title === s0.title && (s0.checked ? s0.checked(x.key) : x.key === s0.current)));
    this.keyed = false; // the ↑/↓ highlight shows only once a key moved it: opening lights no row
    // The filter row draws More / Spaces as open while this names an open popup menu.
    if (props()?.menu === "filter") setShared("tasks.menuopen", props()?.overlay ?? true);
    if (props()?.menu === "spaces") setShared("tasks.spacemenuopen", props()?.overlay ?? true);
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  async close() {
    if (shared("tasks.menuopen") === props()?.overlay) setShared("tasks.menuopen", null);
    if (shared("tasks.spacemenuopen") === props()?.overlay) setShared("tasks.spacemenuopen", null);
  }

  choose(i, cx) {
    const x = flat(this.selectedSpaces)[i];
    const shouldClose = x ? x.s.pick(x.key) !== false : true;
    if (shouldClose) closeOverlay(props()?.overlay);
    else cx?.notify();
  }

  render(cx) {
    const t = theme();
    const secs = sections(this.selectedSpaces);
    const n = flat(this.selectedSpaces).length;
    let i = 0;
    return v_flex().id("tasks-menu").track_focus(this.handle).w_full().min_h(0).p(4).bg(t.popover).text_size(TEXT.body)
      // A long list (many spaces) scrolls inside the popup height the opener passes as props().h.
      // A scrollbar on a box with no fixed height collapses it to one line, so it is set only with a height.
      .when(Number(props()?.h) > 0, (el) => el.h(Number(props().h)).overflow_y_scrollbar())
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % n;
        else if (e.key === "up") this.at = (this.at + n - 1) % n;
        else if (e.key === "enter") this.choose(this.at, cx);
        else if (e.key === "escape") closeOverlay(props()?.overlay);
        else return;
        this.keyed = true;
        cx.notify();
      })
      .children(secs.map((s, si) => v_flex().flex_none().when(si > 0, (el) => el.mt(4))
        .when(Boolean(s.title), (el) => el.child(div().px(8).child(heading(s.title))))
        .children(s.items.map((x) => this.item(x, s, i++, t)))));
  }

  // A 32 row (ui.js menuRow): its icon, the label, its count as the hint, a check on the current
  // pick (none in an action menu: checks false).
  item(x, s, i, t) {
    const check = s.checks === false ? null : s.checked ? s.checked(x.key) : x.key === s.current;
    return menuRow(`tm-${x.key}`, x.label, { icon: x.icon ?? null, hint: x.count > 0 ? String(x.count) : null,
      check,
      onClick: (_e, cx) => this.choose(i, cx) })
      .when(this.keyed && i === this.at, (el) => el.bg(t.hover));
  }
}
