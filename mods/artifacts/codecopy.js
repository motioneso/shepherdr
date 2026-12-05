// Fenced code in a mod's text: split it out and draw each block under a bar with its language and a
// Copy button. The bar says Copied only when the write to the clipboard went through, and "Couldn't copy"
// when it threw. The view holds the last result on `codeMark` ({ id, ok }).
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme } from "herdr";

const MONO = "JetBrains Mono";

/** text as an ordered list of { type: "md", text } and { type: "code", lang, code }. A fence is 3+ backticks or
    tildes after up to 3 spaces; it closes on the same mark; an unclosed one runs to the end. */
export function splitCode(text) {
  const out = [];
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  let md = [], fence = null;
  const flush = () => { const t = md.join("\n").trim(); if (t) out.push({ type: "md", text: t }); md = []; };
  for (const line of lines) {
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (close && close[1][0] === fence.mark && close[1].length >= fence.len) { out.push({ type: "code", lang: fence.lang, code: fence.body.join("\n") }); fence = null; }
      else fence.body.push(line);
      continue;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})([^`]*)$/);
    if (open) { flush(); fence = { mark: open[1][0], len: open[1].length, lang: open[2].trim().split(/\s+/)[0] ?? "", body: [] }; }
    else md.push(line);
  }
  if (fence) out.push({ type: "code", lang: fence.lang, code: fence.body.join("\n") });
  flush();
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
    .child(div().w_full().px(12).py(8).rounded_b(8).overflow_hidden().bg(t.surface).border_1().border_color(t.border).font_family(MONO).text_size(12.5).text_color(t.foreground)
      .child(v_flex().w_full().children(String(code).split("\n").map((l) => div().min_h(19).child(l || " ")))));
}
