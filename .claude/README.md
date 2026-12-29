# Claude Code Configuration

Slash commands, hooks and settings for working on this repo with Claude Code. Other coding agents can use the commands too: point them at the `SKILL.md` file.

## Commands

Each command is a skill in `.claude/skills/<name>/SKILL.md`:

- **`/update`**: Restart the assistant from this checkout with `vellum ps`, `vellum sleep` and `vellum wake`, pulling the latest `main` first when you're on `main`.
- **`/add-mcp-integration`**: Add a vendor's remote MCP server to the bundled integrations catalog, from checking its OAuth support to opening the PR.
- **`/cli-testing`**: Test a running assistant end to end from the terminal.

## Remote runtime tunnel

`scripts/vellum-runtime-tunnel.sh` forwards a local TCP port to a remote Vellum runtime HTTP server via SSH. Use this when running the web app in local mode against a remote assistant.

```bash
# Start a tunnel to a remote host
scripts/vellum-runtime-tunnel.sh start user@remote-host

# Check tunnel status
scripts/vellum-runtime-tunnel.sh status

# Print env vars for web local mode
scripts/vellum-runtime-tunnel.sh print-env

# Stop the tunnel
scripts/vellum-runtime-tunnel.sh stop
```

Options: `--local-port PORT` and `--remote-port PORT` (both default to 7821).
