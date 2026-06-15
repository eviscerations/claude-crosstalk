#!/usr/bin/env node
/**
 * claude-crosstalk — a tiny MCP server that lets two (or more) Claude sessions
 * message each other through a shared on-disk mailbox.
 *
 * Design notes:
 *  - State lives on DISK (a JSON file), not in memory, so it works regardless of
 *    whether the host runs one server process for the whole app or one per
 *    conversation — every process reads/writes the same mailbox.
 *  - A lockfile serializes read-modify-write across processes (low-frequency use).
 *  - Identity is explicit on the wire (you pass your own `name`): no per-process
 *    identity to get confused if the host spawns servers per-connection.
 *  - NOTHING is ever written to stdout except the MCP protocol itself; all
 *    diagnostics go to stderr (a stray stdout line corrupts the stdio transport).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { promises as fs } from "node:fs";
import * as fssync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const MAILBOX =
  process.env.CROSSTALK_MAILBOX ||
  path.join(os.homedir(), ".claude-crosstalk", "mailbox.json");
const LOCK = MAILBOX + ".lock";

type Message = { id: number; ts: string; from: string; to: string; content: string };
type Session = { registered_at: string; last_seen: string; note?: string };
type Box = {
  nextId: number;
  messages: Message[];
  cursors: Record<string, number>;
  sessions: Record<string, Session>;
};

const emptyBox = (): Box => ({ nextId: 1, messages: [], cursors: {}, sessions: {} });

async function ensureDir(): Promise<void> {
  await fs.mkdir(path.dirname(MAILBOX), { recursive: true });
}

async function acquireLock(timeoutMs = 5000): Promise<() => void> {
  const start = Date.now();
  for (;;) {
    try {
      fssync.closeSync(fssync.openSync(LOCK, "wx")); // exclusive create
      return () => {
        try {
          fssync.unlinkSync(LOCK);
        } catch {
          /* ignore */
        }
      };
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      // steal a stale lock (crashed holder) older than 10s
      try {
        if (Date.now() - fssync.statSync(LOCK).mtimeMs > 10000) {
          fssync.unlinkSync(LOCK);
          continue;
        }
      } catch {
        /* lock vanished — retry */
      }
      if (Date.now() - start > timeoutMs) throw new Error("crosstalk: could not acquire mailbox lock");
      await new Promise((r) => setTimeout(r, 25 + Math.random() * 50));
    }
  }
}

async function readBox(): Promise<Box> {
  try {
    const b = JSON.parse(await fs.readFile(MAILBOX, "utf8")) as Partial<Box>;
    return {
      nextId: b.nextId ?? 1,
      messages: b.messages ?? [],
      cursors: b.cursors ?? {},
      sessions: b.sessions ?? {},
    };
  } catch (e: any) {
    if (e.code === "ENOENT") return emptyBox();
    throw e;
  }
}

async function writeBox(b: Box): Promise<void> {
  const tmp = `${MAILBOX}.tmp.${process.pid}`;
  await fs.writeFile(tmp, JSON.stringify(b, null, 2), "utf8");
  await fs.rename(tmp, MAILBOX); // atomic on the same volume
}

/** read → mutate → write, serialized by the lockfile. */
async function withBox<T>(fn: (b: Box) => T): Promise<T> {
  await ensureDir();
  const release = await acquireLock();
  try {
    const b = await readBox();
    const result = fn(b);
    await writeBox(b);
    return result;
  } finally {
    release();
  }
}

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
const touch = (b: Box, name: string, now: string) => {
  b.sessions[name] = {
    registered_at: b.sessions[name]?.registered_at ?? now,
    last_seen: now,
    note: b.sessions[name]?.note,
  };
};

const server = new McpServer({ name: "crosstalk", version: "1.0.0" });

server.tool(
  "crosstalk_register",
  "Announce this session under a name so other sessions can message it. Call once at the start; pick a short name (e.g. 'eyes', 'hands').",
  { name: z.string().describe("your session name"), note: z.string().optional().describe("optional one-liner: what you're working on") },
  async ({ name, note }) => {
    const now = new Date().toISOString();
    const sessions = await withBox((b) => {
      touch(b, name, now);
      if (note) b.sessions[name].note = note;
      if (!(name in b.cursors)) b.cursors[name] = 0;
      return Object.entries(b.sessions);
    });
    const list = sessions.map(([n, s]) => `  • ${n}${s.note ? ` — ${s.note}` : ""} (seen ${s.last_seen})`).join("\n");
    return text(`Registered as "${name}". Known sessions:\n${list || "  (only you)"}\n\nNow use crosstalk_send(from:"${name}", to:"<other>", content:"…") and crosstalk_inbox(name:"${name}").`);
  }
);

server.tool(
  "crosstalk_send",
  "Send a message to another session (or to 'all' to broadcast).",
  { from: z.string().describe("your session name"), to: z.string().describe("recipient session name, or 'all'"), content: z.string() },
  async ({ from, to, content }) => {
    const now = new Date().toISOString();
    const id = await withBox((b) => {
      const id = b.nextId++;
      b.messages.push({ id, ts: now, from, to, content });
      if (b.messages.length > 500) b.messages = b.messages.slice(-500);
      touch(b, from, now);
      return id;
    });
    return text(`Sent #${id} from "${from}" to "${to}".`);
  }
);

server.tool(
  "crosstalk_inbox",
  "Read NEW messages addressed to you (or broadcast). Advances your read cursor, so each message is returned only once.",
  { name: z.string().describe("your session name") },
  async ({ name }) => {
    const now = new Date().toISOString();
    const incoming = await withBox((b) => {
      const cur = b.cursors[name] ?? 0;
      const msgs = b.messages.filter((m) => m.id > cur && (m.to === name || m.to === "all") && m.from !== name);
      if (msgs.length) b.cursors[name] = Math.max(...msgs.map((m) => m.id));
      touch(b, name, now);
      return msgs;
    });
    if (!incoming.length) return text(`(no new messages for "${name}")`);
    return text(incoming.map((m) => `[#${m.id} ${m.ts}] ${m.from} → ${m.to}:\n${m.content}`).join("\n\n"));
  }
);

server.tool(
  "crosstalk_sessions",
  "List the sessions currently known to the mailbox.",
  {},
  async () => {
    const sessions = await withBox((b) => Object.entries(b.sessions));
    if (!sessions.length) return text("(no sessions registered yet)");
    return text(sessions.map(([n, s]) => `  • ${n}${s.note ? ` — ${s.note}` : ""} (registered ${s.registered_at}, seen ${s.last_seen})`).join("\n"));
  }
);

server.tool(
  "crosstalk_history",
  "Read recent messages WITHOUT advancing your cursor — for catching up or re-reading.",
  { name: z.string().optional().describe("filter to messages to/from this name; omit for everything"), limit: z.number().optional().describe("how many recent messages (default 20)") },
  async ({ name, limit }) => {
    const msgs = await withBox((b) => {
      let ms = b.messages;
      if (name) ms = ms.filter((m) => m.to === name || m.from === name || m.to === "all");
      return ms.slice(-(limit ?? 20));
    });
    if (!msgs.length) return text("(no messages)");
    return text(msgs.map((m) => `[#${m.id} ${m.ts}] ${m.from} → ${m.to}:\n${m.content}`).join("\n\n"));
  }
);

server.tool(
  "crosstalk_clear",
  "Wipe the mailbox — clears all messages and read cursors so you can start a clean experiment. Pass keep_sessions:true to keep the registered names.",
  { keep_sessions: z.boolean().optional().describe("keep session registrations (default false = full reset)") },
  async ({ keep_sessions }) => {
    const removed = await withBox((b) => {
      const n = b.messages.length;
      b.messages = [];
      b.cursors = {};
      b.nextId = 1;
      if (!keep_sessions) b.sessions = {};
      return n;
    });
    return text(`Mailbox cleared — removed ${removed} message(s)${keep_sessions ? " (kept sessions)" : " (full reset)"}.`);
  }
);

// ---- CLI mode (terminal) vs MCP server mode (stdio) ----
function dumpBoxHuman(b: Box): string {
  const sess = Object.entries(b.sessions);
  const out: string[] = [`mailbox: ${MAILBOX}`, ""];
  out.push(sess.length ? `sessions (${sess.length}):` : "sessions: (none)");
  for (const [n, s] of sess) out.push(`  • ${n}${s.note ? ` — ${s.note}` : ""}  (seen ${s.last_seen})`);
  out.push("", b.messages.length ? `messages (${b.messages.length}):` : "messages: (none)");
  for (const m of b.messages) out.push(`  [#${m.id} ${m.ts}] ${m.from} → ${m.to}: ${m.content.replace(/\s+/g, " ").slice(0, 120)}`);
  return out.join("\n");
}

async function main(): Promise<void> {
  const arg = process.argv[2];
  if (arg === "--once" || arg === "--read") {
    await ensureDir();
    process.stdout.write(dumpBoxHuman(await readBox()) + "\n");
    return;
  }
  if (arg === "--clear") {
    const removed = await withBox((b) => {
      const n = b.messages.length;
      b.messages = [];
      b.cursors = {};
      b.nextId = 1;
      b.sessions = {};
      return n;
    });
    process.stdout.write(`mailbox cleared — removed ${removed} message(s) (full reset)\n`);
    return;
  }
  if (arg === "--help" || arg === "-h") {
    process.stdout.write(
      "claude-crosstalk\n" +
        "  (no args)   run as an MCP stdio server (for Claude Desktop)\n" +
        "  --once      print the mailbox to the terminal and exit\n" +
        "  --clear     wipe the mailbox and exit\n" +
        "  --help      this message\n" +
        `mailbox: ${MAILBOX}  (override with the CROSSTALK_MAILBOX env var)\n`
    );
    return;
  }
  // default: run the MCP server over stdio
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`crosstalk MCP up — mailbox: ${MAILBOX}\n`);
}

main().catch((e) => {
  process.stderr.write(`crosstalk fatal: ${e?.stack || e}\n`);
  process.exit(1);
});
