import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A NAME= line, optionally after `export `, as Node's --env-file reads them. */
const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

/** The byte-order mark some Windows editors start a file with. */
const BOM = "\uFEFF";
/** The name Node's --env-file gives the variable after a byte-order mark. */
const MARKED = new RegExp(`^${BOM}\\s*(?:export\\s+)?([A-Za-z_][A-Za-z0-9_]*)$`);

/** An env file's text without a byte-order mark, or "" when there is no file. */
function readText(file: string): string {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  return text.startsWith(BOM) ? text.slice(BOM.length) : text;
}

/** The variables an env file sets, its first one included when a byte-order mark precedes it. */
export function readEnvFile(file: string): Record<string, string | undefined> {
  return parseEnv(readText(file));
}

/**
 * Node's --env-file keeps a byte-order mark as part of the first variable's name, so nothing finds
 * it. This gives that variable its own name back, unless something else already sets it, and
 * returns the name, or null when none was lost. The marked name always goes: withoutSecrets doesn't
 * know some of them, such as a marked COPILOT_GITHUB_TOKEN, and would pass them to a CLI.
 */
export function restoreFirstVariable(env: Record<string, string | undefined>): string | null {
  let restored: string | null = null;
  for (const marked of Object.keys(env).filter((name) => name.startsWith(BOM))) {
    const name = MARKED.exec(marked)?.[1];
    const value = env[marked];
    delete env[marked];
    if (name === undefined || env[name] !== undefined) continue;
    env[name] = value;
    restored = name;
  }
  return restored;
}

/**
 * A value as Node's --env-file reads it back. Single quotes keep backslashes as they are (a
 * Windows path's \n stays two characters), so they are used whenever quoting is needed.
 */
function quote(value: string): string {
  if (/[\r\n]/.test(value)) throw new Error("A value in .env can't span lines");
  if (/^[\w@%+=:,./\\-]*$/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  if (!/["\\]/.test(value)) return `"${value}"`;
  throw new Error("That value has both quotes and backslashes, which .env can't hold");
}

/**
 * Sets variables in an env file, keeping every other line and comment as it is: a set name is
 * replaced where it already is (and any repeat of it dropped), a new one appended, and a null
 * removes it. A byte-order mark is dropped, since it hides the first variable. The file is readable
 * only by you, since it holds keys.
 */
export function updateEnvFile(file: string, values: Record<string, string | null>): void {
  for (const name of Object.keys(values)) {
    if (!NAME.test(name)) throw new Error(`${name} isn't a variable name`);
  }
  const text = readText(file);
  const lines = text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
  const done = new Set<string>();
  const kept: string[] = [];
  for (const line of lines) {
    const name = LINE.exec(line)?.[1];
    if (name === undefined || !(name in values)) {
      kept.push(line);
      continue;
    }
    const value = values[name];
    if (done.has(name) || value === null || value === undefined) continue;
    kept.push(`${name}=${quote(value)}`);
    done.add(name);
  }
  for (const [name, value] of Object.entries(values)) {
    if (!done.has(name) && value !== null) kept.push(`${name}=${quote(value)}`);
  }
  writeFileSync(file, `${kept.join("\n")}\n`, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(file, 0o600);
}
