# Claude Tmux

A VS Code extension that opens Claude Code in a persistent named tmux session.

## Features

- **Open Session** — Attach to an existing Claude tmux session from VS Code's integrated terminal.
- **New Session** — Create a new named tmux session running Claude Code.
- **Kill Session** — Terminate a specific Claude tmux session.
- **Kill Current Session** — Terminate the session associated with the active terminal.

When a Claude terminal is focused, quick-action icons appear in the editor title bar for creating and killing sessions.

## Requirements

- [tmux](https://github.com/tmux/tmux) installed and available on `PATH`
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI installed

## Usage

Open the Command Palette (`Cmd+Shift+P`) and run any of these commands:

| Command | Description |
|---|---|
| `Claude: Open Tmux Session` | Attach to an existing session |
| `Claude: New Tmux Session` | Create a new session |
| `Claude: Kill Tmux Session` | Kill a session by name |

## Development

```sh
npm install
npm run compile   # build once
npm run watch     # rebuild on changes
npm run package   # produce .vsix
```

Install the `.vsix` locally:

```sh
code --install-extension claude-tmux-*.vsix
```

## License

MIT
