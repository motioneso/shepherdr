import { expect, test } from "bun:test";
import { noAnswer } from "./browser.ts";

test("the Browser panel says agent-browser is missing rather than silent", () => {
  expect(noAnswer("herdr-browser: agent-browser isn't installed here. Install it: npm i -g agent-browser@0.41.1\n"))
    .toBe("agent-browser isn't installed on this machine.");
  expect(noAnswer("")).toBe("agent-browser didn't answer.");
});
