import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// a stand-in hc that records its arguments (and can fail), so no real label is touched
const dir = mkdtempSync(join(tmpdir(), "shep-secrets-"));
const log = join(dir, "hc.log");
const fake = join(dir, "hc");
writeFileSync(fake, `#!/bin/sh\necho "$@" >> "${log}"\n[ -f "${dir}/fail" ] && exit 1\nexit 0\n`);
chmodSync(fake, 0o755);
process.env.SHEPHERDR_HC = fake;
const { Secrets } = await import("./secrets.ts");

const hub = () => { const sent: [string, string][] = []; return { sent, hub: { terminals: new Map(), send: async (a: string, t: string) => { sent.push([a, t]); return { code: 0, stdout: "", stderr: "" }; } } as any }; };

test("the x on a secret card clears its label and tells the agent it was dismissed, with no value", async () => {
  const h = hub();
  await new Secrets(h.hub).dismiss("LASTFM_KEY", { address: "t9" });
  expect(readFileSync(log, "utf8")).toContain("label t9 herdr.secret.ask.LASTFM_KEY=");
  expect(h.sent.length).toBe(1);
  expect(h.sent[0][0]).toBe("t9");
  expect(h.sent[0][1]).toContain("Question closed: LASTFM_KEY");
  expect(h.sent[0][1]).not.toContain("Declined");
});

test("a label that can't be cleared is an error and the agent is told nothing", async () => {
  writeFileSync(join(dir, "fail"), "");
  const h = hub();
  await expect(new Secrets(h.hub).dismiss("LASTFM_KEY", { address: "t9" })).rejects.toThrow("Couldn't close");
  expect(h.sent.length).toBe(0);
});
