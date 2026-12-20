# Kanbantt

A client-side kanban board with four views and three storage modes. No accounts, no backend required.

- **Board / Calendar / Timeline / Matrix** — four views over the same cards
- **Local mode** (default): all data lives in your browser's localStorage; works offline, zero setup
- **Google Drive sync** (optional): convergent sync across devices and browsers via your own Drive
- **MCP mode** (optional): the board becomes a live client of any MCP server implementing the Kanbantt board contract

Live instance: https://kanbantt.icehunter.net

## Quickstart (dev)

```
npm install
npm run dev
```

Tests: `npm test` · Lint: `npm run lint` · Production build: `npm run build`

## Storage modes

**Local.** The default. One localStorage blob per browser profile. Nothing leaves your machine. No connection required, ever.

**Google Drive sync.** Click Connect Google in the toolbar. Uses the `drive.file` scope, so the app can only see the file it creates. Concurrent edits from multiple devices merge convergently; a genuine same-card conflict surfaces as a blocking choice in the UI, never a silent auto-merge.

**MCP.** Point the board at an MCP server (a "spine") in Connection settings: server URL plus Bearer token. The board polls the server and renders its state as the source of truth; Local mode remains available as a fallback if the server is unreachable.

## Bring your own spine (MCP mode)

The board speaks a documented MCP contract: [docs/kanbantt-mcp-spec.md](docs/kanbantt-mcp-spec.md). Any server that conforms can drive the board.

Implementing a server? Start with [docs/BYO-SPINE.md](docs/BYO-SPINE.md): the short list of requirements that make a spec-conformant server actually work from a browser client (CORS, session headers, version tokens), plus how the board reports failures while you debug.

The in-repo mock spine harness (`src/lib/spine-mcp-test-server.js`) is contracted to exact parity with the board's own `LocalProvider`, not to mirror any specific real spine — see [docs/HARNESS-FIDELITY-CONTRACT.md](docs/HARNESS-FIDELITY-CONTRACT.md).

## Token handling

Bearer tokens are held in memory by default and forgotten on reload. "Remember on this device" is opt-in and stores the token in this browser's localStorage. Tokens are only ever sent to the spine URL you configured.

## Private-name check

`npm run check:private-names` (`scripts/check-private-names.mjs`) scans the content and path of every tracked file at HEAD (`--index` scans the staged content instead) and exits non-zero on any hit, printing `path:line` and the kind of hit.

- **Account name.** Always checked. It is derived at runtime from `USERNAME`, else the last part of `USERPROFILE` or the home folder, is never stored in a file, and is printed only as `<account name>`.
- **Other names.** Read from the JSON file named by the `PRIVATE_NAMES_FILE` env var, else `.private-names.local` in the repo root (ignored by the `*.local` rule; never commit it). The file uses the shared names-file format, so one file can serve several repositories; `exclude_paths` and `allow_tokens` entries are keyed by repo id, and only the entries for `--repo <id>` (default `kanbantt-app`) apply:

  ```json
  {
    "words": ["Examplename"],
    "patterns": ["X:\\private\\"],
    "exclude_paths": { "kanbantt-app": ["package-lock.json", "docs/vendor/*.md"] },
    "allow_tokens": { "kanbantt-app": { "src/lib/example.js": ["examplename-tools"] } }
  }
  ```

  `words` match whole words, case-insensitive. `patterns` match case-insensitive literal substrings. `exclude_paths` are repo-relative paths or simple globs (`*`, `**`, `?`; a trailing `/` skips a folder) of files skipped entirely. `allow_tokens` lists exact (case-sensitive) tokens for one repo-relative path: in that file, a hit is ignored only when the matched text lies entirely inside an occurrence of one of its tokens on the same line (above, `Examplename` inside `examplename-tools`); any other hit on that line or elsewhere still counts. Tokens apply to text lines only, not to file paths or binary files. Every key is optional. With no file, only the account name is checked and a one-line note says so. A malformed file, an unknown option or `--repo` without a value exits 2 with a message.
