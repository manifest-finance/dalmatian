// Local entry point: `npm start`. Serves the production app over node:http.
// With LOOKOUT_STORE=memory (the default here) it provisions one team, named by
// LOOKOUT_LOCAL_TEAM (default "acme"), with the static token's user as member,
// because no endpoint creates a shared team. Set LOOKOUT_STORE=dynamodb to use tables.
import { buildApp, buildStores, loadConfig } from "./config.js";
import { createHttpServer, listen } from "./http.js";
import { userPrincipal } from "./auth/verifier.js";

const port = Number(process.env.PORT ?? 48611);
const host = process.env.HOST ?? "127.0.0.1";
// Local only: the issuer defaults to the loopback URL served here. Deployed
// configuration must set LOOKOUT_OAUTH_ISSUER; loadConfig refuses to start without it.
const env: Record<string, string | undefined> = {
  LOOKOUT_STORE: "memory",
  LOOKOUT_OAUTH_ISSUER: `http://${host.includes(":") ? `[${host}]` : host}:${port}`,
  ...process.env,
};
const config = loadConfig(env, { allowLoopbackIssuer: true });
const stores = buildStores(config);

if (config.store.kind === "memory" && config.staticToken) {
  const admin = stores.teams;
  const slug = env.LOOKOUT_LOCAL_TEAM ?? "acme";
  await admin.putTeam({ slug, name: slug, plan: "local", limit: 10 });
  await admin.addMember(slug, userPrincipal(config.staticToken.user.id));
}

const { url } = await listen(createHttpServer(buildApp(config, stores)), port, host);
console.log(JSON.stringify({ level: "info", msg: "listening", url, store: config.store.kind }));
