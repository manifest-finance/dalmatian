#!/usr/bin/env bash
# Collects the Lambda bundles into infra/.build/bundles/<function>/index.mjs for OpenTofu
# (variable bundle_root). Run from the repository root after `npm run build`.
#
#   function   esbuild output
#   api        dist/lambda     (scripts/build.ts)
#   compiler   dist/compiler
#   router     dist/router
#   ingest     dist/ingest
#   status-relay dist/status-relay
#   billing-sweeper dist/billing-sweeper
#   signup-sweeper dist/signup-sweeper
#   ops-notify dist/ops-notify
#   usage-rollup dist/usage-rollup
#
# A function whose bundle does not exist yet gets a placeholder that throws on every
# invocation, so the stack can be planned and applied before every service has landed and
# a missing bundle shows up as Lambda errors (and the router/compiler error alarms), never
# as silent success. Each placeholder is reported as a GitHub Actions warning.
set -euo pipefail

out="infra/.build/bundles"
rm -rf "$out"

for fn in api compiler router ingest status-relay billing-sweeper signup-sweeper ops-notify usage-rollup; do
  case "$fn" in
    api) src="dist/lambda" ;;
    *) src="dist/$fn" ;;
  esac
  mkdir -p "$out/$fn"
  if [[ -f "$src/index.mjs" ]]; then
    cp -R "$src/." "$out/$fn/"
    echo "bundle $fn: $src"
  else
    cat >"$out/$fn/index.mjs" <<JS
// Placeholder written by infra/scripts/bundles.sh: $src/index.mjs did not exist at build time.
export const handler = async () => {
  throw new Error("lookout: the $fn bundle was not built; this is a placeholder deployment");
};
JS
    echo "::warning title=Placeholder Lambda bundle::$fn has no $src/index.mjs; deploying a placeholder that throws"
  fi
done
