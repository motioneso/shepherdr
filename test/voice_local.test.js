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

test("a local call starts with the same tools as the ElevenLabs agent", () => {
  const m = localStart("Ada");
  expect(m.type).toBe("start");
  expect(m.tools.map((t) => t.name)).toEqual(["send_to_agent", "read_chat"]);
  expect(m.tools[0].input_schema.required).toEqual(["text"]);
  expect(m.greeting).toContain("Ada");
});

test("replies are spoken, working and idle are quiet notes, blocked is spoken", () => {
  expect(localReply("Ada", "done").speak).toBe(true);
  expect(localStatus("Ada", "working").speak).toBe(false);
  expect(localStatus("Ada", "idle").speak).toBe(false);
  expect(localStatus("Ada", "blocked", "which file?").speak).toBe(true);
  expect(localStatus("Ada", "weird")).toBeNull();
});
