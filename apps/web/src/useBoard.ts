import { useEffect, useState, useSyncExternalStore } from "react";
import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import { HocuspocusProvider, WebSocketStatus } from "@hocuspocus/provider";
import { skipQueuedUpdatesWhileOffline, snapshot } from "@tandem/board";
import { colorFor } from "./session.ts";

const SYNC_URL = import.meta.env.VITE_SYNC_URL ?? "ws://localhost:1234";

type Snapshot = ReturnType<typeof snapshot>;

export interface Peer {
  clientId: number;
  name: string;
  color: string;
  self: boolean;
}

export interface BoardConnection {
  doc: Y.Doc;
  board: Snapshot;
  status: WebSocketStatus;
  /** True when the user pressed the disconnect button (simulated offline). */
  offline: boolean;
  setOffline: (offline: boolean) => void;
  peers: Peer[];
  /** Local edits not yet acknowledged by the server. */
  unsynced: number;
}

interface Conn {
  doc: Y.Doc;
  local: IndexeddbPersistence;
  provider: HocuspocusProvider;
  store: { get: () => Snapshot; subscribe: (l: () => void) => () => void };
}

function open(boardId: string): Conn {
  const doc = new Y.Doc();
  // Offline copy in the browser. Edits made while disconnected live here and
  // are merged with the server when the provider reconnects.
  const local = new IndexeddbPersistence(`tandem:${boardId}`, doc);
  const provider = new HocuspocusProvider({ url: SYNC_URL, name: boardId, document: doc });
  // Offline edits reach the server through the reconnect handshake as one
  // diff, not as a replay of every keystroke (see docs/load-test.md).
  skipQueuedUpdatesWhileOffline(provider);

  // External store for React: a JSON snapshot rebuilt on every doc update.
  let current = snapshot(doc);
  const listeners = new Set<() => void>();
  doc.on("update", () => {
    current = snapshot(doc);
    listeners.forEach((l) => l());
  });
  const store = {
    get: () => current,
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
  };
  return { doc, local, provider, store };
}

function close(conn: Conn) {
  conn.provider.destroy();
  void conn.local.destroy();
  conn.doc.destroy();
}

const EMPTY: Snapshot = { columns: [], tasks: [] };
const emptyStore = { get: () => EMPTY, subscribe: () => () => {} };

export function useBoard(boardId: string, userName: string): BoardConnection | null {
  // Created in an effect (not useMemo) so StrictMode's mount/unmount/mount
  // cycle cannot leave us holding a destroyed doc.
  const [conn, setConn] = useState<Conn | null>(null);
  useEffect(() => {
    const c = open(boardId);
    setConn(c);
    return () => close(c);
  }, [boardId]);

  const store = conn?.store ?? emptyStore;
  const board = useSyncExternalStore(store.subscribe, store.get);

  const [status, setStatus] = useState<WebSocketStatus>(WebSocketStatus.Connecting);
  const [offline, setOfflineState] = useState(false);
  const [peers, setPeers] = useState<Peer[]>([]);
  const [unsynced, setUnsynced] = useState(0);

  useEffect(() => {
    if (!conn) return;
    const { provider } = conn;
    const onStatus = ({ status }: { status: WebSocketStatus }) => setStatus(status);
    const onUnsynced = ({ number }: { number: number }) => setUnsynced(number);
    provider.on("status", onStatus);
    provider.on("unsyncedChanges", onUnsynced);
    return () => {
      provider.off("status", onStatus);
      provider.off("unsyncedChanges", onUnsynced);
    };
  }, [conn]);

  // Presence ("who's online") via Yjs awareness.
  useEffect(() => {
    const awareness = conn?.provider.awareness;
    if (!awareness) return;
    awareness.setLocalStateField("user", { name: userName, color: colorFor(userName) });
    const update = () => {
      const list: Peer[] = [];
      awareness.getStates().forEach((state, clientId) => {
        const user = state.user as { name: string; color: string } | undefined;
        if (user) list.push({ clientId, ...user, self: clientId === awareness.clientID });
      });
      list.sort((a, b) => Number(b.self) - Number(a.self) || a.name.localeCompare(b.name));
      setPeers(list);
    };
    awareness.on("change", update);
    update();
    return () => awareness.off("change", update);
  }, [conn, userName]);

  if (!conn) return null;

  const setOffline = (next: boolean) => {
    setOfflineState(next);
    if (next) conn.provider.disconnect();
    else void conn.provider.connect();
  };

  return {
    doc: conn.doc,
    board,
    status,
    offline,
    setOffline,
    // While offline, remote presence is stale: show only ourselves.
    peers: offline ? peers.filter((p) => p.self) : peers,
    unsynced,
  };
}
