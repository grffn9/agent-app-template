import type { Backend } from "model-backends";

type Env = Record<string, string | undefined>;

/** Where the app's own Claude Code sign-in folder is kept in .env. */
export const CLAUDE_FOLDER_VAR = "CLAUDE_CONFIG_DIR_FOR_APP";
/** The disconnected providers that would otherwise fall back to a sign-in outside the app. */
export const DISCONNECTED_VAR = "APP_DISCONNECTED";

/**
 * Providers that also work without anything in .env, through the copilot, claude or ant CLI's own
 * sign-in, and the variable each needs once disconnected.
 */
export const FALLS_BACK_TO_CLI: Record<string, string> = {
  claude: CLAUDE_FOLDER_VAR,
  copilot: "COPILOT_GITHUB_TOKEN",
  anthropic: "ANTHROPIC_API_KEY",
};

export function disconnectedProviders(env: Env): string[] {
  const ids = (env[DISCONNECTED_VAR] ?? "").split(",").map((id) => id.trim());
  return [...new Set(ids.filter(Boolean))];
}

/** The provider whose CLI sign-in a backend would use with nothing in .env, or null. */
function cliProvider(backend: Backend): string | null {
  if (backend.adapter === "copilot") return "copilot";
  if (backend.adapter === "claude-cli" && !backend.baseUrl) return "claude";
  if (backend.adapter === "anthropic") {
    const key = backend.apiKeyEnv;
    return !key || key === FALLS_BACK_TO_CLI.anthropic ? "anthropic" : null;
  }
  return null;
}

/**
 * Makes each disconnected provider's backends need what connect saves, so neither status nor ask
 * falls back to a CLI's own sign-in. Returns them with the ids of the backends it changed.
 */
export function requireConnection(backends: Backend[], env: Env) {
  const off = disconnectedProviders(env);
  const changed = new Set<string>();
  const required = backends.map((backend) => {
    const provider = cliProvider(backend);
    const name = provider && off.includes(provider) ? FALLS_BACK_TO_CLI[provider] : undefined;
    if (!name) return backend;
    changed.add(backend.id);
    return { ...backend, requiresEnv: [...new Set([...backend.requiresEnv, name])] };
  });
  return { backends: required, changed };
}
