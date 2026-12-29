# agent-app-template

[![CI](https://github.com/grffn9/agent-app-template/actions/workflows/ci.yml/badge.svg)](https://github.com/grffn9/agent-app-template/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A starter for agent apps that run prompts on any AI token source you have: subscription CLIs (GitHub Copilot, Claude Code, Codex, Antigravity), API keys (Claude, Gemini) and OpenAI-compatible hosts (DeepSeek, OpenRouter, Groq and others). Each prompt goes to the first linked backend with usage left. It falls back on a limit or an outage, and a limit pauses that account until its reset.

The connection logic lives in [model-backends](https://github.com/grffn9/model-backends), so a fix there reaches every app built from this template. The agent workflow files (`AGENTS.md`, issue and PR templates, CI) come from [project-template](https://github.com/grffn9/project-template).

## Start a new app

You need Node.js 24 or later, and the [GitHub CLI](https://cli.github.com/) for the first command (or click **Use this template** on GitHub). On npm 12, add `--allow-git=all` to `npm install`, since npm 12 refuses git dependencies by default.

```bash
gh repo create my-agent --private --template grffn9/agent-app-template --clone
cd my-agent
npm install
cp .env.example .env
```

Then:

1. In `package.json`, change `name`, `description` and `repository` to your app's, then run `npm install` again to update `package-lock.json`.
2. Edit `config/connections.yaml`: keep the accounts you have, delete the rest.
3. Connect what you have with `npm start -- connect <provider>` (below), or put API keys in `.env` yourself. Codex and Antigravity use their CLI's own sign-in.
4. Replace this README, and fill in **Project** in `AGENTS.md`.
5. Build your app on `App` in `src/app.ts`.

## Use

```bash
npm start -- status
```

`status` lists every account, whether it is linked, and how to link it if not. It also shows the account's usage: the provider's real numbers, a cap you set, or why there are none.

```text
GitHub Copilot [subscription]: linked (1/1 models)
  usage (provider): month credits 5000/5000, 0% left
Claude API [api]: linked (1/1 models)
  usage (your caps): month usd 0/20, 100% left
Gemini API (free) [free]: not linked: Set GEMINI_API_KEY
  set GEMINI_API_KEY in .env (get one at https://aistudio.google.com/apikey)
```

`status` also says how each provider connects, such as `connects with signing in to OpenRouter, or an API key: npm start -- connect openrouter`.

## Connect your AI

`connect` signs you in to a provider, or checks a key you paste, and saves it to `.env` (readable only by you):

| Provider          | Command              | What it does                                                                                                                                                                                                                    |
| ----------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Pro or Max | `connect claude`     | Runs Claude Code's own `claude auth login` in this terminal, in the app's own folder (`data/claude`, or `CLAUDE_CONFIG_DIR_FOR_APP`), with none of your keys. Claude Code keeps the sign-in there; the app never reads it.      |
| OpenRouter        | `connect openrouter` | Signs in at OpenRouter (OAuth with PKCE) and comes back to a one-time server on `localhost`, which exchanges the code for a key OpenRouter makes for this app. You can revoke it in your OpenRouter settings.                   |
| GitHub Copilot    | `connect copilot`    | GitHub's device flow: you type a code at github.com/login/device. Needs `GITHUB_APP_CLIENT_ID` (your GitHub App, with the device flow on); with `GITHUB_APP_CLIENT_SECRET` too, an expiring token is refreshed before each run. |
| Anthropic         | `connect anthropic`  | Paste an API key.                                                                                                                                                                                                               |
| OpenAI            | `connect openai`     | Paste an API key.                                                                                                                                                                                                               |
| Google Gemini     | `connect gemini`     | Paste an API key.                                                                                                                                                                                                               |

`--key` pastes a key instead of signing in, such as an OpenRouter key or a fine-grained GitHub token with the Copilot Requests permission (`connect copilot --key`). A pasted key isn't echoed, and can be piped in. Each key is checked first with a request that bills nothing; a key the provider refuses, or another provider's key ("That looks like an Anthropic key"), isn't saved. When the provider can't be reached, the key is saved and `connect` says it wasn't checked.

A variable your shell already sets wins over `.env`, so `connect` tells you when that keeps the app from using what it just saved.

Node misses the first variable of a `.env` saved with a byte-order mark, as some Windows editors do. The app reads it anyway and warns you; `connect` and `disconnect` drop the mark when they change the file.

Google forbids other apps using Gemini CLI and Antigravity sign-ins, and OpenAI (ChatGPT plans through Codex) and xAI (SuperGrok) haven't approved it, so those connect with API keys. Codex and Antigravity still work through their own CLI's sign-in on your machine.

The OpenRouter backends in `config/connections.yaml` keep prompts away from providers that store them (`provider: { data_collection: deny }`). One uses OpenRouter's web search (`plugins: [{ id: web }]`), and one runs Claude Code through OpenRouter, so agent mode works on an OpenRouter key too.

### Disconnect

```bash
npm start -- disconnect <provider>
```

`disconnect` takes the same provider names and removes what `connect` saved from `.env`; `status` then shows the provider as not linked. For Claude it first runs `claude auth logout` in the app's own folder. It then deletes `data/claude`, or a `CLAUDE_CONFIG_DIR_FOR_APP` folder that `connect` made or found empty and that still holds only the sign-in. Any other folder is signed out of but kept with its files, so set `CLAUDE_CONFIG_DIR_FOR_APP` only to a folder that is just for this app. `disconnect` never signs out of or deletes your own Claude Code folder.

A removed key or token still works at its provider until you revoke it there, so `disconnect` prints where. For OpenRouter that is your [OpenRouter settings](https://openrouter.ai/settings/keys).

Copilot, Claude and the Claude API can also run on their CLI's own sign-in, so `disconnect` lists them in `APP_DISCONNECTED` in `.env` and the app stops using them. Connecting one again takes it off the list, or edit the list to go back to the CLI's sign-in. `disconnect` can't remove a key your shell sets outside `.env`, but it tells you about it.

## Ask

```bash
npm start -- ask "Reply with exactly: pong"
npm start -- ask --backend claude-api-sonnet-5-5 "Summarize RFC 9110 in a line"
npm start -- ask --folder ../my-repo "Run the tests and fix what fails"
```

`ask` streams the answer to stdout and progress to stderr:

```text
skipped Copilot · GPT-6 Luna: The provider reports no usage left
asking Antigravity · Gemini 3.8 Flash…
agy-gemini-3.8-flash failed (rate_limit): … Resets in 2h42m10s.
asking Claude API · Sonnet 5.5…
pong
— Claude API · Sonnet 5.5, 18 in / 4 out tokens, $0.0001
```

`--folder` is agent mode: only CLI backends run, inside that folder, with their tools on and approvals skipped. Without it, CLIs run tool-free in an empty sandbox folder.

## In code

```ts
import { App } from "./app.ts";

const app = new App();
for await (const event of app.ask("Draft a commit message for these changes")) {
  if (event.type === "text") process.stdout.write(event.text);
}
app.close();
```

## Develop

```bash
npm test
npm run lint
npm run typecheck
```

`model-backends` is pinned to a release tag in `package.json`. With the [Renovate](https://github.com/apps/renovate) GitHub app installed on your repo, [`renovate.json`](renovate.json) has it open a PR that moves the pin whenever `model-backends` tags a release; CI runs the checks, and Renovate merges the PR when they pass. A major version waits for you. Renovate leaves every other dependency alone. Without the app, bump the tag yourself and run `npm install`. npm 12 refuses git dependencies by default; run `npm install --allow-git=all` (or `npm ci --allow-git=all`) to install it.

## License

[MIT](LICENSE)
