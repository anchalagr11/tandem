import * as decoding from "lib0/decoding";

/**
 * Stop the Hocuspocus provider from queueing document updates while offline.
 *
 * Found by the week 8 load test: while the socket is closed, the provider
 * queues every local change as its own message (one per keystroke, without
 * limit) and replays the whole queue when it reconnects. That replay is
 * redundant. On reconnect the provider and server run the Yjs sync handshake,
 * which exchanges state vectors and sends everything the server is missing as
 * one diff. With 50 people reconnecting at once, the replays (about 1,600
 * tiny updates each) made the server apply and merge ~80,000 updates one by
 * one, so reconnecting took seconds and presence froze.
 *
 * Only document updates are dropped. Awareness, auth and stateless messages
 * still queue as before, and so do the handshake's own messages.
 *
 * The provider's queue is not public API, so this patches the instance
 * defensively: if a future provider version changes it, this does nothing.
 */
export function skipQueuedUpdatesWhileOffline(provider: { configuration: { websocketProvider: unknown } }): boolean {
  const socket = provider.configuration.websocketProvider as { addToQueue?: (message: unknown) => void } | undefined;
  if (!socket || typeof socket.addToQueue !== "function") return false;
  const original = socket.addToQueue.bind(socket);
  socket.addToQueue = (message: unknown) => {
    if (message instanceof Uint8Array && isDocumentUpdate(message)) return;
    original(message);
  };
  return true;
}

const MESSAGE_SYNC = 0; // Hocuspocus MessageType.Sync
const SYNC_UPDATE = 2; // y-protocols messageYjsUpdate

/** [documentName][Sync][Update][update bytes] */
export function isDocumentUpdate(message: Uint8Array): boolean {
  try {
    const d = decoding.createDecoder(message);
    decoding.readVarString(d);
    if (decoding.readVarUint(d) !== MESSAGE_SYNC) return false;
    return decoding.readVarUint(d) === SYNC_UPDATE;
  } catch {
    return false;
  }
}
