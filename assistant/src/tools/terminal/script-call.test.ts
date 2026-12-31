import { describe, expect, test } from "bun:test";

import { isAllowedScriptCall, SCRIPT_PATH_PATTERN } from "./script-call.js";

const SCRIPT = "scripts/read-mail";
const allows = (command: unknown, extra: Record<string, unknown> = {}) =>
  isAllowedScriptCall({ command, ...extra }, [SCRIPT]);

describe("isAllowedScriptCall", () => {
  test.each([
    SCRIPT,
    `  ${SCRIPT}  `,
    `${SCRIPT} --max=20 list`,
    `${SCRIPT} search 'is:unread -category:promotions $5 off; (a | b)'`,
    `${SCRIPT} search "from:bank & subject:'statement'" --max 5`,
    `${SCRIPT} --query="newer than 1 day"`,
  ])("runs %p", (command) => {
    expect(allows(command)).toBe(true);
  });

  test.each([
    // Another program
    "cat secrets.txt",
    "read-mail",
    `./${SCRIPT}`,
    `${SCRIPT}.bak`,
    `python3 ${SCRIPT}`,
    `PATH=/tmp ${SCRIPT}`,
    // A second command
    `${SCRIPT}; id`,
    `${SCRIPT} && id`,
    `${SCRIPT} || id`,
    `${SCRIPT} | tee copy`,
    `${SCRIPT} & id`,
    `${SCRIPT}\nid`,
    `${SCRIPT} a\r\nid`,
    `${SCRIPT} \r`,
    `${SCRIPT} 'a\nb'`,
    // Something the shell would fill in
    `${SCRIPT} $HOME`,
    `${SCRIPT} "$HOME"`,
    `${SCRIPT} $(id)`,
    `${SCRIPT} "$(id)"`,
    `${SCRIPT} \`id\``,
    `${SCRIPT} "\`id\`"`,
    `${SCRIPT} <(id)`,
    `${SCRIPT} ~/x`,
    `${SCRIPT} *`,
    `${SCRIPT} {a,b}`,
    // Files
    `${SCRIPT} > out`,
    `${SCRIPT} < in`,
    // Broken or escaped quoting
    `${SCRIPT} 'open`,
    `${SCRIPT} "a\\" ; id "`,
    `${SCRIPT} \\; id`,
    `${SCRIPT} # note`,
    "",
    undefined,
  ])("refuses %p", (command) => {
    expect(allows(command)).toBe(false);
  });

  test("refuses the shell's other options, but not their defaults", () => {
    expect(allows(SCRIPT, { background: true })).toBe(false);
    expect(allows(SCRIPT, { network_mode: "proxied" })).toBe(false);
    expect(allows(SCRIPT, { credential_ids: ["mail"] })).toBe(false);
    expect(allows(SCRIPT, { credential_ids: '["mail"]' })).toBe(false);
    expect(
      allows(SCRIPT, {
        activity: "Reading mail",
        background: false,
        network_mode: "off",
        credential_ids: [],
        timeout_seconds: 30,
      }),
    ).toBe(true);
  });

  test("a script has to be named by one plain path", () => {
    expect("/opt/tools/read-mail").toMatch(SCRIPT_PATH_PATTERN);
    for (const path of ["python3", "scripts/a b", "scripts/a;id", "~/a", ""]) {
      expect(path).not.toMatch(SCRIPT_PATH_PATTERN);
    }
  });
});
