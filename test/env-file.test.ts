import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { ROOT } from "../src/app.ts";
import { connect, disconnect } from "../src/connect.ts";
import type { ConnectDeps } from "../src/connect.ts";
import { restoreFirstVariable, updateEnvFile } from "../src/env-file.ts";

const BOM = "\uFEFF";
const folder = mkdtempSync(path.join(os.tmpdir(), "agent-app-env-"));
after(() => rmSync(folder, { recursive: true, force: true }));

function envFile(name: string, text: string): string {
  const file = path.join(folder, name);
  writeFileSync(file, text);
  return file;
}

/** What a script prints as JSON when Node loads an env file for it, with nothing else set. */
function loadedBy(file: string, script: string): unknown {
  const { stdout, stderr } = spawnSync(process.execPath, [`--env-file=${file}`, "-e", script], {
    encoding: "utf8",
    env: {},
    windowsHide: true,
  });
  assert.ok(stdout, stderr);
  return JSON.parse(stdout);
}

test("Node's --env-file hides the variable after a byte-order mark, and it is restored", () => {
  for (const [line, name] of [
    ["FIRST=1", "FIRST"],
    ["export FIRST=1", "FIRST"],
    ["# FIRST=1", null],
    ["# My settings", null],
  ] as const) {
    const file = envFile("load.env", `${BOM}${line}\nSECOND=2\n`);
    const env = loadedBy(file, "console.log(JSON.stringify(process.env))") as Record<
      string,
      string
    >;
    assert.equal(env.FIRST, undefined, line);
    assert.equal(env.SECOND, "2");
    assert.equal(restoreFirstVariable(env), name, line);
    assert.equal(env.FIRST, name ? "1" : undefined);
    assert.ok(!Object.keys(env).some((key) => key.startsWith(BOM)), "no marked name is left");
  }
});

test("restoring the first variable never replaces one already set", () => {
  const env = { [`${BOM}A`]: "file", A: "shell", B: "2" };
  assert.equal(restoreFirstVariable(env), null);
  assert.deepEqual(env, { A: "shell", B: "2" });
  assert.equal(restoreFirstVariable(env), null);
});

test("updating .env drops a byte-order mark and keeps the first line", () => {
  const file = envFile("update.env", `${BOM}A=1\nB=2\n`);
  updateEnvFile(file, { C: "3" });
  assert.equal(readFileSync(file, "utf8"), "A=1\nB=2\nC=3\n");
  writeFileSync(file, `${BOM}A=1\nB=2\n`);
  updateEnvFile(file, { A: "new" });
  assert.equal(readFileSync(file, "utf8"), "A=new\nB=2\n");
});

test("connect and disconnect update a variable after a byte-order mark", async () => {
  const key = `sk-proj-${"a".repeat(40)}`;
  const file = envFile("connect.env", `${BOM}OPENAI_API_KEY=old\nOTHER=1\n`);
  const printed: string[] = [];
  const deps: ConnectDeps = {
    env: { OPENAI_API_KEY: "old", OTHER: "1" },
    envFile: file,
    print: (line) => printed.push(line),
    readSecret: async () => key,
    fetch: (async () => new Response("{}")) as typeof fetch,
  };
  await connect("openai", deps);
  assert.equal(readFileSync(file, "utf8"), `OPENAI_API_KEY=${key}\nOTHER=1\n`);

  writeFileSync(file, `${BOM}OPENAI_API_KEY=${key}\nOTHER=1\n`);
  await disconnect("openai", deps);
  assert.equal(readFileSync(file, "utf8"), "OTHER=1\n");
  assert.equal(deps.env.OPENAI_API_KEY, undefined);
  assert.match(printed.join("\n"), /removed OPENAI_API_KEY/);
  assert.doesNotMatch(printed.join("\n"), /also set outside/);
});

test("the app uses the variable after a byte-order mark, and warns about it", () => {
  const config = path.join(folder, "connections.yaml");
  // JSON is YAML too, so a Windows path needs no quoting of its own.
  const backend = { id: "b", account: "a", adapter: "openai", model: "m", apiKeyEnv: "FAKE_KEY" };
  writeFileSync(
    config,
    JSON.stringify({
      accounts: { a: { label: "Fake", kind: "api" } },
      backends: [{ ...backend, baseUrl: "http://127.0.0.1:9" }],
    }),
  );
  const status = (text: string) =>
    spawnSync(
      process.execPath,
      [`--env-file=${envFile("app.env", text)}`, path.join(ROOT, "src", "main.ts"), "status"],
      {
        cwd: folder,
        // Only these: the environment running the tests may hold real keys.
        env: { APP_CONFIG: config, APP_DATA_DIR: path.join(folder, "data") },
        encoding: "utf8",
        windowsHide: true,
      },
    );
  const marked = status(`${BOM}FAKE_KEY=made-up-value\n`);
  assert.match(marked.stdout, /Fake \[api\]: linked/);
  assert.match(marked.stderr, /byte-order mark.* FAKE_KEY,/);
  assert.ok(!marked.stderr.includes("made-up-value"), "the value is never printed");
  const plain = status("FAKE_KEY=made-up-value\n");
  assert.match(plain.stdout, /Fake \[api\]: linked/);
  assert.doesNotMatch(plain.stderr, /byte-order mark/);
});
