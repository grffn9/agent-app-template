import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Written into a Claude Code sign-in folder that connect made or found empty. */
export const CLAUDE_FOLDER_MARKER = ".agent-app-folder.json";
/** The sign-in folder when CLAUDE_CONFIG_DIR_FOR_APP isn't set, inside the app's root. */
export const DEFAULT_CLAUDE_FOLDER = path.join("data", "claude");

/**
 * Files Claude Code writes by itself when it signs in and starts, with / between folders. Anything
 * a person could have written or want back (settings.json, CLAUDE.md, projects/) is left out on
 * purpose: a folder holding a file that isn't listed here is kept, not deleted.
 */
const SIGN_IN_FILES = [
  /^\.credentials\.json$/,
  /^\.claude\.json(\.backup(\.\d+)?)?$/,
  /^backups\/\.claude\.json\.(backup|corrupted)\.\d+$/,
  /^cache\/changelog\.md$/,
  /^statsig\/statsig\.[^/]+$/,
  /^telemetry\/1p_failed_events\.[^/]+\.json$/,
  /^(mcp-needs-auth-cache|policy-limits|remote-settings|stats-cache)\.json$/,
];

/** What the marker says: which app made which folder, so a copied marker claims nothing. */
function markerText(folder: string, root: string): string {
  return `${JSON.stringify({ app: realpathSync(root), folder: realpathSync(folder) })}\n`;
}

/** Marks an existing folder as made by the app in `root`, unless it is a link or holds anything. */
export function markClaudeFolder(folder: string, root: string): void {
  if (!lstatSync(folder).isDirectory() || readdirSync(folder).length) return;
  writeFileSync(path.join(folder, CLAUDE_FOLDER_MARKER), markerText(folder, root), { flag: "wx" });
}

/** Whether everything under a folder is the marker or a file Claude Code's sign-in writes. */
function holdsOnlySignIn(folder: string, inside = ""): boolean {
  return readdirSync(path.join(folder, inside), { withFileTypes: true }).every((entry) => {
    const name = inside ? `${inside}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return holdsOnlySignIn(folder, name);
    if (!entry.isFile()) return false;
    return name === CLAUDE_FOLDER_MARKER || SIGN_IN_FILES.some((pattern) => pattern.test(name));
  });
}

/**
 * Whether the app in `root` may delete a Claude Code sign-in folder: its default folder, or one
 * it marked that holds nothing but the sign-in. Any doubt, such as a link, means no.
 */
export function canDeleteClaudeFolder(folder: string, root: string): boolean {
  try {
    if (!lstatSync(folder).isDirectory()) return false;
    if (realpathSync(folder) === path.join(realpathSync(root), DEFAULT_CLAUDE_FOLDER)) return true;
    const marker = path.join(folder, CLAUDE_FOLDER_MARKER);
    return (
      lstatSync(marker).isFile() &&
      readFileSync(marker, "utf8") === markerText(folder, root) &&
      holdsOnlySignIn(folder)
    );
  } catch {
    return false;
  }
}
