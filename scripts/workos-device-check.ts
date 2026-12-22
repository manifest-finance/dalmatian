// Live end-to-end check of identity against a WorkOS environment:
//
//   npm run check:workos                      # config/workos.env (copy config/workos.env.example), browser sign-in
//   npm run check:workos -- --env <file>      # another WorkOS environment
//   npm run check:workos -- --org org_123     # also refresh into an organization
//   npm run check:workos -- --env <file> --api https://api.example.com \
//     --org org_123 --team e2e --tokens       # against the deployed API
//
// By default it serves this API in-process from the given env file. With --api it
// serves nothing and targets that deployed API instead. Either way it reads the
// discovery document from the API (as the CLI does), requires its issuer to be the
// API URL and its OAuth endpoints to be the ones the env file selects, runs the
// RFC 8628 device flow against them, and calls GET /v1/me with the access token,
// so the token passes through the real JwtVerifier and its remote JWKS.
//
// --org refreshes the session into that organization. In-process, the check then
// provisions a team listing "org:<id>" and expects it returned; against a deployed
// API, --team names a team provisioned out of band that the identity must belong
// to. --tokens issues a team token on that team, uses it, checks it is refused on
// the token routes, revokes it and checks the revoked token is refused.
//
// LOOKOUT_CHECK_REFRESH_TOKEN reuses an existing session instead of the browser
// step. Tokens come only from the device flow or that variable. The browser step
// prints the env file's LOOKOUT_CHECK_VERIFICATION_URI and the user code. Nothing a
// server returns is printed as received (scripts/lib/workos-check.ts); failures
// print a fixed message and exit 1.
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { buildApp, loadConfig } from "../src/config.js";
import { createHttpServer, listen, type Handler } from "../src/http.js";
import { orgPrincipal } from "../src/auth/verifier.js";
import { MemoryStores } from "../src/store/memory.js";
import {
  apiBase,
  CheckError,
  checkIdentity,
  clientIdFromEnv,
  deviceSignIn,
  expectedEndpoints,
  readDiscovery,
  refresh,
  verificationUriFromEnv,
} from "./lib/workos-check.js";

const IN_PROCESS_TEAM = "workos-check";
const log = (msg: string, extra: object = {}) => console.log(JSON.stringify({ msg, ...extra }));

function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

async function main(): Promise<void> {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        env: { type: "string", default: "config/workos.env" },
        org: { type: "string" },
        api: { type: "string" },
        team: { type: "string" },
        tokens: { type: "boolean", default: false },
      },
    }));
  } catch {
    throw new CheckError("unrecognised arguments; see the header of scripts/workos-device-check.ts");
  }
  let fileEnv: Record<string, string>;
  try {
    fileEnv = parseEnvFile(readFileSync(values.env!, "utf8"));
  } catch {
    throw new CheckError("cannot read the --env file");
  }
  const endpoints = expectedEndpoints(fileEnv);
  const clientId = clientIdFromEnv(fileEnv);
  const verificationUri = verificationUriFromEnv(fileEnv);

  let url: string;
  let team: string | undefined;
  let close = async () => {};
  // An explicit --api, even an empty one, selects the deployed mode; apiBase refuses an empty URL.
  if (values.api !== undefined) {
    url = apiBase(values.api);
    team = values.team;
    if (values.tokens && !team) throw new CheckError("--tokens against a deployed API needs --team <slug>");
    log("target", { mode: "deployed", api: url });
  } else {
    if (values.team !== undefined) {
      throw new CheckError("--team applies only with --api; in-process, --org provisions the team");
    }
    if (values.tokens && !values.org) throw new CheckError("--tokens in-process needs --org <org_id>");
    // Listen first, so the in-process API's issuer is the loopback URL it is served at.
    let handler: Handler = async () => ({ status: 503, headers: {}, body: "" });
    const listening = await listen(
      createHttpServer((req) => handler(req)),
      0,
    );
    url = listening.url;
    close = listening.close;
    let config;
    try {
      config = loadConfig(
        {
          LOOKOUT_SECRET_KEY: randomBytes(32).toString("base64"),
          ...fileEnv,
          LOOKOUT_STORE: "memory",
          LOOKOUT_OAUTH_ISSUER: url,
        },
        { allowLoopbackIssuer: true },
      );
    } catch {
      await close();
      throw new CheckError("the --env file does not configure the API");
    }
    const stores = new MemoryStores();
    handler = buildApp(config, stores);
    if (values.org) {
      await stores.teams.putTeam({ slug: IN_PROCESS_TEAM, name: IN_PROCESS_TEAM, plan: "check", limit: 1 });
      await stores.teams.addMember(IN_PROCESS_TEAM, orgPrincipal(values.org));
      team = IN_PROCESS_TEAM;
    }
    log("target", { mode: "in-process", api: url });
  }

  try {
    await readDiscovery(url, endpoints);
    log("discovery", { issuer: url, ...endpoints });

    const saved = process.env.LOOKOUT_CHECK_REFRESH_TOKEN;
    let tokens: { access_token?: string; refresh_token?: string } = saved
      ? { refresh_token: saved }
      : await deviceSignIn({ endpoints, clientId, verificationUri, log });
    if (values.org || !tokens.access_token) {
      if (!tokens.refresh_token) throw new CheckError("refresh: the session has no refresh token");
      tokens = await refresh(endpoints, clientId, tokens.refresh_token, values.org);
    }

    await checkIdentity({ api: url, accessToken: tokens.access_token!, team, tokens: values.tokens, log });
    log("ok");
  } finally {
    await close();
  }
}

try {
  await main();
} catch (e) {
  console.error(
    JSON.stringify({ msg: "check failed", reason: e instanceof CheckError ? e.message : "unexpected error" }),
  );
  process.exitCode = 1;
}
