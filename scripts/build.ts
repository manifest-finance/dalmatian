// Bundle the nine Lambdas, each into dist/<dir>/index.mjs (handler: index.handler).
// infra/scripts/bundles.sh collects them for OpenTofu
// (api from dist/lambda, the others from dist/<function>); infra/modules/lambda-function deploys
// each directory with handler index.handler.
//
//   api       src/lambda.ts            -> dist/lambda (+ guide.md, patterns.md, start.md, assets/)
//   compiler  src/compiler/lambda.ts   -> dist/compiler (+ scripts/lookout_notify.py, scripts/eoa_approval.py)
//   router    src/alerts/lambda.ts     -> dist/router
//   ingest    src/ingest/lambda.ts     -> dist/ingest
//   status-relay src/engine/relay.ts   -> dist/status-relay
//   billing-sweeper src/billing/sweeper.ts -> dist/billing-sweeper
//   signup-sweeper src/signup/sweeper.ts -> dist/signup-sweeper
//   ops-notify src/ops/notify.ts       -> dist/ops-notify
//   usage-rollup src/usage/rollup.ts   -> dist/usage-rollup
//
// The contract is already code (src/contract/spec.generated.ts). The data files sit next
// to their bundle: bundledNotifyScript() reads ./scripts/, src/mcp reads its texts and fonts.
//
//   npm run build                  # into dist/
//   npm run build -- --out <dir>   # into <dir>/ instead (test/unit/build.test.ts)
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { build } from "esbuild";

const { values } = parseArgs({ options: { out: { type: "string" } } });
const out = values.out ?? "dist";

const BUNDLES = [
  {
    fn: "api",
    entry: "src/lambda.ts",
    dir: join(out, "lambda"),
    files: [
      ["src/mcp/guide.md", "guide.md"],
      ["src/mcp/patterns.md", "patterns.md"],
      ["src/mcp/start.md", "start.md"],
      ["src/mcp/assets/Newsreader-Light.woff2", "assets/Newsreader-Light.woff2"],
      ["src/mcp/assets/Inter-Regular.woff2", "assets/Inter-Regular.woff2"],
    ],
  },
  {
    fn: "compiler",
    entry: "src/compiler/lambda.ts",
    dir: join(out, "compiler"),
    files: [
      ["src/compiler/scripts/lookout_notify.py", "scripts/lookout_notify.py"],
      ["src/compiler/scripts/eoa_approval.py", "scripts/eoa_approval.py"],
    ],
  },
  { fn: "router", entry: "src/alerts/lambda.ts", dir: join(out, "router"), files: [] as string[][] },
  { fn: "ingest", entry: "src/ingest/lambda.ts", dir: join(out, "ingest"), files: [] as string[][] },
  { fn: "status-relay", entry: "src/engine/relay.ts", dir: join(out, "status-relay"), files: [] as string[][] },
  {
    fn: "billing-sweeper",
    entry: "src/billing/sweeper.ts",
    dir: join(out, "billing-sweeper"),
    files: [] as string[][],
  },
  { fn: "signup-sweeper", entry: "src/signup/sweeper.ts", dir: join(out, "signup-sweeper"), files: [] as string[][] },
  { fn: "ops-notify", entry: "src/ops/notify.ts", dir: join(out, "ops-notify"), files: [] as string[][] },
  { fn: "usage-rollup", entry: "src/usage/rollup.ts", dir: join(out, "usage-rollup"), files: [] as string[][] },
];

for (const b of BUNDLES) {
  rmSync(b.dir, { recursive: true, force: true });
  await build({
    entryPoints: [b.entry],
    outfile: join(b.dir, "index.mjs"),
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    // The AWS SDK is bundled, not taken from the runtime, so the deployed Lambda
    // runs the versions the tests ran against.
    banner: {
      // Some bundled CommonJS dependencies call require(); ESM has no require.
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
    legalComments: "none",
    logLevel: "warning",
  });
  for (const [from, to] of b.files) {
    mkdirSync(dirname(join(b.dir, to)), { recursive: true });
    copyFileSync(from, join(b.dir, to));
  }
  console.log(`built ${join(b.dir, "index.mjs")} (${b.fn})`);
}
