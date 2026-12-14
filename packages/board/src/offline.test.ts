import * as encoding from "lib0/encoding";
import { expect, it } from "vitest";
import { isDocumentUpdate, skipQueuedUpdatesWhileOffline } from "./offline.ts";

const msg = (type: number, sub?: number) => {
  const e = encoding.createEncoder();
  encoding.writeVarString(e, "board-1");
  encoding.writeVarUint(e, type);
  if (sub !== undefined) encoding.writeVarUint(e, sub);
  encoding.writeVarUint8Array(e, new Uint8Array([1, 2, 3]));
  return encoding.toUint8Array(e);
};

it("recognises document updates and nothing else", () => {
  expect(isDocumentUpdate(msg(0, 2))).toBe(true);
  expect(isDocumentUpdate(msg(0, 0))).toBe(false); // sync step 1
  expect(isDocumentUpdate(msg(0, 1))).toBe(false); // sync step 2
  expect(isDocumentUpdate(msg(1))).toBe(false); // awareness
  expect(isDocumentUpdate(new Uint8Array([255]))).toBe(false);
});

it("keeps document updates out of the offline queue, and everything else in", () => {
  const queue: unknown[] = [];
  const socket = { addToQueue: (m: unknown) => queue.push(m) };
  expect(skipQueuedUpdatesWhileOffline({ configuration: { websocketProvider: socket } })).toBe(true);
  socket.addToQueue(msg(0, 2));
  socket.addToQueue(msg(1));
  socket.addToQueue(msg(0, 0));
  expect(queue).toHaveLength(2);
});

it("does nothing if the provider has no queue to patch", () => {
  expect(skipQueuedUpdatesWhileOffline({ configuration: { websocketProvider: {} } })).toBe(false);
});
