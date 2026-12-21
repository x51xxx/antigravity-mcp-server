/**
 * Server-side defaults for ask-antigravity. MCP clients cannot pass a default
 * argument per tool, so an operator who wants a different default can set
 * these environment variables in the MCP server configuration.
 */

import { Logger } from "./logger.js";

function parseEnvFlag(name: string): boolean | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const value = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  Logger.warn(
    `Ignoring unrecognized value "${raw.trim()}" for ${name} (expected true/false/1/0/yes/no/on)`,
  );
  return undefined;
}

/** Whether ask-antigravity should start a detached task by default. */
export function defaultAskBackground(): boolean {
  return parseEnvFlag("AGY_MCP_DEFAULT_BACKGROUND") ?? false;
}

/** Explicit value for AGY_MCP_DEFAULT_SKIP_PERMISSIONS, when configured. */
export function envAskSkipPermissions(): boolean | undefined {
  return parseEnvFlag("AGY_MCP_DEFAULT_SKIP_PERMISSIONS");
}

/**
 * Resolve ask-antigravity's skipPermissions. An explicit argument always wins;
 * an explicit `mode` is the permission policy and turns the env default off;
 * otherwise the env default applies when configured.
 */
export function resolveAskSkipPermissions(
  explicit: boolean | undefined,
  mode?: string,
): boolean | undefined {
  if (explicit !== undefined) return explicit;
  if (mode) return undefined;
  return envAskSkipPermissions();
}
