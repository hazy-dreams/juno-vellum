#!/usr/bin/env bun
/**
 * Picks the gateway test files that changes since a commit can affect.
 *
 * Reads test files from stdin, one per line, and prints the affected ones to
 * stdout. The reasons go to stderr. Exits non-zero when it can't tell, and
 * test.sh then runs everything.
 *
 * `bun test --changed` doesn't fit: it follows neither workspace package
 * imports nor test preloads, and ignores deleted files, so it skips tests that
 * those can break.
 */

import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

import bunfig from "../bunfig.toml";

const GATEWAY = resolve(import.meta.dirname, "..");
const REPO = resolve(GATEWAY, "..");

/** Imports can't show what these tests depend on, so they always run. */
const READS_FILES_OR_RUNS_COMMANDS =
  /(?<!\.)\bexec\(|\b(readFile|readFileSync|readdir|readdirSync|Glob|execSync|execFile|execFileSync|spawn|spawnSync)\(|Bun\.(file|spawn|spawnSync|\$)/;

/** Changes here reach a gateway test only through an import. */
const ONLY_THROUGH_IMPORTS = [
  /\.md$/,
  /^(gateway|packages\/[^/]+)\/src\/.*\.tsx?$/,
  /^(\.claude|\.cursor|\.githooks|\.vscode|assets|assistant|benchmarking|cli|clients|credential-executor|docs|plugins|scripts|skills)\//,
  /^\.github\/(?!workflows\/pr-gateway\.yaml$)/,
];

function git(...args: string[]): string[] {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["git", ...args], {
    cwd: REPO,
    windowsHide: true,
  });
  if (exitCode !== 0) {
    throw new Error(`git ${args[0]} failed: ${stderr.toString().trim()}`);
  }
  return stdout.toString().split("\0").filter(Boolean);
}

const transpiler = new Bun.Transpiler({ loader: "tsx" });
const importsByFile = new Map<string, string[]>();

/** The repo files a file imports. npm packages are covered by bun.lock. */
function importsOf(file: string): string[] {
  const known = importsByFile.get(file);
  if (known) {
    return known;
  }
  const found = /\.[cm]?[jt]sx?$/.test(file)
    ? transpiler
        .scanImports(readFileSync(join(REPO, file), "utf8"))
        .map(({ path }) => Bun.resolveSync(path, dirname(join(REPO, file))))
        .filter(
          (path) =>
            path.startsWith(REPO + sep) &&
            !path.includes(`${sep}node_modules${sep}`),
        )
        .map(toRepoPath)
    : [];
  importsByFile.set(file, found);
  return found;
}

function toRepoPath(path: string): string {
  return relative(REPO, path).replaceAll(sep, "/");
}

function reachableFrom(files: string[]): Set<string> {
  const reached = new Set(files);
  for (const file of reached) {
    for (const imported of importsOf(file)) {
      reached.add(imported);
    }
  }
  return reached;
}

function pickTests(tests: string[], base: string): Map<string, string> {
  const changed = new Set([
    ...git("diff", "--name-only", "--no-renames", "-z", base, "--"),
    ...git("ls-files", "--others", "--exclude-standard", "--full-name", "-z"),
  ]);
  const preloads = bunfig.test.preload.map((path: string) =>
    toRepoPath(join(GATEWAY, path)),
  );
  const reached = new Map(
    tests.map((path) => [
      path,
      reachableFrom([`gateway/${path}`, ...preloads]),
    ]),
  );
  const reachedByAny = new Set([...reached.values()].flatMap((r) => [...r]));

  const inUnusedPackage = (file: string) => {
    const folder = file.match(/^packages\/[^/]+\//)?.[0];
    return folder && ![...reachedByAny].some((path) => path.startsWith(folder));
  };

  const runEverything = [...changed].find(
    (file) =>
      !reachedByAny.has(file) &&
      !inUnusedPackage(file) &&
      !ONLY_THROUGH_IMPORTS.some((pattern) => pattern.test(file)),
  );
  const picked = new Map<string, string>();
  for (const [path, files] of reached) {
    const hits = [...changed].filter((file) => files.has(file));
    if (runEverything) {
      picked.set(path, `imports can't show what ${runEverything} affects`);
    } else if (hits.length > 0) {
      const more = hits.length > 1 ? ` and ${hits.length - 1} more` : "";
      picked.set(path, `reaches ${hits[0]}${more}`);
    } else if (
      READS_FILES_OR_RUNS_COMMANDS.test(
        readFileSync(join(GATEWAY, path), "utf8"),
      )
    ) {
      picked.set(path, "always runs: reads files or runs commands");
    }
  }
  return picked;
}

const tests = (await Bun.stdin.text()).split("\n").filter(Boolean);
const picked = pickTests(tests, process.argv[2]);
for (const [path, reason] of picked) {
  console.error(`  run   ${path} (${reason})`);
}
for (const path of tests) {
  if (!picked.has(path)) {
    console.error(`  skip  ${path}`);
  }
}
console.log([...picked.keys()].join("\n"));
