import { existsSync, mkdirSync, realpathSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import crossSpawn from "cross-spawn";
import {
  ClaudeLogin,
  ConnectError,
  OpenRouterSignIns,
  PROVIDER_CATALOG,
  catalogProvider,
  checkKey,
  claudeLoginEnv,
  findCommand,
  refreshGitHubToken,
  startDeviceSignIn,
  waitForDeviceSignIn,
} from "model-backends";
import type {
  CatalogProvider,
  ConnectMethod,
  FetchFn,
  GitHubToken,
  RunCommand,
} from "model-backends";
import { ROOT } from "./app.ts";
import { DEFAULT_CLAUDE_FOLDER, canDeleteClaudeFolder, markClaudeFolder } from "./claude-folder.ts";
import {
  CLAUDE_FOLDER_VAR,
  DISCONNECTED_VAR,
  FALLS_BACK_TO_CLI,
  disconnectedProviders,
} from "./disconnected.ts";
import { readEnvFile, updateEnvFile } from "./env-file.ts";

type Env = Record<string, string | undefined>;

/** Where the copilot CLI's token and how to refresh it are kept in .env. */
export const COPILOT_VARS = {
  token: "COPILOT_GITHUB_TOKEN",
  refresh: "COPILOT_GITHUB_REFRESH_TOKEN",
  expiresAt: "COPILOT_GITHUB_TOKEN_EXPIRES_AT",
} as const;
/** OpenRouter's sign-in codes last 10 minutes, so the callback is waited for that long. */
const CALLBACK_TIMEOUT_MS = 10 * 60_000;

export interface ConnectDeps {
  /** The environment, which .env was loaded into. Updated with what connect saves. */
  env: Env;
  /** The .env file keys and sign-ins are saved to. */
  envFile: string;
  /** The app's folder, which data/claude is in. Defaults to this repo. */
  root?: string;
  print: (line: string) => void;
  /** Asks for a key without echoing it. */
  readSecret: (question: string) => Promise<string>;
  /** Calls to providers. Defaults to fetch. */
  fetch?: FetchFn;
  /** Runs a command attached to this terminal, for `claude auth login` and `logout`. Returns its exit code. */
  runInteractive?: (
    command: string,
    args: string[],
    options: { cwd: string; env: Record<string, string> },
  ) => Promise<number | null>;
  /** Runs `claude auth status`. Defaults to model-backends' runner. */
  runCommand?: RunCommand;
  /** The claude command. Defaults to claude on PATH. */
  claudeCommand?: string;
  /** Waits between GitHub polls. */
  wait?: (ms: number) => Promise<unknown>;
  /** Called with the OpenRouter link once the callback server listens, such as a test's. */
  onSignInUrl?: (url: string) => void;
  callbackTimeoutMs?: number;
}

const METHOD_TEXT: Record<ConnectMethod, string> = {
  key: "an API key",
  oauth: "signing in to OpenRouter",
  device: "signing in to GitHub with a device code",
  terminal: "Claude Code's own sign-in",
};

/** How a provider connects, in words, such as "signing in to OpenRouter, or an API key". */
export function describeMethods(provider: CatalogProvider): string {
  return provider.methods
    .map((method) =>
      method === "key" && provider.id === "copilot" ? "a fine-grained token" : METHOD_TEXT[method],
    )
    .join(", or ");
}

/** The connect command for a provider, with --key when a key isn't its default. */
export function connectCommand(provider: CatalogProvider): string {
  const base = `npm start -- connect ${provider.id}`;
  return provider.methods[0] === "key" || !provider.methods.includes("key")
    ? base
    : `${base}  (or --key to paste one)`;
}

function save(
  deps: Pick<ConnectDeps, "env" | "envFile">,
  values: Record<string, string | null>,
): void {
  updateEnvFile(deps.envFile, values);
  for (const [name, value] of Object.entries(values)) {
    if (value === null) delete deps.env[name];
    else deps.env[name] = value;
  }
}

/**
 * Saves what connect got, and returns a warning for each value the app won't use, because the
 * shell sets that variable to something else, if only to nothing: Node's --env-file never replaces
 * one that is already set. Warn after saying what was saved.
 */
function saveConnection(
  deps: Pick<ConnectDeps, "env" | "envFile">,
  values: Record<string, string | null>,
): string[] {
  // Compared before saving, which replaces the shell's values in env.
  const file = readEnvFile(deps.envFile);
  const outside = Object.entries(values).filter(([name, value]) => {
    const current = deps.env[name];
    return current !== undefined && current !== file[name] && current.trim() !== (value ?? "");
  });
  save(deps, values);
  const envFile = relative(deps.envFile);
  return outside.map(
    ([name]) =>
      `${name} is also set outside ${envFile}, so the app uses that value instead: unset it there.`,
  );
}

/** The .env change that takes a provider back off the disconnected list, if it is on it. */
function reconnected(id: string, env: Env): Record<string, string | null> {
  const off = disconnectedProviders(env);
  if (!off.includes(id)) return {};
  return { [DISCONNECTED_VAR]: off.filter((other) => other !== id).join(",") || null };
}

const relative = (file: string) => path.relative(process.cwd(), file) || file;

async function checkAndSave(
  provider: CatalogProvider,
  key: string,
  deps: ConnectDeps,
  extra: Record<string, string | null> = {},
): Promise<void> {
  const checked = await checkKey(provider.id, key, deps.fetch ? { fetch: deps.fetch } : {});
  const warnings = saveConnection(deps, {
    [provider.env]: key.trim(),
    ...extra,
    ...reconnected(provider.id, deps.env),
  });
  deps.print(
    checked === "accepted"
      ? `Connected ${provider.label}: saved ${provider.env} in ${relative(deps.envFile)}.`
      : `Saved ${provider.env} in ${relative(deps.envFile)}, but ${provider.label} couldn't be ` +
          "reached to check it. Run status once you're online.",
  );
  warnings.forEach((warning) => deps.print(warning));
}

/** Asks for a key, checks it with a request that bills nothing, and saves it to .env. */
export async function connectKey(id: string, deps: ConnectDeps): Promise<void> {
  const provider = catalogProvider(id);
  if (!provider.methods.includes("key")) {
    throw new ConnectError("wrong_key", `${provider.label} connects only through its own sign-in`);
  }
  deps.print(`Make a key at ${provider.keyUrl}`);
  const key = await deps.readSecret(`Paste your ${provider.label} key (${provider.placeholder}): `);
  // A pasted Copilot token replaces a device sign-in's, which then has nothing to refresh.
  const extra: Record<string, string | null> =
    provider.id === "copilot"
      ? { [COPILOT_VARS.refresh]: null, [COPILOT_VARS.expiresAt]: null }
      : {};
  await checkAndSave(provider, key, deps, extra);
}

function page(title: string, text: string): string {
  const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
  return `<!doctype html><meta charset="utf-8"><title>${escape(title)}</title><p>${escape(text)}</p>`;
}

/**
 * Connects OpenRouter by signing in: a loopback server takes OpenRouter's callback on a free
 * localhost port, which OpenRouter allows, and the code is exchanged for a key with PKCE.
 */
export async function connectOpenRouter(deps: ConnectDeps): Promise<void> {
  const provider = catalogProvider("openrouter");
  const signIns = new OpenRouterSignIns(deps.fetch ? { fetch: deps.fetch } : {});
  let settle: { resolve: (key: string) => void; reject: (error: Error) => void } | undefined;
  const result = new Promise<string>((resolve, reject) => {
    settle = { resolve, reject };
  });
  let expectedState: string | null = null;
  let handled = false;
  const server = http.createServer((request, response) => {
    const url = URL.parse(request.url ?? "/", "http://localhost");
    if (!url) {
      response.writeHead(400, { "content-type": "text/plain" }).end("Bad request");
      return;
    }
    if (url.pathname !== "/callback" || handled) {
      response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    const code = url.searchParams.get("code") ?? "";
    const state = url.searchParams.get("state");
    // Only this sign-in's own callback uses up the one try; anything else leaves it waiting.
    if (!state || state !== expectedState) {
      response
        .writeHead(400, { "content-type": "text/html; charset=utf-8" })
        .end(
          page(
            "Not connected",
            "This isn't the sign-in the app is waiting for. Open the link it printed to sign in.",
          ),
        );
      return;
    }
    handled = true;
    signIns.finish(code, state).then(
      (key) => {
        response
          .writeHead(200, { "content-type": "text/html; charset=utf-8" })
          .end(page("Connected", "OpenRouter is connected. You can close this tab."));
        settle?.resolve(key);
      },
      (error: Error) => {
        response
          .writeHead(400, { "content-type": "text/html; charset=utf-8" })
          .end(page("Not connected", error.message));
        settle?.reject(error);
      },
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    // Loopback only: nothing off this machine can reach the callback.
    server.listen(0, "127.0.0.1", resolve);
  });
  const timer = setTimeout(
    () => settle?.reject(new ConnectError("expired", "No sign-in came back within 10 minutes")),
    deps.callbackTimeoutMs ?? CALLBACK_TIMEOUT_MS,
  );
  try {
    const { port } = server.address() as AddressInfo;
    const url = signIns.start(`http://localhost:${port}/callback`);
    expectedState = new URL(url).searchParams.get("state");
    deps.print("Open this link to sign in to OpenRouter and approve a key for this app:");
    deps.print(url);
    deps.onSignInUrl?.(url);
    const key = await result;
    await checkAndSave(provider, key, deps);
    deps.print("You can see or revoke this key in your OpenRouter settings.");
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

/** The .env values for a GitHub token, and how to refresh it when it expires. */
function copilotValues(token: GitHubToken): Record<string, string | null> {
  return {
    [COPILOT_VARS.refresh]: token.refreshToken ?? null,
    [COPILOT_VARS.expiresAt]: token.expiresAt ? new Date(token.expiresAt).toISOString() : null,
  };
}

function githubApp(env: Env) {
  const clientId = env.GITHUB_APP_CLIENT_ID?.trim();
  if (!clientId) return null;
  const clientSecret = env.GITHUB_APP_CLIENT_SECRET?.trim();
  return clientSecret ? { clientId, clientSecret } : { clientId };
}

/** Signs in to GitHub Copilot with the device flow, through your GitHub App. */
export async function connectCopilot(deps: ConnectDeps): Promise<void> {
  const provider = catalogProvider("copilot");
  const app = githubApp(deps.env);
  if (!app) {
    throw new ConnectError(
      "unavailable",
      "Set GITHUB_APP_CLIENT_ID in .env to your GitHub App's client ID (with the device flow " +
        "on), or paste a fine-grained token: npm start -- connect copilot --key",
    );
  }
  const options = deps.fetch ? { fetch: deps.fetch } : {};
  const sign = await startDeviceSignIn(app, options);
  deps.print(`Open ${sign.verificationUri} and enter the code ${sign.userCode}`);
  deps.print("Waiting for you to finish at GitHub…");
  const token = await waitForDeviceSignIn(app, sign, {
    ...options,
    ...(deps.wait ? { wait: deps.wait } : {}),
  });
  await checkAndSave(provider, token.accessToken, deps, copilotValues(token));
  if (token.expiresAt && !("clientSecret" in app)) {
    deps.print(
      "This token expires. Set GITHUB_APP_CLIENT_SECRET to refresh it, or sign in again when it does.",
    );
  }
}

/**
 * Refreshes the saved Copilot token when it is about to expire and the GitHub App's secret is
 * set, saving the new one. Run before anything that uses Copilot.
 */
export async function refreshCopilot(deps: Pick<ConnectDeps, "env" | "envFile" | "fetch">) {
  const accessToken = deps.env[COPILOT_VARS.token]?.trim();
  const refreshToken = deps.env[COPILOT_VARS.refresh]?.trim();
  const expiresAt = Date.parse(deps.env[COPILOT_VARS.expiresAt] ?? "");
  const app = githubApp(deps.env);
  if (!accessToken || !refreshToken || Number.isNaN(expiresAt) || !app) return;
  const token = { accessToken, refreshToken, expiresAt };
  const fresh = await refreshGitHubToken(token, app, deps.fetch ? { fetch: deps.fetch } : {});
  if (fresh === token) return;
  updateEnvFile(deps.envFile, { [COPILOT_VARS.token]: fresh.accessToken, ...copilotValues(fresh) });
  deps.env[COPILOT_VARS.token] = fresh.accessToken;
  for (const [name, value] of Object.entries(copilotValues(fresh))) {
    if (value === null) delete deps.env[name];
    else deps.env[name] = value;
  }
}

const runInteractive: NonNullable<ConnectDeps["runInteractive"]> = (command, args, options) =>
  new Promise((resolve) => {
    const child = crossSpawn(command, args, { ...options, stdio: "inherit" });
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code));
  });

/** The app's own Claude Code config folder. */
export function claudeFolder(env: Env, root = ROOT): string {
  return path.resolve(root, env[CLAUDE_FOLDER_VAR]?.trim() || DEFAULT_CLAUDE_FOLDER);
}

/**
 * Signs in to a Claude Pro or Max plan by running Claude Code's own `claude auth login` in this
 * terminal, in the app's own config folder, with none of your keys or other sign-ins. Claude
 * Code keeps the sign-in there; this never reads it.
 */
export async function connectClaude(deps: ConnectDeps): Promise<void> {
  const command = deps.claudeCommand ?? findCommand("claude", deps.env);
  if (!command) {
    throw new ConnectError(
      "unavailable",
      "Install Claude Code first: npm install -g @anthropic-ai/claude-code",
    );
  }
  const root = deps.root ?? ROOT;
  const folder = claudeFolder(deps.env, root);
  mkdirSync(folder, { recursive: true });
  // Before signing in, which fills the folder: disconnect deletes only a folder marked here.
  if (!holdsOtherFiles(folder, deps.env, root)) markClaudeFolder(folder, root);
  deps.print(`Signing in to Claude Code in ${relative(folder)}`);
  await (deps.runInteractive ?? runInteractive)(command, ["auth", "login", "--claudeai"], {
    cwd: folder,
    env: claudeLoginEnv(folder, deps.env),
  });
  const login = new ClaudeLogin({
    folder,
    command,
    env: deps.env,
    ...(deps.runCommand ? { run: deps.runCommand } : {}),
  });
  if (!(await login.status())) {
    throw new ConnectError("refused", "Claude Code didn't finish signing in: try again");
  }
  // Absolute: Claude Code runs from the sandbox folder, where a relative path would differ.
  const warnings = saveConnection(deps, {
    [CLAUDE_FOLDER_VAR]: folder,
    ...reconnected("claude", deps.env),
  });
  deps.print(
    `Connected your Claude plan: ${CLAUDE_FOLDER_VAR} is set in ${relative(deps.envFile)}.`,
  );
  warnings.forEach((warning) => deps.print(warning));
}

/** Connects one provider, the way it prefers, or by a pasted key with `key`. */
export async function connect(id: string, deps: ConnectDeps, options: { key?: boolean } = {}) {
  const provider = catalogProvider(id);
  const method = options.key ? "key" : provider.methods[0];
  if (options.key && !provider.methods.includes("key")) {
    throw new ConnectError("wrong_key", `${provider.label} connects only through its own sign-in`);
  }
  switch (method) {
    case "oauth":
      return connectOpenRouter(deps);
    case "device":
      return connectCopilot(deps);
    case "terminal":
      return connectClaude(deps);
    default:
      return connectKey(provider.id, deps);
  }
}

const realPath = (file: string) => (existsSync(file) ? realpathSync(file) : path.resolve(file));

/** Whether a folder is, or holds, one that isn't the app's Claude sign-in to delete. */
function holdsOtherFiles(folder: string, env: Env, root: string): boolean {
  const target = realPath(folder);
  const others = [
    os.homedir(),
    path.join(os.homedir(), ".claude"),
    env.CLAUDE_CONFIG_DIR?.trim(),
    root,
    path.join(root, "data"),
    env.APP_DATA_DIR?.trim() && path.resolve(root, env.APP_DATA_DIR.trim()),
  ];
  return others.some((other) => {
    if (!other) return false;
    const inside = path.relative(target, realPath(other));
    return inside !== ".." && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside);
  });
}

/**
 * Signs Claude Code out of the app's own folder with `claude auth logout`, and deletes the folder
 * when it is certainly the app's: one set by hand that holds anything else is signed out of and
 * kept. Your own Claude Code folder, or one holding it, isn't even signed out of.
 */
async function signOutClaude(deps: DisconnectDeps): Promise<void> {
  const root = deps.root ?? ROOT;
  const folder = claudeFolder(deps.env, root);
  if (!existsSync(folder)) return;
  if (holdsOtherFiles(folder, deps.env, root)) {
    deps.print(`${relative(folder)} isn't only the app's, so disconnect left ${folder} as it is.`);
    return;
  }
  const command = deps.claudeCommand ?? findCommand("claude", deps.env);
  const logout = deps.runInteractive ?? runInteractive;
  const deletes = canDeleteClaudeFolder(folder, root);
  let code: number | null = null;
  if (deletes) {
    await new ClaudeLogin({
      folder,
      env: deps.env,
      ...(command ? { command } : {}),
      run: async (file, args, { cwd, env }) => {
        code = await logout(file, args, { cwd, env });
        return { code, stdout: "" };
      },
    }).signOut();
    deps.print(`Deleted the app's Claude sign-in folder, ${relative(folder)}.`);
  } else {
    // ClaudeLogin's signOut always deletes the folder, so only the logout is run here.
    if (command) {
      code = await logout(command, ["auth", "logout"], {
        cwd: folder,
        env: claudeLoginEnv(folder, deps.env),
      });
    }
    deps.print(
      `Kept ${folder} and its files, since they may not be only the app's. ` +
        "Delete it yourself if you don't need it.",
    );
  }
  if (code !== 0) {
    const left = deletes ? "Claude may still list this sign-in" : "it may still be signed in";
    deps.print(
      command
        ? `claude auth logout didn't finish, so ${left}.`
        : `Claude Code isn't installed here, so claude auth logout didn't run and ${left}.`,
    );
  }
}

/** Where to end a key or sign-in at its provider, which removing it from .env doesn't do. */
function revokeHint(provider: CatalogProvider): string {
  switch (provider.id) {
    case "claude":
      return "";
    case "copilot":
      return (
        "The token may still work at GitHub. Revoke a sign-in at " +
        "https://github.com/settings/apps/authorizations, or delete a pasted token at " +
        "https://github.com/settings/personal-access-tokens"
      );
    case "openrouter":
      return `The app's key still works at OpenRouter until you revoke it at ${provider.keyUrl}`;
    default:
      return `The key still works at ${provider.label} until you delete it at ${provider.keyUrl}`;
  }
}

export type DisconnectDeps = Pick<
  ConnectDeps,
  "env" | "envFile" | "root" | "print" | "runInteractive" | "claudeCommand"
>;

/** Removes what connect saved for a provider, and stops the app using it until you reconnect. */
export async function disconnect(id: string, deps: DisconnectDeps): Promise<void> {
  const provider = catalogProvider(id);
  const names =
    id === "claude"
      ? [CLAUDE_FOLDER_VAR]
      : id === "copilot"
        ? Object.values(COPILOT_VARS)
        : [provider.env];
  const file = readEnvFile(deps.envFile);
  const saved = names.filter((name) => file[name]?.trim());
  // Node's --env-file never replaces a variable the shell already sets.
  const outside = names.filter((name) => deps.env[name]?.trim() && deps.env[name] !== file[name]);

  if (id === "claude") await signOutClaude(deps);
  const values: Record<string, string | null> = {};
  for (const name of names) if (name in file) values[name] = null;
  if (id in FALLS_BACK_TO_CLI) {
    values[DISCONNECTED_VAR] = [...new Set([...disconnectedProviders(deps.env), id])].join(",");
  }
  if (Object.keys(values).length) save(deps, values);

  const envFile = relative(deps.envFile);
  deps.print(
    saved.length
      ? `Disconnected ${provider.label}: removed ${saved.join(", ")} from ${envFile}.`
      : `There was no ${names[0]} in ${envFile} to remove.`,
  );
  const hint = saved.length ? revokeHint(provider) : "";
  if (hint) deps.print(hint);
  if (id in FALLS_BACK_TO_CLI) {
    deps.print(
      `This app won't use ${provider.label} until you connect it again, even if its CLI is signed ` +
        `in (${DISCONNECTED_VAR} in ${envFile}).`,
    );
  }
  for (const name of outside) {
    deps.print(`${name} is also set outside ${envFile}, so the app still sees it: unset it there.`);
  }
}

/** Every provider connect knows, and how each one connects. */
export function connectHelp(): string[] {
  return PROVIDER_CATALOG.map(
    (provider) => `  ${provider.id.padEnd(11)} ${provider.label}: ${describeMethods(provider)}`,
  );
}
