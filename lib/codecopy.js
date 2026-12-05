// Fenced code in a mod's text: split it out and draw each block under a bar with its language and a
// Copy button. The bar says Copied only when the write to the clipboard went through, and "Couldn't copy"
// when it threw. A view keeps one `marks` object ({ id, ok }) and passes it in.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme } from "herdr";

const MONO = "JetBrains Mono";

/** text as an ordered list of { type: "md", text } and { type: "code", lang, code } */
export function splitCode(text) {
  const out = [];
  const re = /^```([^\n`]*)\n([\s\S]*?)\n```[ \t]*$/gm;
  const src = String(text ?? "");
  let at = 0, m;
  while ((m = re.exec(src))) {
    const before = src.slice(at, m.index).trim();
    if (before) out.push({ type: "md", text: before });
    out.push({ type: "code", lang: m[1].trim(), code: m[2] });
    at = m.index + m[0].length;
  }
  const rest = src.slice(at).trim();
  if (rest) out.push({ type: "md", text: rest });
  return out;
}

/** puts the code on the clipboard and notes how it went on the view for 1.5 s */
export function copyCode(view, id, code, cx) {
  let ok = true;
  try { cx.write_to_clipboard(String(code)); } catch { ok = false; }
  const mark = { id, ok };
  view.codeMark = mark;
  cx.timer.after(1500, (cx2) => { if (view.codeMark === mark) { view.codeMark = null; cx2.notify(); } });
  cx.notify();
}

/** one block: the bar (language, Copy) over the code, as in the chat */
export function codeBlock(view, id, lang, code) {
  const t = theme();
  const mark = view.codeMark?.id === id ? view.codeMark : null;
  const label = !mark ? "Copy" : mark.ok ? "Copied" : "Couldn't copy";
  return v_flex().w_full().min_w(0)
    .child(h_flex().w_full().h(28).pl(12).pr(4).items_center().rounded_t(8).bg(t.surface).border_1().border_b(0).border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(lang || "code"))
      .child(div().id(`code-copy-${id}`).h(22).px(6).flex().items_center().rounded(6).cursor_pointer().whitespace_nowrap().text_size(12)
        .text_color(mark ? (mark.ok ? t.foreground : t.ansi1) : t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); copyCode(view, id, code, cx); })
        .child(label)))
    .child(div().w_full().px(12).py(8).rounded_b(8).bg(t.surface).border_1().border_color(t.border).font_family(MONO).text_size(12.5).text_color(t.foreground)
      .child(v_flex().w_full().children(String(code).split("\n").map((l) => div().min_h(19).child(l || " ")))));
}
