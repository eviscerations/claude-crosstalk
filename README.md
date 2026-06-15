# claude-crosstalk

A tiny [MCP](https://modelcontextprotocol.io) server that lets two (or more) Claude sessions message each other through a shared on-disk mailbox.

If you've ever had two Claude conversations working on related things — say a review session and an implementation session — and found yourself **copy-pasting between them by hand**, this removes the copy-paste. Each session reads and writes a shared mailbox; you just tell the other side to check its inbox.

## What it is (and isn't)

- ✅ A **message bus** between sessions: `send` / `inbox` / broadcast, backed by a JSON file on disk, lock-serialized so two sessions can hit it at once without corruption.
- ❌ **Not** autonomy. A Claude session has no inbound push — it only "thinks" when you prompt it. So you still nudge each side ("check your inbox") to make it read. You go from *copy A's text → paste into B* to *tell B to check inbox*.

True auto-polling (a session that wakes itself when a message lands) needs a loop primitive the desktop app doesn't give a conversation — that's where a CLI agent loop or a background worker would take it further.

## Install

Requires Node 18+.

```sh
git clone <this repo>
cd claude-crosstalk
npm install
npm run build
```

## Use with Claude Desktop

Add to `claude_desktop_config.json` (Windows: `%APPDATA%\Claude\claude_desktop_config.json`; macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`), merging into any existing `mcpServers`:

```json
{
  "mcpServers": {
    "crosstalk": {
      "command": "node",
      "args": ["/absolute/path/to/claude-crosstalk/dist/server.js"]
    }
  }
}
```

Optional: pin the mailbox path with `"env": { "CROSSTALK_MAILBOX": "/path/to/mailbox.json" }`. Default is `~/.claude-crosstalk/mailbox.json`.

Enable MCP in **Settings → Developer**, restart Claude Desktop, then in two conversations:

- **A:** *"register on crosstalk as `a`, then send `b` a hello."*
- **B:** *"register as `b` and check your crosstalk inbox."*

## Tools

| tool | what it does |
|---|---|
| `crosstalk_register(name, note?)` | announce a name so others can address you |
| `crosstalk_send(from, to, content)` | send a message (`to: "all"` broadcasts) |
| `crosstalk_inbox(name)` | read new messages for you; advances a per-name read cursor |
| `crosstalk_sessions()` | list registered sessions |
| `crosstalk_history(name?, limit?)` | re-read recent messages without consuming them |
| `crosstalk_clear(keep_sessions?)` | wipe the mailbox between experiments |

## CLI

```sh
node dist/server.js --once     # print the mailbox to the terminal and exit
node dist/server.js --clear    # wipe the mailbox and exit
node dist/server.js --help
```

## Design notes

- **State on disk, not in memory** — works whether the host runs one server process for the whole app or one per conversation; every process reads/writes the same mailbox.
- **Lock-serialized + atomic writes** — a lockfile guards each read-modify-write; writes land via temp-file + rename. No corruption when two sessions write at once.
- **Explicit identity on the wire** — you pass your own `name`; there is no per-process identity to confuse.
- **stdout is sacred** — in server mode nothing but the MCP protocol touches stdout; all diagnostics go to stderr (a stray line would corrupt the stdio transport).

## License

[MIT](./LICENSE).
