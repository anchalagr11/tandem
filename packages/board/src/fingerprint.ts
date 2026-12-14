import { createHash } from "node:crypto";
import type { Task } from "./schema.ts";

/**
 * Stable hash of a task's user-visible fields, used to tell whether a task
 * changed since an agent planned against it. Node-only (not exported from
 * the package index, so the browser bundle never pulls in node:crypto).
 *
 * Must match fingerprint() in services/agent/app/fork.py byte for byte:
 * sha256 over a compact JSON array of the fields in a fixed order, first 16
 * hex chars. policy/fingerprints.json pins examples both sides test against.
 */
// order is included so that reordering a task within its column also makes
// a waiting proposal stale.
export const FINGERPRINT_FIELDS = ["title", "description", "columnId", "order", "assignee", "archived"] as const;

export function fingerprint(task: Pick<Task, (typeof FINGERPRINT_FIELDS)[number]>): string {
  const values = FINGERPRINT_FIELDS.map((k) => task[k] ?? null);
  return createHash("sha256").update(JSON.stringify(values), "utf8").digest("hex").slice(0, 16);
}
