import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { parseEnv } from "node:util";
import { catalogProvider } from "model-backends";
import type { RunCommand } from "model-backends";
import {
  COPILOT_VARS,
  connect,
  connectCommand,
  describeMethods,
  disconnect,
  refreshCopilot,
} from "../src/connect.ts";
import { App } from "../src/app.ts";
import { CLAUDE_FOLDER_MARKER } from "../src/claude-folder.ts";
import type { ConnectDeps } from "../src/connect.ts";
import { updateEnvFile } from "../src/env-file.ts";

const folder = mkdtempSync(path.join(os.tmpdir(), "agent-app-connect-"));
after(() => rmSync(folder, { recursive: true, force: true }));

const OPENAI_KEY = `sk-proj-${"a".repeat(40)}`;
const OPENROUTER_KEY = `sk-or-v1-${"b".repeat(40)}`;

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

/** Answers every provider call from a script, so no test reaches a real provider. */
function provider(reply: (request: Seen) => { status?: number; json?: unknown }) {
  const seen: Seen[] = [];
  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const request = {
      url: String(input),
      method: init.method ?? "GET",
      headers,
      body: typeof init.body === "string" ? init.body : "",
    };
    seen.push(request);
    const { status = 200, json = {} } = reply(request);
    return new Response(JSON.stringify(json), { status });
  }) as typeof fetch;
  return { fetch: fetchFn, seen };
}

function setup(overrides: Partial<ConnectDeps> = {}) {
  const envFile = path.join(folder, `env-${Math.random().toString(36).slice(2)}`);
  writeFileSync(envFile, "# My settings\nAPP_CONFIG=\nOPENAI_API_KEY=old\n");
  const printed: string[] = [];
  const deps: ConnectDeps = {
    env: {},
    envFile,
    print: (line) => printed.push(line),
    readSecret: async () => OPENAI_KEY,
    ...overrides,
  };
  return { deps, envFile, printed, read: () => readFileSync(envFile, "utf8") };
}

test("updating .env keeps other lines, replaces in place and removes with null", () => {
  const file = path.join(folder, "update.env");
  writeFileSync(file, "# keys\nexport A=1\nB=2\nA=3\n\nC='x y'\n");
  updateEnvFile(file, { A: "new", B: null, D: "C:\\new\\folder", E: "has space" });
  assert.equal(
    readFileSync(file, "utf8"),
    "# keys\nA=new\n\nC='x y'\nD=C:\\new\\folder\nE='has space'\n",
  );
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.throws(() => updateEnvFile(file, { "BAD NAME": "x" }), /isn't a variable name/);
  assert.throws(() => updateEnvFile(file, { A: "two\nlines" }), /can't span lines/);
});

test("a pasted key is checked with its provider, then saved to .env", async () => {
  const fake = provider(() => ({ json: { data: [] } }));
  const { deps, read, printed } = setup({ fetch: fake.fetch });
  await connect("openai", deps);
  assert.equal(fake.seen[0]?.url, "https://api.openai.com/v1/models");
  assert.equal(fake.seen[0]?.headers.authorization, `Bearer ${OPENAI_KEY}`);
  assert.equal(read(), `# My settings\nAPP_CONFIG=\nOPENAI_API_KEY=${OPENAI_KEY}\n`);
  assert.equal(deps.env.OPENAI_API_KEY, OPENAI_KEY);
  assert.match(printed.at(-1) ?? "", /Connected OpenAI/);
  assert.ok(!printed.join("\n").includes(OPENAI_KEY), "the key is never printed");
});

test("a refused or wrong-provider key isn't saved", async () => {
  const refused = provider(() => ({ status: 401 }));
  const first = setup({ fetch: refused.fetch });
  await assert.rejects(connect("openai", first.deps), /refused that key/);
  assert.match(first.read(), /OPENAI_API_KEY=old/);

  const never = provider(() => ({}));
  const second = setup({ fetch: never.fetch, readSecret: async () => OPENROUTER_KEY });
  await assert.rejects(connect("openai", second.deps), /looks like an OpenRouter key/);
  assert.equal(never.seen.length, 0);
});

test("a key that can't be checked is saved, and says so", async () => {
  const busy = provider(() => ({ status: 503 }));
  const { deps, read, printed } = setup({ fetch: busy.fetch });
  await connect("openai", deps);
  assert.match(read(), new RegExp(`OPENAI_API_KEY=${OPENAI_KEY}`));
  assert.match(printed.at(-1) ?? "", /couldn't be reached to check it/);
});

test("connect openrouter signs in with PKCE through a localhost callback", async () => {
  const fake = provider((request) =>
    request.url.endsWith("/auth/keys") ? { json: { key: OPENROUTER_KEY } } : { json: {} },
  );
  let page = "";
  const { deps, read } = setup({
    fetch: fake.fetch,
    onSignInUrl: (url) => {
      const link = new URL(url);
      const callback = new URL(link.searchParams.get("callback_url") ?? "");
      assert.equal(callback.hostname, "localhost");
      assert.equal(link.searchParams.get("code_challenge_method"), "S256");
      callback.searchParams.set("code", "one-time-code");
      callback.searchParams.set("state", link.searchParams.get("state") ?? "");
      // The browser coming back from OpenRouter, through the loopback server.
      void fetch(callback.href.replace("localhost", "127.0.0.1")).then(async (response) => {
        page = await response.text();
      });
    },
  });
  await connect("openrouter", deps);
  const exchange = fake.seen.find((request) => request.url.endsWith("/api/v1/auth/keys"));
  assert.equal(JSON.parse(exchange?.body ?? "{}").code, "one-time-code");
  assert.ok(fake.seen.some((request) => request.url === "https://openrouter.ai/api/v1/key"));
  assert.match(read(), new RegExp(`OPENROUTER_API_KEY=${OPENROUTER_KEY}`));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(page, /OpenRouter is connected/);
});

/** Sends a request path exactly as written, which fetch would tidy up, and gives the status. */
function rawStatus(port: string, requestPath: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: requestPath, agent: false }, (response) => {
        response.resume();
        resolve(response.statusCode);
      })
      .on("error", reject);
  });
}

/** Runs the OpenRouter sign-in while `visit` plays the browser, given the server's port and state. */
async function signInWith(
  visit: (port: string, state: string) => Promise<void>,
  overrides: Partial<ConnectDeps> = {},
) {
  const fake = provider((request) =>
    request.url.endsWith("/auth/keys") ? { json: { key: OPENROUTER_KEY } } : { json: {} },
  );
  let visited: Promise<void> | undefined;
  const { deps, read } = setup({
    fetch: fake.fetch,
    callbackTimeoutMs: 5_000,
    onSignInUrl: (url) => {
      const link = new URL(url);
      const { port } = new URL(link.searchParams.get("callback_url") ?? "");
      visited = visit(port, link.searchParams.get("state") ?? "");
      visited.catch(() => {}); // Awaited below, once connect has settled.
    },
    ...overrides,
  });
  const error = await connect("openrouter", deps).then(
    () => undefined,
    (reason: Error) => reason,
  );
  await visited;
  return { error, read, seen: fake.seen };
}

test("an OpenRouter callback with the wrong state saves nothing", async () => {
  const { error, read, seen } = await signInWith(
    async (port) => {
      assert.equal(await rawStatus(port, "/callback?code=c&state=forged"), 400);
    },
    { callbackTimeoutMs: 300 },
  );
  assert.match(error?.message ?? "", /No sign-in came back/);
  assert.ok(!read().includes("OPENROUTER_API_KEY"));
  assert.equal(seen.length, 0);
});

test("bad requests get a 400 and the real OpenRouter callback still works", async () => {
  const statuses: Record<string, number | undefined> = {};
  const { error, read, seen } = await signInWith(async (port, state) => {
    for (const bad of [
      "//",
      "/callback",
      "/callback?code=c",
      "/callback?code=c&state=",
      "/callback?code=c&state=forged",
      `/callback?code=c&state=${state}x`,
      "/callback?error=access_denied",
    ]) {
      statuses[bad.replace(state, "STATE")] = await rawStatus(port, bad);
    }
    assert.equal(await rawStatus(port, "/favicon.ico"), 404);
    assert.equal(await rawStatus(port, `/callback?code=real-code&state=${state}`), 200);
  });
  assert.equal(error, undefined);
  assert.deepEqual(statuses, {
    "//": 400,
    "/callback": 400,
    "/callback?code=c": 400,
    "/callback?code=c&state=": 400,
    "/callback?code=c&state=forged": 400,
    "/callback?code=c&state=STATEx": 400,
    "/callback?error=access_denied": 400,
  });
  const exchanges = seen.filter((request) => request.url.endsWith("/auth/keys"));
  assert.deepEqual(
    exchanges.map((request) => JSON.parse(request.body).code),
    ["real-code"],
  );
  assert.match(read(), new RegExp(`OPENROUTER_API_KEY=${OPENROUTER_KEY}`));
});

test("the right OpenRouter callback is used only once", async () => {
  // The first callback's exchange is held open, so the second arrives while it is under way.
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let exchanges = 0;
  const fetchFn = (async (input: string | URL | Request) => {
    if (!String(input).endsWith("/auth/keys")) return Response.json({});
    exchanges += 1;
    started.resolve();
    await release.promise;
    return Response.json({ key: OPENROUTER_KEY });
  }) as typeof fetch;
  const { error } = await signInWith(
    async (port, state) => {
      const callback = `/callback?code=real-code&state=${state}`;
      const first = rawStatus(port, callback);
      await started.promise;
      const second = await rawStatus(port, callback);
      release.resolve();
      assert.equal(second, 404);
      assert.equal(await first, 200);
    },
    { fetch: fetchFn },
  );
  assert.equal(error, undefined);
  assert.equal(exchanges, 1);
});

test("an OpenRouter error with the right state ends the sign-in", async () => {
  const { error, read, seen } = await signInWith(async (port, state) => {
    assert.equal(await rawStatus(port, `/callback?error=access_denied&state=${state}`), 400);
  });
  assert.match(error?.message ?? "", /sent back no sign-in code/);
  assert.ok(!read().includes("OPENROUTER_API_KEY"));
  assert.equal(seen.length, 0);
});

test("connect copilot runs GitHub's device flow and saves the token and its refresh", async () => {
  let polls = 0;
  const fake = provider((request) => {
    if (request.url === "https://github.com/login/device/code") {
      return {
        json: {
          device_code: "dev",
          user_code: "WXYZ-1234",
          verification_uri: "https://github.com/login/device",
          interval: 5,
          expires_in: 900,
        },
      };
    }
    if (request.url === "https://github.com/login/oauth/access_token") {
      polls += 1;
      return polls === 1
        ? { json: { error: "authorization_pending" } }
        : {
            json: {
              access_token: `ghu_${"t".repeat(36)}`,
              refresh_token: "ghr_refresh",
              expires_in: 28800,
            },
          };
    }
    return { json: { login: "ann" } };
  });
  const { deps, read, printed } = setup({
    fetch: fake.fetch,
    env: { GITHUB_APP_CLIENT_ID: "Iv1.app" },
    wait: async () => {},
  });
  await connect("copilot", deps);
  assert.ok(printed.some((line) => line.includes("WXYZ-1234")));
  assert.equal(new URLSearchParams(fake.seen[0]?.body).get("client_id"), "Iv1.app");
  const saved = read();
  assert.match(saved, new RegExp(`COPILOT_GITHUB_TOKEN=ghu_t{36}`));
  assert.match(saved, /COPILOT_GITHUB_REFRESH_TOKEN=ghr_refresh/);
  assert.match(saved, /COPILOT_GITHUB_TOKEN_EXPIRES_AT=\d{4}-/);
  assert.ok(printed.some((line) => /GITHUB_APP_CLIENT_SECRET/.test(line)));
});

test("connect copilot without a GitHub App says how to set one up or paste a token", async () => {
  const { deps } = setup();
  await assert.rejects(connect("copilot", deps), /GITHUB_APP_CLIENT_ID.*connect copilot --key/s);
});

test("an expiring Copilot token is refreshed and saved", async () => {
  const fake = provider(() => ({
    json: { access_token: "ghu_fresh", refresh_token: "ghr_2", expires_in: 28800 },
  }));
  const { deps, read } = setup({ fetch: fake.fetch });
  deps.env = {
    GITHUB_APP_CLIENT_ID: "Iv1.app",
    GITHUB_APP_CLIENT_SECRET: "shh",
    [COPILOT_VARS.token]: "ghu_old",
    [COPILOT_VARS.refresh]: "ghr_1",
    [COPILOT_VARS.expiresAt]: new Date(Date.now() + 60_000).toISOString(),
  };
  await refreshCopilot(deps);
  assert.equal(new URLSearchParams(fake.seen[0]?.body).get("grant_type"), "refresh_token");
  assert.equal(deps.env[COPILOT_VARS.token], "ghu_fresh");
  assert.match(read(), /COPILOT_GITHUB_TOKEN=ghu_fresh/);
  assert.match(read(), /COPILOT_GITHUB_REFRESH_TOKEN=ghr_2/);

  const later = setup({ fetch: fake.fetch });
  later.deps.env = {
    ...deps.env,
    [COPILOT_VARS.expiresAt]: new Date(Date.now() + 3.6e6).toISOString(),
  };
  await refreshCopilot(later.deps);
  assert.equal(fake.seen.length, 1, "a token with time left isn't refreshed");
});

test("connect claude runs claude auth login in the app's folder, without your keys", async () => {
  const runs: { command: string; args: string[]; cwd: string; env: Record<string, string> }[] = [];
  const statusRuns: string[][] = [];
  const runCommand: RunCommand = async (_file, args) => {
    statusRuns.push(args);
    return { code: 0, stdout: JSON.stringify({ loggedIn: true }) };
  };
  const claudeDir = path.join(folder, "claude-config");
  const { deps, read } = setup({
    env: {
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "sk-ant-mine",
      CLAUDE_CODE_OAUTH_TOKEN: "token",
      CLAUDE_CONFIG_DIR_FOR_APP: claudeDir,
    },
    claudeCommand: "claude",
    runInteractive: async (command, args, options) => {
      runs.push({ command, args, ...options });
      return 0;
    },
    runCommand,
  });
  await connect("claude", deps);
  assert.deepEqual(runs[0]?.args, ["auth", "login", "--claudeai"]);
  assert.equal(runs[0]?.cwd, claudeDir);
  assert.equal(runs[0]?.env.CLAUDE_CONFIG_DIR, claudeDir);
  assert.equal(runs[0]?.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(runs[0]?.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.deepEqual(statusRuns[0], ["auth", "status", "--json"]);
  assert.match(
    read(),
    new RegExp(`CLAUDE_CONFIG_DIR_FOR_APP=${claudeDir.replace(/[\\]/g, "\\\\")}`),
  );
});

test("connect claude fails when Claude Code didn't sign in", async () => {
  const { deps, read } = setup({
    env: { CLAUDE_CONFIG_DIR_FOR_APP: path.join(folder, "claude-no") },
    claudeCommand: "claude",
    runInteractive: async () => 1,
    runCommand: async () => ({ code: 0, stdout: JSON.stringify({ loggedIn: false }) }),
  });
  await assert.rejects(connect("claude", deps), /didn't finish signing in/);
  assert.ok(!read().includes("CLAUDE_CONFIG_DIR_FOR_APP=/"));
  await assert.rejects(
    connect("claude", { ...deps }, { key: true }),
    /only through its own sign-in/,
  );
});

test("each provider says how it connects", () => {
  assert.equal(
    describeMethods(catalogProvider("openrouter")),
    "signing in to OpenRouter, or an API key",
  );
  assert.equal(
    connectCommand(catalogProvider("copilot")),
    "npm start -- connect copilot  (or --key to paste one)",
  );
  assert.equal(connectCommand(catalogProvider("gemini")), "npm start -- connect gemini");
  assert.equal(connectCommand(catalogProvider("claude")), "npm start -- connect claude");
});

/** The env a fresh start would load from an env file, over what the shell sets. */
function reload(file: string, shell: Record<string, string> = {}) {
  return { ...parseEnv(readFileSync(file, "utf8")), ...shell };
}

/** The shipped config's status for one account, with every CLI installed and no usage calls. */
async function statusOf(account: string, env: Record<string, string | undefined>) {
  const read: string[] = [];
  const reader = async ({ id }: { id: string }) => {
    read.push(id);
    return [];
  };
  const app = new App({
    // An empty profile folder: this machine's own "ant auth login" must not count.
    env: { ANTHROPIC_CONFIG_DIR: path.join(folder, "no-ant"), ...env, APP_CONFIG: "" },
    dataDir: ":memory:",
    readers: { copilot: reader, claude: reader, codex: reader },
    hasCommand: () => true,
  });
  try {
    const found = (await app.status()).find((status) => status.account === account);
    assert.ok(found);
    return { ...found, usageRead: read.includes(account) };
  } finally {
    app.close();
  }
}

const KEY_PROVIDERS = [
  ["openai", "OPENAI_API_KEY", "openai-api", /platform\.openai\.com\/api-keys/],
  ["gemini", "GEMINI_API_KEY", "gemini-api", /aistudio\.google\.com\/apikey/],
  ["anthropic", "ANTHROPIC_API_KEY", "claude-api", /console\.anthropic\.com\/settings\/keys/],
  ["openrouter", "OPENROUTER_API_KEY", "openrouter", /openrouter\.ai\/settings\/keys/],
] as const;

for (const [id, name, account, revoke] of KEY_PROVIDERS) {
  test(`disconnect ${id} removes its key, and status shows it isn't linked`, async () => {
    const { deps, envFile, printed, read } = setup();
    writeFileSync(envFile, `# My settings\nOTHER=1\n${name}=made-up-key\n`);
    deps.env = reload(envFile);
    assert.equal((await statusOf(account, deps.env)).linked, true);
    await disconnect(id, deps);
    assert.ok(!read().includes(name));
    assert.match(read(), /^# My settings\nOTHER=1\n/);
    assert.equal(deps.env[name], undefined);
    assert.equal((await statusOf(account, reload(envFile))).linked, false);
    assert.match(printed.join("\n"), revoke);
    assert.ok(!printed.join("\n").includes("made-up-key"), "the key is never printed");
  });
}

test("disconnect copilot removes the token and its refresh, and the CLI's sign-in stays unused", async () => {
  const { deps, envFile, read, printed } = setup();
  writeFileSync(
    envFile,
    "GITHUB_APP_CLIENT_ID=Iv1.app\nCOPILOT_GITHUB_TOKEN=ghu_x\n" +
      "COPILOT_GITHUB_REFRESH_TOKEN=ghr_x\nCOPILOT_GITHUB_TOKEN_EXPIRES_AT=2030-01-01T00:00:00Z\n",
  );
  deps.env = reload(envFile);
  await disconnect("copilot", deps);
  assert.equal(read(), "GITHUB_APP_CLIENT_ID=Iv1.app\nAPP_DISCONNECTED=copilot\n");
  assert.match(printed.join("\n"), /github\.com\/settings/);
  const status = await statusOf("copilot", reload(envFile));
  assert.equal(status.linked, false);
  assert.equal(status.disconnected, true);
  assert.equal(status.usageRead, false);
  assert.equal(status.usage.source, "none");
});

test("connecting again, or setting the key by hand, links a disconnected provider", async () => {
  const token = `github_pat_${"p".repeat(30)}`;
  const { deps, envFile, read } = setup({
    fetch: provider(() => ({})).fetch,
    readSecret: async () => token,
  });
  await disconnect("copilot", deps);
  await disconnect("anthropic", deps);
  assert.match(read(), /^APP_DISCONNECTED=copilot,anthropic$/m);
  const byHand = { ...reload(envFile), ANTHROPIC_API_KEY: "by-hand" };
  assert.equal((await statusOf("claude-api", byHand)).linked, true);
  await connect("copilot", deps, { key: true });
  assert.match(read(), /^APP_DISCONNECTED=anthropic$/m);
  assert.equal((await statusOf("copilot", reload(envFile))).linked, true);
});

/** Records `claude auth logout` instead of running it. */
function fakeLogout(code: number | null = 0) {
  const runs: { args: string[]; cwd: string; env: Record<string, string>; existed: boolean }[] = [];
  const runInteractive: ConnectDeps["runInteractive"] = async (_command, args, options) => {
    runs.push({ args, ...options, existed: existsSync(options.cwd) });
    return code;
  };
  return { runs, runInteractive };
}

/** An app in a folder of its own, so no test touches this checkout's data/claude. */
function claudeSetup(name: string, code: number | null = 0) {
  const root = path.join(folder, `${name}-app`);
  mkdirSync(root);
  const claudeDir = path.join(folder, name);
  const { runs, runInteractive } = fakeLogout(code);
  const made = setup({ claudeCommand: "claude", runInteractive, root });
  updateEnvFile(made.envFile, { CLAUDE_CONFIG_DIR_FOR_APP: claudeDir });
  made.deps.env = { ...reload(made.envFile), ANTHROPIC_API_KEY: "sk-ant-mine" };
  return { ...made, claudeDir, runs, root };
}

/** Runs connect claude with a sign-in that writes what Claude Code does, or fails. */
async function connectClaudeIn(deps: ConnectDeps, dir: string, loggedIn = true) {
  await connect("claude", {
    ...deps,
    runInteractive: async () => {
      mkdirSync(path.join(dir, "backups"), { recursive: true });
      writeFileSync(path.join(dir, "backups", ".claude.json.backup.1700000000000"), "{}");
      writeFileSync(path.join(dir, ".claude.json"), "{}");
      writeFileSync(path.join(dir, ".credentials.json"), "{}");
      return 0;
    },
    runCommand: async () => ({ code: 0, stdout: JSON.stringify({ loggedIn }) }),
  });
}

test("disconnect claude signs out in the app's folder, deletes it and unsets it", async () => {
  const { deps, envFile, read, claudeDir, runs } = claudeSetup("claude-out");
  await connectClaudeIn(deps, claudeDir);
  await disconnect("claude", deps);
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0]?.args, ["auth", "logout"]);
  assert.equal(runs[0]?.cwd, claudeDir);
  assert.equal(runs[0]?.existed, true, "signs out before deleting");
  assert.equal(runs[0]?.env.CLAUDE_CONFIG_DIR, claudeDir);
  assert.equal(runs[0]?.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(existsSync(claudeDir), false);
  assert.ok(!read().includes("CLAUDE_CONFIG_DIR_FOR_APP"));
  const status = await statusOf("claude", reload(envFile));
  assert.equal(status.linked, false);
  assert.equal(status.usageRead, false, "your own Claude Code sign-in isn't read either");
});

test("disconnect claude says so when Claude Code couldn't sign out", async () => {
  const { deps, claudeDir, printed } = claudeSetup("claude-fail", 1);
  await connectClaudeIn(deps, claudeDir);
  await disconnect("claude", deps);
  assert.equal(existsSync(claudeDir), false);
  assert.match(printed.join("\n"), /auth logout.*didn't finish/);
});

test("disconnect claude never signs out of or deletes a folder the app didn't make its own", async () => {
  const { deps, claudeDir, read, runs, printed } = claudeSetup("claude-mine");
  mkdirSync(claudeDir);
  writeFileSync(path.join(claudeDir, "settings.json"), "{}");
  // The person's own Claude Code folder, and then a folder that holds it.
  for (const own of [claudeDir, path.join(claudeDir, "nested")]) {
    mkdirSync(own, { recursive: true });
    deps.env.CLAUDE_CONFIG_DIR = own;
    deps.env.CLAUDE_CONFIG_DIR_FOR_APP = claudeDir;
    await disconnect("claude", deps);
    assert.equal(runs.length, 0);
    assert.equal(existsSync(path.join(claudeDir, "settings.json")), true);
    assert.match(printed.join("\n"), /left .*claude-mine.* as it is/);
  }
  assert.ok(!read().includes("CLAUDE_CONFIG_DIR_FOR_APP"));
});

/** Disconnects, and checks the folder was signed out of and nothing in it changed. */
async function assertKept(made: ReturnType<typeof claudeSetup>, dir = made.claudeDir) {
  const before = readdirSync(dir, { recursive: true }).sort();
  await disconnect("claude", made.deps);
  assert.equal(made.runs.length, 1);
  assert.deepEqual(made.runs[0]?.args, ["auth", "logout"]);
  assert.equal(made.runs[0]?.env.CLAUDE_CONFIG_DIR, dir);
  assert.equal(made.runs[0]?.env.ANTHROPIC_API_KEY, undefined);
  assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), before);
  assert.match(made.printed.join("\n"), /Kept .* and its files/);
  assert.doesNotMatch(made.printed.join("\n"), /Deleted/);
  assert.ok(!made.read().includes("CLAUDE_CONFIG_DIR_FOR_APP"));
}

test("disconnect claude signs out of a folder set by hand, but keeps your files in it", async () => {
  // Connected through this app or not, a folder that already held something is never the app's.
  for (const connected of [true, false]) {
    const made = claudeSetup(`claude-by-hand-${connected}`);
    mkdirSync(made.claudeDir);
    writeFileSync(path.join(made.claudeDir, "notes.txt"), "mine");
    if (connected) await connectClaudeIn(made.deps, made.claudeDir);
    assert.equal(existsSync(path.join(made.claudeDir, CLAUDE_FOLDER_MARKER)), false);
    await assertKept(made);
    assert.equal(readFileSync(path.join(made.claudeDir, "notes.txt"), "utf8"), "mine");
  }
});

test("disconnect claude keeps a folder connected before folders were marked", async () => {
  const made = claudeSetup("claude-unmarked");
  await connectClaudeIn(made.deps, made.claudeDir);
  rmSync(path.join(made.claudeDir, CLAUDE_FOLDER_MARKER));
  await assertKept(made);
});

for (const [index, file] of [
  "settings.json",
  "CLAUDE.md",
  "projects/work/session.jsonl",
  "backups/photo.jpg",
].entries()) {
  test(`disconnect claude keeps a folder it made that later gained ${file}`, async () => {
    const made = claudeSetup(`claude-gained-${index}`);
    await connectClaudeIn(made.deps, made.claudeDir);
    const target = path.join(made.claudeDir, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, "mine");
    await assertKept(made);
  });
}

test("disconnect claude keeps a folder whose marker names another folder or app", async () => {
  const moved = claudeSetup("claude-moved");
  const first = path.join(folder, "claude-moved-first");
  moved.deps.env.CLAUDE_CONFIG_DIR_FOR_APP = first;
  await connectClaudeIn(moved.deps, first);
  renameSync(first, moved.claudeDir);
  moved.deps.env.CLAUDE_CONFIG_DIR_FOR_APP = moved.claudeDir;
  await assertKept(moved);

  const shared = claudeSetup("claude-shared");
  const otherApp = path.join(folder, "claude-other-app");
  mkdirSync(otherApp);
  await connectClaudeIn({ ...shared.deps, root: otherApp }, shared.claudeDir);
  await assertKept(shared);
});

test("disconnect claude keeps a linked folder and what it links to", async () => {
  // A junction needs no special rights on Windows; elsewhere the type is ignored.
  const made = claudeSetup("claude-link");
  const target = path.join(folder, "claude-link-target");
  mkdirSync(target);
  symlinkSync(target, made.claudeDir, "junction");
  await connectClaudeIn(made.deps, made.claudeDir);
  assert.equal(existsSync(path.join(target, CLAUDE_FOLDER_MARKER)), false);
  await assertKept(made);

  const byDefault = claudeSetup("claude-default-link");
  const dir = path.join(byDefault.root, "data", "claude");
  mkdirSync(path.dirname(dir));
  symlinkSync(target, dir, "junction");
  updateEnvFile(byDefault.envFile, { CLAUDE_CONFIG_DIR_FOR_APP: null });
  delete byDefault.deps.env.CLAUDE_CONFIG_DIR_FOR_APP;
  await assertKept(byDefault, dir);
});

test("disconnect claude says when a kept folder may still be signed in", async () => {
  const made = claudeSetup("claude-kept-fail", 1);
  mkdirSync(made.claudeDir);
  await assertKept(made);
  assert.match(made.printed.join("\n"), /didn't finish, so it may still be signed in/);
});

test("disconnect claude deletes the default data/claude folder, marked or not", async () => {
  for (const marked of [true, false]) {
    const { deps, envFile, root, runs, printed } = claudeSetup(`claude-default-${marked}`);
    updateEnvFile(envFile, { CLAUDE_CONFIG_DIR_FOR_APP: null });
    delete deps.env.CLAUDE_CONFIG_DIR_FOR_APP;
    const dir = path.join(root, "data", "claude");
    await connectClaudeIn(deps, dir);
    writeFileSync(path.join(dir, "settings.json"), "{}");
    if (!marked) rmSync(path.join(dir, CLAUDE_FOLDER_MARKER));
    await disconnect("claude", deps);
    assert.equal(runs.length, 1);
    assert.equal(existsSync(dir), false);
    assert.equal(existsSync(path.dirname(dir)), true);
    assert.match(printed.join("\n"), /Deleted the app's Claude sign-in folder/);
  }
});

test("connect claude marks a folder it found empty, and a failed sign-in keeps the mark", async () => {
  const { deps, claudeDir, printed } = claudeSetup("claude-empty");
  mkdirSync(claudeDir);
  await assert.rejects(connectClaudeIn(deps, claudeDir, false), /didn't finish signing in/);
  assert.equal(existsSync(path.join(claudeDir, CLAUDE_FOLDER_MARKER)), true);
  await connectClaudeIn(deps, claudeDir);
  await disconnect("claude", deps);
  assert.equal(existsSync(claudeDir), false);
  assert.match(printed.join("\n"), /Deleted/);
});

test("connect claude never marks your own Claude Code folder, even an empty one", async () => {
  const { deps, claudeDir } = claudeSetup("claude-own-empty");
  deps.env.CLAUDE_CONFIG_DIR = claudeDir;
  await connectClaudeIn(deps, claudeDir);
  assert.equal(existsSync(path.join(claudeDir, CLAUDE_FOLDER_MARKER)), false);
});

test("disconnect says when a key is also set outside .env, or none was saved", async () => {
  const { deps, printed, envFile } = setup();
  deps.env = reload(envFile, { OPENAI_API_KEY: "from-shell" });
  await disconnect("openai", deps);
  assert.match(printed.join("\n"), /OPENAI_API_KEY is also set outside/);

  const none = setup();
  await disconnect("gemini", none.deps);
  assert.match(none.printed.join("\n"), /no .*GEMINI_API_KEY/i);
  assert.equal(none.read(), "# My settings\nAPP_CONFIG=\nOPENAI_API_KEY=old\n");
  await assert.rejects(disconnect("nope", none.deps), /isn't a provider to connect/);
});

/** The variables connect warned that the shell overrides. */
function overridden(printed: string[]) {
  const warning = /^(\w+) is also set outside .* unset it there/;
  return printed.flatMap((line) => warning.exec(line)?.[1] ?? []);
}

test("connect warns when the shell's key will be used instead of the saved one", async () => {
  const { deps, envFile, printed, read } = setup({ fetch: provider(() => ({})).fetch });
  deps.env = reload(envFile, { OPENAI_API_KEY: "from-shell" });
  await connect("openai", deps);
  assert.match(read(), new RegExp(`OPENAI_API_KEY=${OPENAI_KEY}`));
  assert.match(printed.at(-2) ?? "", /Connected OpenAI/);
  assert.deepEqual(overridden(printed.slice(-1)), ["OPENAI_API_KEY"]);
  assert.ok(!/from-shell|sk-proj-/.test(printed.join("\n")), "no key is ever printed");

  // Node keeps even an empty value the shell sets.
  const empty = setup({ fetch: provider(() => ({ status: 503 })).fetch });
  empty.deps.env = reload(empty.envFile, { OPENAI_API_KEY: "" });
  await connect("openai", empty.deps);
  assert.deepEqual(overridden(empty.printed), ["OPENAI_API_KEY"]);
});

test("connect doesn't warn when it replaces .env's key or the shell has the same one", async () => {
  const shells: Record<string, string>[] = [{}, { OPENAI_API_KEY: OPENAI_KEY }];
  for (const shell of shells) {
    const { deps, envFile, printed } = setup({ fetch: provider(() => ({})).fetch });
    deps.env = reload(envFile, shell);
    await connect("openai", deps);
    assert.deepEqual(overridden(printed), []);
  }
});

test("connect copilot warns only about what the shell sets", async () => {
  const fake = provider((request) => {
    if (request.url.endsWith("/login/device/code")) {
      return {
        json: {
          device_code: "dev",
          user_code: "WXYZ-1234",
          verification_uri: "https://github.com/login/device",
          interval: 5,
          expires_in: 900,
        },
      };
    }
    return request.url.endsWith("/login/oauth/access_token")
      ? { json: { access_token: `ghu_${"t".repeat(36)}` } }
      : { json: { login: "ann" } };
  });
  const saved =
    "GITHUB_APP_CLIENT_ID=Iv1.app\nCOPILOT_GITHUB_TOKEN=ghu_old\n" +
    "COPILOT_GITHUB_REFRESH_TOKEN=ghr_old\nAPP_DISCONNECTED=copilot\n";
  const cases: [Record<string, string>, string[]][] = [
    [{}, []],
    [{ COPILOT_GITHUB_TOKEN: "ghu_shell" }, ["COPILOT_GITHUB_TOKEN"]],
    // Connecting takes these two out of .env, which leaves the shell's in use.
    [
      { COPILOT_GITHUB_REFRESH_TOKEN: "ghr_shell", APP_DISCONNECTED: "copilot,claude" },
      ["COPILOT_GITHUB_REFRESH_TOKEN", "APP_DISCONNECTED"],
    ],
  ];
  for (const [shell, expected] of cases) {
    const { deps, envFile, printed } = setup({ fetch: fake.fetch, wait: async () => {} });
    writeFileSync(envFile, saved);
    deps.env = reload(envFile, shell);
    await connect("copilot", deps);
    assert.deepEqual(overridden(printed), expected);
  }
});

test("connect claude warns when the shell's folder will be used instead of the saved one", async () => {
  const { deps, claudeDir, envFile, printed, root } = claudeSetup("claude-shell");
  await connectClaudeIn(deps, claudeDir);
  // The shell sets the very folder that is saved.
  updateEnvFile(envFile, { CLAUDE_CONFIG_DIR_FOR_APP: null });
  deps.env = reload(envFile, { CLAUDE_CONFIG_DIR_FOR_APP: claudeDir });
  await connectClaudeIn(deps, claudeDir);
  assert.deepEqual(overridden(printed), []);

  // Claude Code would look for a relative folder from the sandbox, not from the app.
  deps.env = reload(envFile, { CLAUDE_CONFIG_DIR_FOR_APP: "shell-claude" });
  await connectClaudeIn(deps, path.join(root, "shell-claude"));
  assert.match(printed.at(-2) ?? "", /Connected your Claude plan/);
  assert.deepEqual(overridden(printed), ["CLAUDE_CONFIG_DIR_FOR_APP"]);
});
