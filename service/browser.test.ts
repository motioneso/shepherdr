import { expect, test } from "bun:test";
import { noAnswer, noStream } from "./browser.ts";

test("the Browser panel says agent-browser is missing rather than silent", () => {
  expect(noAnswer("herdr-browser: agent-browser isn't installed here. Install it: npm i -g agent-browser@0.41.1\n"))
    .toBe("agent-browser isn't installed on this machine.");
  expect(noAnswer("")).toBe("agent-browser didn't answer.");
});

test("the Browser panel says why there is no live view when Chrome never started", () => {
  expect(noStream('{"success":false,"error":"Chrome exited early ... FATAL:zygote_host_impl_linux.cc:144] No usable sandbox! If you are running on Ubuntu 23.10+"}'))
    .toBe("Chrome can't start on this machine because it has no usable sandbox.");
  expect(noStream("")).toBe("The browser's stream isn't on.");
});
