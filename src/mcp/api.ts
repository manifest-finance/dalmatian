// The control plane's own routes, called in process as a person already verified. The tools
// go through them so that membership, validation, quota and plan checks stay in one place.
import { AsyncLocalStorage } from "node:async_hooks";
import type { AppAs } from "../app.js";
import type { Identity } from "../auth/verifier.js";
import { ApiError } from "../errors.js";

export interface ApiCall {
  query?: Record<string, string>;
  body?: unknown;
  ifMatch?: number;
}

/** Resolves with the parsed body; a refusal throws ApiError with the route's code, message and details. */
export type Api = (method: string, path: string, o?: ApiCall) => Promise<any>;

/**
 * The MCP tool being run, so the routes it calls are attributed to it: the server runs each tool
 * inside withTool, and apiFor sends the name as Dalmatian-Command. The app counts it only from appAs (usage/labels.ts).
 */
const currentTool = new AsyncLocalStorage<string>();
export const withTool = <T>(tool: string, call: () => Promise<T>): Promise<T> => currentTool.run(tool, call);

export function apiFor(appAs: AppAs, identity: Identity): Api {
  const app = appAs(identity);
  return async (method, path, o = {}) => {
    const res = await app({
      method,
      path,
      query: new URLSearchParams(o.query),
      headers: {
        ...(o.ifMatch === undefined ? {} : { "if-match": String(o.ifMatch) }),
        ...(currentTool.getStore() === undefined ? {} : { "dalmatian-command": currentTool.getStore() }),
      },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    });
    const body = res.body ? JSON.parse(res.body) : undefined;
    if (res.status >= 300) throw new ApiError(body.error.code, body.error.message, body.error.details);
    return body;
  };
}
