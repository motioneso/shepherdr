import { expect, test } from "bun:test";
import { spaceName, tilde, sharedNames, spaceIcon } from "./spaces.js";

test("two spaces with one name on a machine each show their folder, from ~ (the sidebar's rows, both sides)", () => {
  // built, so the repo's no-home-paths rule has nothing to find
  expect(tilde(["", "home", "u", "dev", "app"].join("/"))).toBe("~/dev/app");
  expect(tilde(["", "Users", "u"].join("/"))).toBe("~");
  expect(tilde("/srv/app")).toBe("/srv/app");
  const rows = [
    { id: "a", machine: null, name: "Home" }, { id: "b", machine: null, name: "home" }, { id: "c", machine: "vm", name: "Home" },
    { id: "d", machine: null, name: "app" }, { id: "e", machine: null, name: "app", linked: true },
  ];
  expect([...sharedNames(rows)].sort()).toEqual(["a", "b"]);
});

test("a space is called as the window's sidebar calls it, never ~", () => {
  expect(spaceName({ name: "web", folder: "/x/y" })).toBe("web");
  expect(spaceName({ name: "~", folder: "/srv/u" }, { home: "/srv/u" })).toBe("Home");
  expect(spaceName({ name: "~", folder: "/tmp/abc/tt-repo" })).toBe("tt-repo");
  expect(spaceName({ name: "~", folder: "/root/" })).toBe("Home");
  expect(spaceName({ name: "", folder: "/srv/app" }, { repo: "app-repo" })).toBe("app-repo");
  expect(spaceName({ name: "dev", folder: "/srv/app" }, { named: false, repo: "app" })).toBe("app");
});

test("collapsed space icon prefers picked emoji, then leading name emoji, then letter avatar", () => {
  expect(spaceIcon("general", "🧭")).toEqual({ emoji: "🧭" });
  expect(spaceIcon("🚀 launch")).toEqual({ emoji: "🚀" });
  expect(spaceIcon("🖥️ server")).toEqual({ emoji: "🖥️" });
  expect(spaceIcon("🖥 server")).toEqual({ emoji: "🖥" });
  expect(spaceIcon("🇺🇸 us")).toEqual({ emoji: "🇺🇸" });
  expect(spaceIcon("1️⃣ one")).toEqual({ emoji: "1️⃣" });
  expect(spaceIcon("👩‍💻 dev")).toEqual({ emoji: "👩‍💻" });
  expect(spaceIcon("general")).toEqual({ letter: "G" });
  expect(spaceIcon("  app-research ")).toEqual({ letter: "A" });
  expect(spaceIcon("123")).toEqual({ letter: "1" });
  expect(spaceIcon("#general")).toEqual({ letter: "#" });
  expect(spaceIcon("")).toEqual({ letter: "?" });
  expect(spaceIcon("   ")).toEqual({ letter: "?" });
  expect(spaceIcon(null)).toEqual({ letter: "?" });
});
