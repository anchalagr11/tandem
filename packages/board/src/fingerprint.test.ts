import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { fingerprint } from "./fingerprint.ts";

const shared = JSON.parse(readFileSync(new URL("../../../policy/fingerprints.json", import.meta.url), "utf8"));

it("matches the shared fingerprint examples (same as Python)", () => {
  for (const ex of shared.examples) expect(fingerprint(ex.task)).toBe(ex.fingerprint);
});
