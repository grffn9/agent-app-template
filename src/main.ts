import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { catalogProvider } from "model-backends";
import { App, ROOT } from "./app.ts";
import type { AccountStatus } from "./app.ts";
import {
  connect,
  connectCommand,
  connectHelp,
  describeMethods,
  disconnect,
  refreshCopilot,
} from "./connect.ts";
import { DISCONNECTED_VAR } from "./disconnected.ts";
import { restoreFirstVariable } from "./env-file.ts";

const USAGE = `Usage:
  npm start -- status
  npm start -- connect <provider> [--key]
  npm start -- disconnect <provider>
  npm start -- ask [--backend <id>] [--folder <path>] <prompt...>

status   lists every account, whether it is linked, how to link it, and its usage
connect  connects a provider and saves it to .env; --key pastes a key instead of signing in
${connectHelp().join("\n")}
disconnect  removes what connect saved for a provider, and stops the app using it
ask      runs the prompt on the first linked backend, falling back on a limit or outage
         --backend runs one backend only; --folder runs a CLI agent in that folder, tools on`;

/** Reads a key without echoing it in a terminal, or one line of piped input. */
function readSecret(question: string): Promise<string> {
  return new Promise((resolve) => {
    const tty = Boolean(process.stdin.isTTY);
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: tty });
    if (tty) {
      process.stdout.write(question);
      // Typed characters aren't shown; only the line break is.
      (rl as unknown as { _writeToOutput: (text: string) => void })._writeToOutput = (text) => {
        if (text.includes("\n")) process.stdout.write("\n");
      };
    }
    rl.question(tty ? "" : question, (answer) => {
      rl.close();
      if (!tty) process.stdout.write("\n");
      resolve(answer.trim());
    });
  });
}

function percent(remaining: number): string {
  return `${Math.round(remaining * 100)}% left`;
}

function printStatus(accounts: AccountStatus[]): void {
  for (const account of accounts) {
    const state = account.linked
      ? `linked (${account.ready}/${account.models} models)`
      : `not linked: ${account.reason}`;
    console.log(`${account.label} [${account.kind}]: ${state}`);
    if (account.disconnected) {
      console.log(
        `  to use its CLI's own sign-in again, take it out of ${DISCONNECTED_VAR} in .env`,
      );
    } else if (!account.linked) {
      for (const key of account.keys.filter((key) => !key.set)) {
        console.log(`  set ${key.name} in .env${key.url ? ` (get one at ${key.url})` : ""}`);
      }
      if (account.cli && !account.cli.installed) console.log(`  install: ${account.cli.install}`);
      if (account.cli) console.log(`  sign in: ${account.cli.signIn}`);
      if (account.signIn) console.log(`  ${account.signIn}`);
    }
    if (account.catalog) {
      const provider = catalogProvider(account.catalog);
      console.log(`  connects with ${describeMethods(provider)}: ${connectCommand(provider)}`);
    }
    const usage = account.usage;
    if (usage.source === "none") {
      console.log(`  usage: no numbers. ${usage.reason}`);
      continue;
    }
    for (const limit of usage.limits) {
      const scope = limit.model ? ` ${limit.model}` : "";
      console.log(
        `  usage (${usage.source}):${scope} ${limit.window} ${limit.metric} ` +
          `${limit.used}/${limit.limit}, ${percent(limit.remaining)}`,
      );
    }
  }
}

async function ask(app: App, prompt: string, backend?: string, folder?: string): Promise<void> {
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  for await (const event of app.ask(prompt, {
    ...(backend ? { backend } : {}),
    ...(folder ? { folder: path.resolve(folder) } : {}),
    signal: controller.signal,
  })) {
    switch (event.type) {
      case "text":
        process.stdout.write(event.text);
        break;
      case "step":
        console.error(`· ${event.summary}`);
        break;
      case "skip":
        console.error(`skipped ${event.label}: ${event.reason}`);
        break;
      case "attempt":
        console.error(`asking ${event.label}…`);
        break;
      case "fallback":
        console.error(`\n${event.from} failed (${event.kind}): ${event.reason}`);
        break;
      case "done": {
        const cost = event.usd ? `, $${event.usd.toFixed(4)}` : "";
        console.error(
          `\n— ${event.label}, ${event.inputTokens} in / ${event.outputTokens} out tokens${cost}`,
        );
        break;
      }
    }
  }
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      backend: { type: "string" },
      folder: { type: "string" },
      key: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return values.help ? 0 : 1;
  }

  const envFile = path.join(ROOT, ".env");
  const restored = restoreFirstVariable(process.env);
  if (restored) {
    console.error(
      `Your .env starts with a byte-order mark, which hides its first variable, ${restored}, from ` +
        "Node. The app used it anyway; save .env as UTF-8 without a BOM to fix it.",
    );
  }
  if (command === "connect") {
    const [provider] = rest;
    if (!provider) {
      console.error(`connect needs a provider:\n${connectHelp().join("\n")}`);
      return 1;
    }
    await connect(
      provider,
      { env: process.env, envFile, print: (line) => console.log(line), readSecret },
      { key: Boolean(values.key) },
    );
    return 0;
  }
  if (command === "disconnect") {
    const [provider] = rest;
    if (!provider) {
      console.error(`disconnect needs a provider:\n${connectHelp().join("\n")}`);
      return 1;
    }
    await disconnect(provider, { env: process.env, envFile, print: (line) => console.log(line) });
    return 0;
  }
  // A Copilot token from the device flow may expire: refresh it before Copilot runs.
  await refreshCopilot({ env: process.env, envFile });

  const app = new App();
  try {
    if (command === "status") {
      printStatus(await app.status());
      return 0;
    }
    if (command === "ask") {
      const prompt = rest.join(" ").trim();
      if (!prompt) {
        console.error("ask needs a prompt");
        return 1;
      }
      await ask(app, prompt, values.backend, values.folder);
      return 0;
    }
    console.error(`Unknown command ${command}\n\n${USAGE}`);
    return 1;
  } finally {
    app.close();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
