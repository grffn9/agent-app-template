import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { catalogProvider } from "model-backends";
import type { RunCommand } from "model-backends";
import {
  COPILOT_VARS,
  connect,
  connectCommand,
  describeMethods,
  refreshCopilot,
} from "../src/connect.ts";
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

test("an OpenRouter callback with the wrong state saves nothing", async () => {
  const fake = provider(() => ({ json: { key: OPENROUTER_KEY } }));
  const { deps, read } = setup({
    fetch: fake.fetch,
    onSignInUrl: (url) => {
      const callback = new URL(new URL(url).searchParams.get("callback_url") ?? "");
      callback.hostname = "127.0.0.1";
      callback.searchParams.set("code", "c");
      callback.searchParams.set("state", "forged");
      void fetch(callback);
    },
  });
  await assert.rejects(connect("openrouter", deps), /expired or was already used/);
  assert.ok(!read().includes("OPENROUTER_API_KEY"));
  assert.equal(fake.seen.length, 0);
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
