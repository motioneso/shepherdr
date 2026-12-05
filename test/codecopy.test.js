import { describe, expect, test, mock } from "bun:test";

// the window's modules exist only inside Herdr: stand-ins are enough to test the splitting and the copy mark
const chain = () => new Proxy(function () {}, { get: () => chain(), apply: () => chain() });
mock.module("gpui-kit", () => ({ div: chain }));
mock.module("gpui-base", () => ({ h_flex: chain, v_flex: chain }));
mock.module("herdr", () => ({ theme: () => new Proxy({}, { get: () => "#000" }) }));

const { splitCode, copyCode } = await import("../lib/codecopy.js").catch(() => import("../ben/mods/inbox/codecopy.js"));

describe("code blocks in a mod's text", () => {
  test("splits text and fenced code, the code with no newline at its end", () => {
    const parts = splitCode("Run this:\n\n```bash\nls -la /tmp\n```\n\nthen that.");
    expect(parts).toEqual([
      { type: "md", text: "Run this:" },
      { type: "code", lang: "bash", code: "ls -la /tmp" },
      { type: "md", text: "then that." },
    ]);
  });

  test("a long command stays one line and a prompt mark is kept as written", () => {
    const cmd = "$ git log --oneline " + "--decorate ".repeat(30);
    expect(splitCode("```\n" + cmd + "\n```")).toEqual([{ type: "code", lang: "", code: cmd }]);
  });

  test("an empty block, CRLF text and a tilde fence", () => {
    expect(splitCode("```\n```\n\nRun this:\n\n```bash\nls -la\n```")).toEqual([
      { type: "code", lang: "", code: "" },
      { type: "md", text: "Run this:" },
      { type: "code", lang: "bash", code: "ls -la" },
    ]);
    expect(splitCode("Run:\r\n```bash\r\nls -la\r\n```\r\ndone")[1].code).toBe("ls -la");
    expect(splitCode("  ~~~sh\necho a\n~~~")).toEqual([{ type: "code", lang: "sh", code: "echo a" }]);
  });

  test("text with no fence is one text; nothing gives nothing", () => {
    expect(splitCode("just words")).toEqual([{ type: "md", text: "just words" }]);
    expect(splitCode(undefined)).toEqual([]);
  });

  test("copy says it worked only when the clipboard took it", () => {
    const view = {};
    const timers = [];
    const cx = (fail) => { const o = { write_to_clipboard: (t) => { if (fail) throw new Error("no"); o.last = t; }, notify() {}, timer: { after: (_ms, f) => timers.push(f) } }; return o; };
    const ok = cx(false);
    copyCode(view, "a", "echo hi", ok);
    expect(ok.last).toBe("echo hi");
    expect(view.codeMark).toEqual({ id: "a", ok: true });
    copyCode(view, "b", "echo hi", cx(true));
    expect(view.codeMark).toEqual({ id: "b", ok: false });
    timers.at(-1)({ notify() {} });
    expect(view.codeMark).toBeNull();
  });
});
