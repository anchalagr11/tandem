import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkProposal, type AgentPolicy } from "./index.ts";

const root = new URL("../../../policy/", import.meta.url);
const policy = JSON.parse(readFileSync(new URL("agent-policy.json", root), "utf8")) as AgentPolicy;
const shared = JSON.parse(readFileSync(new URL("cases.json", root), "utf8"));

describe("checkProposal (shared cases)", () => {
  for (const c of shared.cases) {
    it(c.name, () => {
      const rules = [...new Set(checkProposal(c.board ?? shared.board, c.ops, policy, shared.requestedBy).map((v) => v.rule))];
      expect(rules.sort()).toEqual([...c.violations].sort());
    });
  }
});
