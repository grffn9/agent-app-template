import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A NAME= line, optionally after `export `, as Node's --env-file reads them. */
const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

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
 * removes it. The file is readable only by you, since it holds keys.
 */
export function updateEnvFile(file: string, values: Record<string, string | null>): void {
  for (const name of Object.keys(values)) {
    if (!NAME.test(name)) throw new Error(`${name} isn't a variable name`);
  }
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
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
