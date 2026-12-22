// Usage attribution labels. The dalmatian CLI sends Dalmatian-Client, Dalmatian-Command and
// Dalmatian-Skill on every call (api/openapi.yaml); the MCP server attributes its tool calls in process. Headers are
// caller-supplied, so they are labels, not facts: a value outside these allowlists becomes `other`, a missing one
// `unknown` or `none`, and nothing a caller types reaches a log line or a metric except through this file.

/** The dalmatian CLI's commands, with their subcommands (lookout-skills cli/src/main.ts and cli/src/usage.ts). */
export const CLI_COMMANDS: ReadonlySet<string> = new Set([
  "login",
  "signup",
  "claim",
  "logout",
  "whoami",
  "team",
  "team create",
  "team join",
  "team invite",
  "pull",
  "plan",
  "apply",
  "status",
  "alerts",
  "schema",
  "channel",
  "channel list",
  "channel add",
  "channel remove",
  "token",
  "token list",
  "token issue",
  "token revoke",
  "plans",
  "upgrade",
  "upgrade status",
  "billing",
  "billing status",
  "feedback",
]);

/** The lookout-skills agent skills, which set DALMATIAN_SKILL on the commands they run. */
export const SKILLS: ReadonlySet<string> = new Set([
  "dalmatian-feedback",
  "dalmatian-get-started",
  "dalmatian-monitor",
  "dalmatian-setup",
  "dalmatian-tune",
  "dalmatian-upgrade",
]);

/** The MCP server's tools (src/mcp/server.ts). */
export const MCP_TOOLS: ReadonlySet<string> = new Set([
  "get_guide",
  "get_status",
  "connect_channel",
  "plan_change",
  "apply_change",
  "send_feedback",
  "record_gap",
]);

/**
 * The dalmatian CLI releases counted by version (lookout-skills cli/package.json). A well-formed version outside this set
 * is counted as `cli/other`, so callers cannot mint metric dimensions; add a release here when it ships.
 */
export const CLI_VERSIONS: ReadonlySet<string> = new Set(["0.1"]);

export interface UsageLabels {
  /** `cli/<major>.<minor>` from CLI_VERSIONS, `cli/other`, `mcp`, `other` or `unknown`. */
  client: string;
  /** An allowlisted command or MCP tool, `other`, or `none`. */
  command: string;
  /** An allowlisted skill, `other`, or `none`. */
  skill: string;
}

const CLI_VERSION = /^cli\/(\d{1,4})\.(\d{1,4})\.\d{1,6}(?:[-+][0-9A-Za-z.+-]{0,40})?$/;

const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

function pick(value: string | undefined, allowed: ReadonlySet<string>): string {
  if (value === undefined || value === "") {
    return "none";
  } else if (allowed.has(value)) {
    return value;
  } else {
    return "other";
  }
}

/**
 * The labels for one request. `inProcess` is true only for a call the MCP server makes through appAs: that is the only
 * way a request is attributed to `mcp`, so an HTTP caller cannot claim it.
 */
export function usageLabels(headers: Record<string, string | string[] | undefined>, inProcess: boolean): UsageLabels {
  // A CLI from before the rename to Dalmatian (0.6.0 and older) sends Lookout-* headers and lookout-* skill names.
  const client = one(headers["dalmatian-client"] ?? headers["lookout-client"]);
  const command = one(headers["dalmatian-command"] ?? headers["lookout-command"]);
  const skill = one(headers["dalmatian-skill"] ?? headers["lookout-skill"])?.replace(/^lookout-/, "dalmatian-");
  if (inProcess) {
    return { client: "mcp", command: pick(command, MCP_TOOLS), skill: "none" };
  } else if (client === undefined || client === "") {
    return { client: "unknown", command: pick(command, CLI_COMMANDS), skill: pick(skill, SKILLS) };
  } else {
    const v = CLI_VERSION.exec(client);
    let label: string;
    if (!v) {
      label = "other";
    } else if (CLI_VERSIONS.has(`${Number(v[1])}.${Number(v[2])}`)) {
      label = `cli/${Number(v[1])}.${Number(v[2])}`;
    } else {
      label = "cli/other";
    }
    return {
      client: label,
      command: pick(command, CLI_COMMANDS),
      skill: pick(skill, SKILLS),
    };
  }
}

/** `2xx` .. `5xx`. */
export const statusClass = (status: number): string => `${Math.floor(status / 100)}xx`;

/** The caller's kind, never its id. */
export type Principal = "user" | "team-token" | "mcp";
