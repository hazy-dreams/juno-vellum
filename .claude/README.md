# Claude Code Configuration

Slash commands, hooks and settings for working on this repo with Claude Code. Other coding agents can use the commands too: point them at the `SKILL.md` file.

## Commands

Each command is a skill in `.claude/skills/<name>/SKILL.md`:

- **`/update`**: Restart the assistant from this checkout with `vellum ps`, `vellum sleep` and `vellum wake`, pulling the latest `main` first when you're on `main`.
- **`/add-mcp-integration`**: Add a vendor's remote MCP server to the bundled integrations catalog, from checking its OAuth support to opening the PR.
- **`/cli-testing`**: Test a running assistant end to end from the terminal.
