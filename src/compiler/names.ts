// Names, file names and state keys.
//
// The engine requires monitor names to be unique after trim and lowercase across the whole rule set, and
// slug-derived file names can collide silently (a later file overwrites an earlier one).
// The compiler never renames to resolve either: it rejects every monitor involved.

/** Team slugs: lowercase letters, digits and single hyphens. They cannot contain ':', ' ' or '_'. */
export const TEAM_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Team IDs go into trigger arguments and state keys, so they are restricted to file-name-safe characters. */
export const TEAM_ID = /^[A-Za-z0-9_-]+$/;

/**
 * File-name slug of a monitor name, in ASCII: lowercase, every other character to '_', runs collapsed, ends trimmed.
 */
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
}

/**
 * The engine-visible monitor name. The separator ": " cannot occur in a team slug, so the team is always the
 * text before the first ": ", and names from different teams can never collide.
 */
export function engineName(teamSlug: string, name: string): string {
  return `${teamSlug}: ${name}`;
}

/** Key the engine uses for name uniqueness. */
export function nameKey(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * Base for the monitor's file and trigger names. Team slugs contain no '_' and name slugs no '-', so the first
 * '_' separates the two and bases from different teams can never collide.
 */
export function fileBase(teamSlug: string, name: string): string {
  return `${teamSlug}_${slugify(name)}`;
}

/**
 * Prefix of the monitor's stateful-check keys (window and cooldown files in the engine's data directory). Keying state by monitor name alone would collide between
 * tenants; the notify script keys every check under this prefix.
 */
export function stateKeyPrefix(teamId: string, chain: string, name: string): string {
  return `${teamId}.${chain}.${slugify(name)}`;
}
