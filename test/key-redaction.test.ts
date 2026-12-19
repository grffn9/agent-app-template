import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { ROOT } from "../src/app.ts";
import { connect } from "../src/connect.ts";
import type { ConnectDeps } from "../src/connect.ts";

/** Made up, and nothing like a real key in any part a test looks for. */
const KEY = "made-up-Key_0123456789abcdefghijklmnopqrstuv";
const TOKEN = "github_pat_madeup9876543210ZYXWVUTSRQPONMLKJIHG";
/** Enough of a key to be worth hiding: nothing may hold any run of it this long. */
const FRAGMENT = 8;

const folder = mkdtempSync(path.join(os.tmpdir(), "agent-app-keys-"));
after(() => rmSync(folder, { recursive: true, force: true }));

function assertNoKey(text: string, where: string, key = KEY): void {
  for (let at = 0; at + FRAGMENT <= key.length; at += 1) {
    const piece = key.slice(at, at + FRAGMENT);
    assert.ok(!text.includes(piece), `${where} holds part of the key (${piece}): ${text}`);
  }
}

/** A command that prints its own GitHub token to stderr and fails, as a script for this system. */
function fakeCopilot(): string {
  const script = path.join(folder, "copilot.mjs");
  writeFileSync(
    script,
    `console.error("Error: bad credentials " + process.env.COPILOT_GITHUB_TOKEN);
process.exit(1);
`,
  );
  const windows = process.platform === "win32";
  const command = path.join(folder, windows ? "copilot.cmd" : "copilot");
  writeFileSync(
    command,
    windows
      ? `@"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
  );
  chmodSync(command, 0o755);
  return command;
}

/** Runs the app's own command line, as `npm start -- ...` does but without your .env. */
function runApp(args: string[], env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, "src", "main.ts"), ...args], {
      cwd: folder,
      // Only these: the environment running the tests may hold real keys.
      env,
      windowsHide: true,
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", reject);
    child.on("close", () => resolve(output));
  });
}

test("a key a provider or CLI repeats reaches neither the output nor the usage database", async () => {
  const limit = JSON.stringify({ error: { message: `Key ${KEY} is over its limit` } });
  const replies: Record<string, (response: http.ServerResponse) => void> = {
    // Google's words for a suspended key, which quote the key.
    "/suspended/chat/completions": (response) =>
      response.writeHead(403).end(`Consumer 'api_key:${KEY}' has been suspended.`),
    "/limited/chat/completions": (response) => response.writeHead(429).end(limit),
    // Long enough that the 300 characters an error keeps end inside the key.
    "/long/chat/completions": (response) =>
      response.writeHead(500).end(`${"x".repeat(280)} ${KEY} failed`),
    "/stream/chat/completions": (response) =>
      response.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${limit}\n\n`),
  };
  const server = http.createServer((request, response) => {
    request.resume();
    const reply = replies[request.url ?? ""];
    if (reply) reply(response);
    else response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const names = ["suspended", "limited", "long", "stream"];
  const config = path.join(folder, "connections.yaml");
  // JSON is YAML too, so a Windows path needs no quoting of its own.
  const backends = [
    ...names.map((name) => ({
      id: name,
      account: name,
      adapter: "openai",
      model: "m",
      baseUrl: `${base}/${name}`,
      apiKeyEnv: "FAKE_KEY",
    })),
    { id: "cli", account: "cli", adapter: "copilot", model: "m", command: fakeCopilot() },
  ];
  const accounts = Object.fromEntries(
    backends.map(({ account }) => [account, { label: account, kind: "api" }]),
  );
  writeFileSync(config, JSON.stringify({ accounts, backends }));
  const data = path.join(folder, "data");
  const env = {
    APP_CONFIG: config,
    APP_DATA_DIR: data,
    FAKE_KEY: KEY,
    COPILOT_GITHUB_TOKEN: TOKEN,
  };

  let first: string;
  let second: string;
  try {
    first = await runApp(["ask", "hello"], env);
    // The limit paused its account, so this run shows the reason the usage database kept.
    second = await runApp(["ask", "hello"], env);
  } finally {
    server.close();
  }
  assert.match(first, /suspended failed \(auth\): HTTP 403: Consumer 'api_key:\[key\]' has been/);
  assert.match(first, /limited failed \(rate_limit\): HTTP 429: .*Key \[key\] is over its limit/);
  assert.match(first, /long failed \(unavailable\): HTTP 500: x+ \[key\] failed/);
  assert.match(first, /stream failed \(unavailable\): Key \[key\] is over its limit/);
  assert.match(first, /cli failed \(\w+\): .*bad credentials \[key\]/);
  assert.match(second, /skipped limited: Limit reached: HTTP 429: .*Key \[key\] is over/);
  const stored = readdirSync(data).map((name) => ({
    name,
    text: readFileSync(path.join(data, name), "latin1"),
  }));
  assert.ok(stored.some(({ text }) => text.includes("Key [key] is over its limit")));
  for (const key of [KEY, TOKEN]) {
    assertNoKey(first, "the output", key);
    assertNoKey(second, "the next run's output", key);
    for (const { name, text } of stored) assertNoKey(text, name, key);
  }
});

test("connect never repeats a key the provider quotes back", async () => {
  const key = `sk-proj-madeup${"0123456789abcdefghijklmnop"}`;
  for (const status of [400, 401, 403, 429, 500, "unreachable"] as const) {
    const said: string[] = [];
    const deps: ConnectDeps = {
      env: {},
      envFile: path.join(folder, `connect-${status}.env`),
      print: (line) => said.push(line),
      readSecret: async () => key,
      fetch: (async () => {
        if (status === "unreachable") throw new TypeError(`Can't send ${key}`);
        return new Response(`Incorrect API key provided: ${key}`, { status });
      }) as typeof fetch,
    };
    await connect("openai", deps).catch((error: Error) => said.push(error.message));
    assert.ok(said.length > 1, `${status} says how it went`);
    assertNoKey(said.join("\n"), `connect after ${status}`, key);
  }
});
