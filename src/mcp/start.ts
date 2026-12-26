// The page an agent is told to read first: "Read <publicUrl>/start.md and follow it to set me up
// with Dalmatian." It is public and carries no secret, as are /llms.txt and the redirects /get-started.md and /auth.md. start.md sits beside this module in source
// and beside the bundle when deployed (scripts/build.ts).
import { readFileSync } from "node:fs";
import type { ApiResponse } from "../app.js";
import type { McpConfig } from "./front.js";
import { CONNECTOR_NAME } from "./name.js";
import { API_SOURCE, ENGINE_SOURCE } from "./source.js";

const llms = (url: string) => `# Dalmatian

> Contract monitoring that a coding agent sets up. Dalmatian watches smart contracts on chain and sends alerts to a team's channels. It only alerts: it never signs a transaction or changes a contract.

To set a person up with Dalmatian, read ${url}/start.md and follow it.

## Docs

- [Set up Dalmatian](${url}/start.md): the steps an agent follows to install Dalmatian, sign the person in and propose monitors
- [Add Dalmatian to Claude](${url}/connect): for a chat with no shell; the MCP endpoint is ${url}/mcp

## API

- [Index](${url}/): what this API offers, as JSON
- [OpenAPI](${url}/openapi.json): the API's OpenAPI 3.1 description
- [Plans](${url}/plans): plans, prices and limits as JSON, and how an agent starts an upgrade that a person pays for

## Source code

- [Engine](${ENGINE_SOURCE}): watches the chain; a modified OpenZeppelin Monitor, AGPL-3.0
- [API](${API_SOURCE}): PolyForm Shield 1.0.0
`;

const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

/** The llms.txt convention's entry point for agents: it names the start page. */
export function llmsPage(config: Pick<McpConfig, "publicUrl">): ApiResponse {
  return {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8", ...HEADERS },
    body: llms(config.publicUrl),
  };
}

/** The marketing page links /get-started.md; there is one start page, so that name redirects to it. */
export function movedToStart(config: Pick<McpConfig, "publicUrl">): ApiResponse {
  return { status: 301, headers: { location: `${config.publicUrl}/start.md`, ...HEADERS }, body: "" };
}

/** The guide to accounts and tokens, which the website publishes. */
export const AUTH_GUIDE = "https://usedalmatian.com/auth.md";

/** An agent that has only this host's address looks for the guide here too. There is one copy, on the website. */
export function authGuide(): ApiResponse {
  return { status: 301, headers: { location: AUTH_GUIDE, ...HEADERS }, body: "" };
}

/** Throws when start.md cannot be read; the front logs that and answers its JSON error. */
export function startPage(config: Pick<McpConfig, "publicUrl" | "authkitDomain">): ApiResponse {
  // Functions, so a "$" in a configured value is not read as a replacement pattern.
  const body = readFileSync(new URL("./start.md", import.meta.url), "utf8")
    .replaceAll("{{url}}", () => config.publicUrl)
    .replaceAll("{{connector_name}}", CONNECTOR_NAME)
    .replaceAll("{{sign_in_url}}", () => config.authkitDomain);
  return {
    status: 200,
    headers: { "content-type": "text/markdown; charset=utf-8", ...HEADERS },
    body,
  };
}
