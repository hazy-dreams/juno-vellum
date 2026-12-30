# Contributing

Juno's Vellum is a personal fork, and contributions are welcome: bug fixes, new features, documentation improvements and more. To run your own copy first, see [FORKING.md](FORKING.md).

## Before You Start

- **Bug reports, feature requests and questions**: [Open an issue](https://github.com/hazy-dreams/juno-vellum/issues). There are templates for bugs and features. Issues are public, so leave out anything private.
- **Security vulnerabilities**: Report these privately. See [SECURITY.md](SECURITY.md).

## Development Setup

### Getting Started

```bash
git clone https://github.com/<your-username>/juno-vellum.git
cd juno-vellum
./setup.sh    # installs Bun (if needed), installs deps, links packages, registers the global vellum CLI
```

**Required for running tests on a Mac that also runs an assistant:** the [test box](scripts/testbox/README.md), a sealed Linux VM. This installs it, including the pinned version of [Lima](https://lima-vm.io) it runs on:

```bash
scripts/testbox/testbox setup
```

Verify your setup:

```bash
vellum --version
```

### Running the Assistant Locally

**CLI only:**

```bash
vellum hatch   # first-time setup (only needed once)
vellum wake    # start an existing assistant
vellum client  # interact with your assistant through the terminal
vellum sleep   # stop but do not remove an existing assistant
```

### Running Tests

GitHub runs all the tests for the parts a PR touches, except in the gateway, where it runs only the ones the PR can affect. While you work, run only the tests for what you changed.

Tests refuse to run on a machine where an assistant lives, because a bad one could delete its files or stop it. Run them in the test box:

```bash
scripts/testbox/testbox test assistant src/path/to/file.test.ts
```

On a machine with no assistant, run them directly:

```bash
# Assistant
cd assistant && bun run test

# CLI
cd cli && bun run test

# Credential Executor
cd credential-executor && bun run test

# Gateway
cd gateway && bun run test
```

### Linting and Type Checking

```bash
# From any package directory (assistant/, cli/, gateway/)
bun run lint
bun run typecheck
```

### Using AI Coding Assistants

If you use Claude Code, see [.claude/README.md](.claude/README.md) for this repo's slash commands.

## Project Structure

| Directory | What it is |
|---|---|
| `assistant/` | Core assistant runtime — memory, tools, skills, scheduling, integrations |
| `gateway/` | Public ingress — webhooks, API routes, OAuth callbacks |
| `cli/` | The `vellum` CLI |
| `clients/` | End-user app surfaces (web, iOS, macOS/Electron) and the public docs site (`clients/docs/`) |
| `credential-executor/` | Isolated credential execution service |
| `packages/` | Shared internal packages |
| `skills/` | Skill definitions |

For deeper architectural context, see [ARCHITECTURE.md](ARCHITECTURE.md) and the domain-specific docs linked from it.

## Personalizing Your Assistant vs. Changing the Core

Before opening a PR, ask: **does this belong in everyone's assistant, or just mine?**

A lot of "new feature" ideas are really *personal customization*: for example, a morning briefing, a recurring cleanup, a custom routine, or stitching existing capabilities together. These belong in **your assistant's own workspace**, not in the shared runtime. You don't need to fork the repo or wait for a review to get them, just ask your assistant to build it for you!

### When a Core Change Is the Right Call

Adding or changing a **core tool** (anything under `assistant/src/tools/` registered in the tool manifest) ships to **every** user and is loaded into the agent's context on every turn — always-loaded tools share a tight budget, so each one has to earn its place. Open a PR for core changes only when the change is:

- a **new primitive** that can't be expressed as a skill composed from existing tools, or
- a bug fix, performance, security, or developer-experience improvement to existing behavior, or
- a change already discussed in an issue, where we agreed it would be useful to most users.

If you can build it as a skill in your own workspace, do that first. If you think a personal skill would genuinely benefit others, contribute it to [`skills/`](skills/) (see [`skills/AGENTS.md`](skills/AGENTS.md)) rather than adding a core tool. When in doubt, [open an issue](https://github.com/hazy-dreams/juno-vellum/issues) before writing new core capabilities.

## Submitting a Pull Request

1. Fork the repo and create a branch from `main`.
2. Make your changes. Write tests where applicable.
3. In each package you changed, run `bun run lint && bun run typecheck`, plus the tests for what you changed (see [Running Tests](#running-tests)).
4. Open a PR against `main`. Fill out the PR template.
5. A maintainer will review your PR. This is a personal project, so replies can take a while.

### PR guidelines

- **Keep PRs focused.** One logical change per PR. Smaller PRs get reviewed faster.
- **PR titles** follow conventional commits format: `type(scope): description` (e.g., `feat(slack): add user token support`, `fix(cli): handle missing config`).
- **We assume AI was used.** That's fine — just include the prompt or plan you used in the PR description.

### What makes a good contribution

- Fixes a bug you encountered while using the assistant
- Improves documentation or developer experience
- Adds test coverage for untested paths
- Implements a feature you've discussed in an issue
- Adds a broadly useful primitive or a reusable skill to [`skills/`](skills/)

### When to seek feedback

**Small changes (single PR, ~300 source lines or fewer):** go straight to a PR. The PR itself is the place to discuss it. No need to coordinate ahead of time.

**Large changes (multiple PRs, ~1,000+ source lines):** [open an issue](https://github.com/hazy-dreams/juno-vellum/issues) before you start, so we can check that nobody is already working on the same area and that your approach fits what's planned.

## Code of Conduct

All participants are expected to follow our [Code of Conduct](CODE_OF_CONDUCT.md).

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
