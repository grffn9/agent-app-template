import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { ESLint } from "eslint";
import { getFileInfo } from "prettier";
import { ROOT } from "../src/app.ts";

const folder = mkdtempSync(path.join(os.tmpdir(), "agent-app-worktrees-"));
after(() => rmSync(folder, { recursive: true, force: true }));

const IN_WORKTREE = path.join(".claude", "worktrees", "example-for-test", "src", "app.ts");
// Shared Claude Code files, such as hooks, stay tracked and linted.
const SHARED = path.join(".claude", "hooks", "example-for-test.ts");

/** Runs git in the temp folder, untouched by the caller's repo or their own ignore file. */
function git(...args: string[]): string {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")),
  );
  const { status, stdout, stderr } = spawnSync("git", ["-c", "core.excludesFile=", ...args], {
    cwd: folder,
    encoding: "utf8",
    env,
    windowsHide: true,
  });
  assert.equal(status, 0, stderr);
  return stdout;
}

test("git status leaves out .claude/worktrees/ but shows other .claude/ files", () => {
  git("init", "--quiet");
  copyFileSync(path.join(ROOT, ".gitignore"), path.join(folder, ".gitignore"));
  for (const file of [IN_WORKTREE, SHARED]) {
    mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    writeFileSync(path.join(folder, file), "");
  }
  const status = git("status", "--porcelain", "--untracked-files=all");
  assert.deepEqual(status.trimEnd().split("\n"), [
    "?? .claude/hooks/example-for-test.ts",
    "?? .gitignore",
  ]);
});

test("ESLint skips .claude/worktrees/ but not other .claude/ files", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  assert.equal(await eslint.isPathIgnored(path.join(ROOT, IN_WORKTREE)), true);
  assert.equal(await eslint.isPathIgnored(path.join(ROOT, SHARED)), false);
});

test("Prettier skips .claude/worktrees/ but not other .claude/ files", async () => {
  const ignorePath = path.join(ROOT, ".prettierignore");
  const ignored = async (file: string) =>
    (await getFileInfo(path.join(ROOT, file), { ignorePath })).ignored;
  assert.equal(await ignored(IN_WORKTREE), true);
  assert.equal(await ignored(SHARED), false);
});
