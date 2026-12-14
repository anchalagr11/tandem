import { useState, type FormEvent } from "react";
import { WebSocketStatus } from "@hocuspocus/provider";
import {
  addTask,
  archiveTask,
  editTask,
  moveTask,
  setDescription,
  type Column,
  type Task,
} from "@tandem/board";
import type * as Y from "yjs";
import { useBoard, type BoardConnection } from "./useBoard.ts";
import { boardIdFromUrl, getName, setName } from "./session.ts";

export function App() {
  const [name, setNameState] = useState(getName());
  if (!name) {
    return (
      <NamePrompt
        onSubmit={(n) => {
          setName(n);
          setNameState(n);
        }}
      />
    );
  }
  return <Board boardId={boardIdFromUrl()} userName={name} />;
}

function NamePrompt({ onSubmit }: { onSubmit: (name: string) => void }) {
  const [value, setValue] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (value.trim()) onSubmit(value.trim());
  };
  return (
    <form className="name-prompt" onSubmit={submit}>
      <h1>Tandem</h1>
      <label>
        Your name
        <input data-testid="name-input" autoFocus value={value} onChange={(e) => setValue(e.target.value)} />
      </label>
      <button type="submit">Join board</button>
    </form>
  );
}

function Board({ boardId, userName }: { boardId: string; userName: string }) {
  const conn = useBoard(boardId, userName);
  if (!conn) return null;
  const origin = `user:${userName}`;
  const { board, doc } = conn;

  return (
    <div className="app">
      <Header conn={conn} boardId={boardId} />
      {board.columns.length === 0 ? (
        <p className="empty">Waiting for the board to load from the server…</p>
      ) : (
        <main className="columns">
          {board.columns.map((col) => (
            <ColumnView
              key={col.id}
              doc={doc}
              column={col}
              tasks={board.tasks.filter((t) => t.columnId === col.id && !t.archived)}
              origin={origin}
            />
          ))}
        </main>
      )}
    </div>
  );
}

function Header({ conn, boardId }: { conn: BoardConnection; boardId: string }) {
  const { status, offline, setOffline, peers, unsynced } = conn;
  const label = offline
    ? "Offline"
    : status === WebSocketStatus.Connected
      ? unsynced > 0
        ? "Syncing…"
        : "Live"
      : status === WebSocketStatus.Connecting
        ? "Connecting…"
        : "Disconnected";
  return (
    <header className="header">
      <h1>
        Tandem <span className="board-id">/ {boardId}</span>
      </h1>
      <div className="presence" data-testid="presence">
        {peers.map((p) => (
          <span
            key={p.clientId}
            className="avatar"
            title={p.self ? `${p.name} (you)` : p.name}
            style={{ background: p.color }}
            data-testid="presence-avatar"
          >
            {p.name.slice(0, 1).toUpperCase()}
          </span>
        ))}
      </div>
      <span className={`status status-${offline ? "offline" : status}`} data-testid="status">
        {label}
      </span>
      <button
        className={offline ? "reconnect" : "disconnect"}
        data-testid="toggle-connection"
        onClick={() => setOffline(!offline)}
      >
        {offline ? "Reconnect" : "Disconnect"}
      </button>
    </header>
  );
}

const DRAG_TYPE = "application/x-tandem-task";

function ColumnView({
  doc,
  column,
  tasks,
  origin,
}: {
  doc: Y.Doc;
  column: Column;
  tasks: Task[];
  origin: string;
}) {
  const [draft, setDraft] = useState("");
  const add = (e: FormEvent) => {
    e.preventDefault();
    if (!draft.trim()) return;
    addTask(doc, { columnId: column.id, title: draft.trim() }, origin);
    setDraft("");
  };
  const dropAt = (index: number) => (e: React.DragEvent) => {
    const id = e.dataTransfer.getData(DRAG_TYPE);
    if (!id) return;
    e.preventDefault();
    e.stopPropagation();
    moveTask(doc, id, column.id, index, origin);
  };

  return (
    <section
      className="column"
      data-testid={`column-${column.title}`}
      onDragOver={(e) => e.preventDefault()}
      onDrop={dropAt(tasks.length)}
    >
      <h2>
        {column.title} <span className="count">{tasks.length}</span>
      </h2>
      <ul>
        {tasks.map((task, i) => (
          <li key={task.id} onDragOver={(e) => e.preventDefault()} onDrop={dropAt(i)}>
            <TaskCard doc={doc} task={task} origin={origin} />
          </li>
        ))}
      </ul>
      <form onSubmit={add} className="add-task">
        <input
          placeholder="Add a task"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          data-testid={`add-task-${column.title}`}
        />
      </form>
    </section>
  );
}

function TaskCard({ doc, task, origin }: { doc: Y.Doc; task: Task; origin: string }) {
  const [open, setOpen] = useState(false);
  return (
    <article
      className="card"
      draggable
      data-testid="task"
      onDragStart={(e) => e.dataTransfer.setData(DRAG_TYPE, task.id)}
    >
      <input
        className="card-title"
        aria-label="Task title"
        data-testid="task-title"
        value={task.title}
        onChange={(e) => editTask(doc, task.id, { title: e.target.value }, origin)}
      />
      <div className="card-meta">
        <input
          className="assignee"
          placeholder="Unassigned"
          aria-label="Assignee"
          value={task.assignee ?? ""}
          onChange={(e) => editTask(doc, task.id, { assignee: e.target.value || null }, origin)}
        />
        <button className="link" onClick={() => setOpen(!open)}>
          {open ? "Hide" : "Details"}
        </button>
        <button className="link" onClick={() => archiveTask(doc, task.id, origin)}>
          Archive
        </button>
      </div>
      {open && (
        <textarea
          aria-label="Description"
          placeholder="Description"
          value={task.description}
          onChange={(e) => setDescription(doc, task.id, e.target.value, origin)}
        />
      )}
    </article>
  );
}
