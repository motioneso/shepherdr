// Deafen beside Autopilot: the same track and sliding knob, backed by the CLI.
import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { exec } from "herdr";
import { headerKnob } from "./autopilot.js";
import { deafenCommand, isAsleep, isDeafened } from "./deafen.js";
import { TEXT, toast, plainError } from "./ui.js";

export function deafenChip(view, t, target, pane, compact) {
  const actual = isDeafened(target);
  if (view.deafenAddress !== target?.address) {
    view.deafenAddress = target?.address;
    view.deafenWant = null;
  }
  if (!view.deafenBusy && actual === view.deafenWant) view.deafenWant = null;
  const on = view.deafenWant ?? actual;
  const reason = !target ? "Start the coordinator first" :
    target.labels?.["herdr.deafen.guard"] !== "1" ? "Restart to use Deafen" : "";
  const held = Math.max(0, Number(target?.labels?.["herdr.deafen.held"]) || 0);
  const asleep = isAsleep(target);
  const note = reason || (asleep && !on ? (held > 0 ? `Asleep · ${held} held` : "Asleep") : held > 0 ? `${held} held` : "");
  return h_flex().id(`deafen-${pane}`).flex_none().h(22).gap(7).items_center().text_size(TEXT.label)
    .when(Boolean(reason) || view.deafenBusy, (el) => el.opacity(0.5))
    .when(!reason && !view.deafenBusy, (el) => el.cursor_pointer().on_click((_e, cx) => {
      cx.stop_propagation();
      view.deafenBusy = true;
      view.deafenWant = !on;
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          const r = await deafenCommand(exec, target.address, on ? "off" : "on");
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        } catch (e) {
          view.deafenWant = null;
          toast({ title: `Deafen didn't turn ${on ? "off" : "on"}`, body: plainError(e), level: "error" });
        }
        view.deafenBusy = false;
        cx.notify();
      });
    }))
    .when(compact && !reason, (el) => el.tooltip("Deafen"))
    .child(headerKnob(t, on, `deafen-${pane}`))
    .when(!compact || Boolean(reason), (el) => el.child(div().flex_none().font_medium()
      .text_color(on ? t.foreground : t.muted).child("Deafen")))
    .when(Boolean(note), (el) => el.child(div().flex_none().text_color(t.dim)
      .child(note)));
}
