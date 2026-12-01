// The local voice service helpers in core/voice.js.
import { test, expect } from "bun:test";
import { backendOf, localPort, localUrl, localStart, localReply, localStatus } from "../core/voice.js";

test("the voice is local unless the setting says elevenlabs", () => {
  expect(backendOf("")).toBe("local");
  expect(backendOf("VOICE_PORT=5191\n")).toBe("local");
  expect(backendOf("VOICE_BACKEND=elevenlabs\n")).toBe("elevenlabs");
  expect(backendOf("VOICE_BACKEND=nonsense\n")).toBe("local");
});

test("the service address comes from the env file", () => {
  expect(localUrl("")).toBe("ws://127.0.0.1:5191");
  expect(localPort("VOICE_PORT=5195\n")).toBe(5195);
  expect(localPort("VOICE_PORT=99999\n")).toBe(5191);
  expect(localUrl("VOICE_URL=ws://100.64.0.1:5191\n")).toBe("ws://100.64.0.1:5191");
  expect(localUrl("VOICE_URL=http://evil/x y\n")).toBe("ws://127.0.0.1:5191");
});

test("a local call starts with a greeting and no model setup", () => {
  const m = localStart("Ada");
  expect(m.type).toBe("start");
  expect(m.greeting).toContain("Ada");
  expect(m.tools).toBeUndefined();
  expect(m.prompt).toBeUndefined();
});

test("the agent's reply goes to the service as written, and only a blocked status is spoken", () => {
  const r = localReply("Ada", "**done** with it");
  expect(r).toEqual({ type: "update", speak: true, raw: "**done** with it" });
  expect(localStatus("Ada", "working")).toBeNull();
  expect(localStatus("Ada", "idle")).toBeNull();
  expect(localStatus("Ada", "blocked", "which file?").raw).toContain("which file?");
  expect(localStatus("Ada", "blocked").speak).toBe(true);
});
