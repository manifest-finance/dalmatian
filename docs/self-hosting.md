# Self-hosting

How to run the service in your own AWS account. This is not a supported product, and the steps have only been
used in the maintainers' own setup, so read each plan before you apply it. The [licence](../LICENSE) applies: you
may not use the software to provide a product that competes with it.

Resources keep the project's earlier name, Lookout: `lookout-<env>-*`, where `<env>` is `staging` or `prod`.

## Why the live environment is called "staging"

**In this project `staging` is the one live environment, not a test copy.** The hosted service at
`https://api.usedalmatian.com` runs in it. It was the first environment built, and it kept its name when it went
live, because the name is part of every table, queue, key and role: renaming it would mean replacing them all.

For your own copy, `staging` and `prod` are only labels. Use one, and treat it as live whichever you choose. Two
defaults differ:

- `infra/account` sets up `staging` only. [Step 4](#steps) says how to add `prod`.
- Stripe starts in test mode for `staging` and in live mode for `prod` ([Stripe mode](#stripe-mode)).

## What you need

- An AWS account that holds nothing else, and administrator access to it. The deploy roles assume that every role
  under `/lookout-<env>-workload/` was created by this configuration.
- [OpenTofu](https://opentofu.org) 1.11 or later, Node 22 and the AWS CLI.
- A sign-in provider: [WorkOS](#sign-in), or any issuer of JWTs that supports the OAuth device flow.
- An Ethereum mainnet RPC URL.
- An engine image, built from the engine's own repository: https://github.com/manifest-finance/dalmatian-engine. [`infra/engine/`](../infra/engine/README.md)
  says what it must do and which configuration goes into the image.
- Stripe, only if you want to charge.

## Steps

1. **State.** Create a KMS key with rotation on, and an S3 bucket encrypted with it: versioned, all public access
   blocked, and a bucket policy that denies requests without TLS. The state holds no plain secrets except the
   Stripe webhook secret, if you use Stripe, but it maps the whole account, so keep it private.

   ```sh
   REGION=<region>
   export AWS_REGION="$REGION"
   ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
   BUCKET="lookout-tfstate-$ACCOUNT-$REGION"

   KEY_ARN=$(aws kms create-key --description "Lookout OpenTofu state" --query KeyMetadata.Arn --output text)
   aws kms enable-key-rotation --key-id "$KEY_ARN"
   aws kms create-alias --alias-name alias/lookout-tfstate --target-key-id "$KEY_ARN"

   # In us-east-1, leave out --create-bucket-configuration.
   aws s3api create-bucket --bucket "$BUCKET" --create-bucket-configuration "LocationConstraint=$REGION"
   aws s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration \
     BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
   aws s3api put-bucket-versioning --bucket "$BUCKET" --versioning-configuration Status=Enabled
   aws s3api put-bucket-encryption --bucket "$BUCKET" --server-side-encryption-configuration \
     '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"aws:kms","KMSMasterKeyID":"'"$KEY_ARN"'"},"BucketKeyEnabled":true}]}'
   aws s3api put-bucket-policy --bucket "$BUCKET" --policy \
     '{"Version":"2012-10-17","Statement":[{"Sid":"DenyInsecureTransport","Effect":"Deny","Principal":"*","Action":"s3:*","Resource":["arn:aws:s3:::'"$BUCKET"'","arn:aws:s3:::'"$BUCKET"'/*"],"Condition":{"Bool":{"aws:SecureTransport":"false"}}}]}'
   ```

   Later steps use `ACCOUNT`, `REGION`, `BUCKET` and `KEY_ARN`, so run them in the same shell.

2. **GitHub identity provider.** `infra/account` looks up an IAM OIDC provider for
   `https://token.actions.githubusercontent.com` with the audience `sts.amazonaws.com`, so create it even if you
   deploy by hand. An account can hold only one for this address, so skip this if it already has it.

   ```sh
   aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com \
     --client-id-list sts.amazonaws.com
   ```

3. **GitHub environments.** In your repository, create an environment named `<env>` whose deployment branch policy
   allows only `main`, before the next step creates a role that trusts it. GitHub creates a missing environment
   without protection when a job names it, so a role that trusts one that does not exist trusts every branch.
4. **Settings.** Fill in `infra/account/terraform.tfvars` and `infra/environments/<env>/terraform.tfvars`. Set
   `github_repository` and `github_subject_prefix`: the prefix is what
   `gh api repos/<owner>/<name>/actions/oidc/customization/sub` reports. The defaults name a repository that is not
   yours, and roles with a wrong prefix cannot be assumed.

   `environments` in `infra/account/terraform.tfvars` lists only `staging`. To run `prod`, first do step 3 for it, then
   add `prod = { pull_request_plans = false }` there. Remove `staging` only if you never applied it: taking an
   environment out destroys its roles, keys and parameters.

5. **The account root**, as an administrator. It creates the deploy role, the permissions boundary, the KMS keys
   and the parameters:

   ```sh
   cd infra/account
   tofu init -backend-config="bucket=$BUCKET" -backend-config="key=lookout-api/account.tfstate" \
     -backend-config="region=$REGION" -backend-config="kms_key_id=$KEY_ARN"
   tofu plan -out=account.tfplan -var="aws_account_id=$ACCOUNT" -var="aws_region=$REGION" \
     -var="tfstate_bucket=$BUCKET" -var="tfstate_kms_key_arn=$KEY_ARN"
   tofu apply account.tfplan
   ```

   Delete the saved plan afterwards. With Stripe on, it holds the webhook secret.

6. **The stack**, from the repository root:

   ```sh
   npm ci && npm run build && bash infra/scripts/bundles.sh
   cd infra
   tofu init -backend-config="bucket=$BUCKET" -backend-config="key=lookout-api/<env>.tfstate" \
     -backend-config="region=$REGION" -backend-config="kms_key_id=$KEY_ARN"
   tofu plan -out=tfplan -var-file=environments/<env>/terraform.tfvars \
     -var="aws_account_id=$ACCOUNT" -var="aws_region=$REGION"
   tofu apply tfplan
   ```

7. **Let the engine post alerts.** Put the output `control_api_id` in `alert_api_ids` in
   `infra/account/terraform.tfvars` and repeat step 5.
8. **Engine RPC URL.** See [parameters](#parameters).
9. **Engine.** Build an image from https://github.com/manifest-finance/dalmatian-engine with `infra/engine/boot-config/` as `/app/config`. Push it to the ECR repository in the output `engine_ecr_repository_url`, set
   `engine_image_ref` to its tag or digest and repeat step 6.
10. **Function index.** Run `npm run index-functions -- --table lookout-<env>-teams --region $REGION` once. On a new
    table it only writes a marker; until then plan and apply refuse monitors that watch functions.

To deploy from GitHub Actions instead, write a workflow that assumes the output `deploy_role_arns` from the `<env>`
environment and runs step 6. This repository has no such workflow, so that it stays safe for outside pull requests.
Keep yours out of any workflow that runs for pull requests from forks.

## Parameters

`infra/account` creates each of these, except the WorkOS key, as an SSM SecureString under
`alias/lookout-<env>-parameters`, and does not manage the value of the ones you set by hand. The key policy refuses the
deploy role.

| Parameter                                  | Value                                                                                   |
| ------------------------------------------ | --------------------------------------------------------------------------------------- |
| `/lookout-<env>/api/secret-key`            | The API's data key. Generated; leave it alone                                           |
| `/lookout-<env>/engine/rpc-url`            | The Ethereum RPC URL. Set by hand; read when the engine starts                          |
| `/lookout-<env>/ops/discord-webhook`       | Optional. A Discord webhook for alarms, set by hand                                     |
| `/lookout-<env>/api/stripe-api-key`        | With Stripe: the API's restricted key, set by hand                                      |
| `/lookout-<env>/api/stripe-webhook-secret` | With Stripe: the endpoint's signing secret, written by OpenTofu                         |
| `/lookout-<env>/api/workos-api-key`        | With WorkOS: the API key for [account deletion](#account-deletion). You create this one |

Set one without leaving the value in your shell history, and always name the key, or SSM may re-encrypt the value
under the account's default key, which the service cannot read:

```sh
read -rs VALUE
aws ssm put-parameter --overwrite --type SecureString --key-id alias/lookout-<env>-parameters \
  --name /lookout-<env>/engine/rpc-url --value "$VALUE" > /dev/null
unset VALUE
```

After you write the ops webhook, set `ops_discord_enabled = true` and apply the stack.

## Sign-in

With WorkOS, set `auth.workos_client_id`; everything else is derived from it. With another issuer, set the other
fields of `auth` in `infra/variables.tf`. Changing the client id later gives every person a new user id, so they
lose access to their teams until a member adds them again.

For the MCP endpoint, set `mcp_authkit_domain` and, in WorkOS:

1. Under **Connect > Configuration**, turn on Client ID Metadata Document and Dynamic Client Registration.
2. Add the resource indicator `<public API URL>/mcp`. Without it every MCP sign-in ends in a 401.
3. Add the redirect URI `<public API URL>/connect/callback`.

Repeat 2 and 3 when the public API URL changes.

With the MCP endpoint on, `GET /` links `/start.md` and `/auth.md`. Both are written for the hosted service, and the second
redirects to its website. For your own agents, change `src/mcp/start.md` and `AUTH_GUIDE` in `src/mcp/start.ts`.

Sign-up without an account (`max_unclaimed_teams` above 0) lets an agent open a team that a person claims within 14
days. Claiming needs WorkOS sign-up open to any email address.

`npm run check:workos` checks a sign-in environment end to end; [configuration.md](configuration.md#identity-environments) describes it.

### Account deletion

`DELETE /v1/me` closes a person's account and deletes their WorkOS user last, so it needs a WorkOS API key. Without one it
answers `503` and deletes nothing. Every other route works without it.

1. In the WorkOS dashboard, create an API key in the environment people sign in to. It can delete users, so keep it only in
   the parameter.
2. Check it by asking for your own user. `200` is right, `404` means the key is for another environment, and `401` that the
   key is wrong.

   ```sh
   read -rs KEY
   printf 'header = "Authorization: Bearer %s"' "$KEY" |
     curl -s -o /dev/null -w '%{http_code}\n' -K - https://api.workos.com/user_management/users/<your user id>
   unset KEY
   ```

3. Write it to `/lookout-<env>/api/workos-api-key` with the command in [Parameters](#parameters). The API reads it for each
   deletion, so setting or replacing it needs no deploy and no restart.
4. If it replaces another key, revoke the old one in WorkOS.

If the API's log says `account deletion: WorkOS has no such user`, the key is for another environment or the user was
already deleted in WorkOS. Nothing was deleted. Do not delete users in the WorkOS dashboard to close an account: their
data stays, and they can no longer sign in to delete it.

With another issuer, the route needs no key: it deletes the person's data and leaves the user at your provider to you. The
exception is an issuer whose user ids look like WorkOS's (`user_` and then only letters and digits), where it answers `503`.

## Stripe

Leave `billing_return_url` unset to run without billing. `infra/account` manages Stripe for `staging` only: it
refuses `prod` in `stripe_environments`, because the two would share one catalogue.

Create two **restricted** keys in the Stripe Dashboard, never the account's secret key:

| Key      | Permissions                                                                                          |
| -------- | ---------------------------------------------------------------------------------------------------- |
| OpenTofu | Write: Products, Prices, Webhook Endpoints, Customer portal, Files                                   |
| API      | Write: Checkout Sessions, Customers, Customer portal, Subscriptions, Refunds. Read: Prices, Invoices |

Then:

1. Set your plans in `stripe_plans`, and the same limits and prices in `src/domain/plans.ts`, which the API enforces and
   shows at `/plans`. Add the environment to `stripe_environments` in
   `infra/account/terraform.tfvars`. The product image is `docs/assets/dalmatian-icon-512.png`; replace it with
   your own.
2. Apply the account root with the OpenTofu key in the ephemeral variable `stripe_api_keys`, for example
   `TF_VAR_stripe_api_keys='{"<env>":"rk_test_..."}'`. Every later apply of that root needs it too.
3. Write the API key to `/lookout-<env>/api/stripe-api-key`.
4. In the Stripe Dashboard, set subscriptions to cancel after the last failed payment retry.
5. Set `stripe_mode` and `billing_return_url` for the environment and apply the stack. This turns checkout on.

`checkout_paused = true` stops new checkouts and leaves the billing portal and webhook working. Removing
`billing_return_url` also breaks the portal, so prefer the first.

Keep billing on for deletions too. The first upgrade a team starts gives it a Stripe customer. From then on, deleting the
team, or closing the account of its only member, asks Stripe which subscriptions have not ended, even if all ended long
ago. Without `billing_return_url`, or without an API key that works, it answers `503` and deletes nothing. To stop selling
plans, set `checkout_paused = true` and keep both. Teams that never started an upgrade are not affected.

### Stripe mode

`stripe_modes` in `infra/account/terraform.tfvars` and `stripe_mode` in the environment's settings must agree. Keys
and webhook events of the other mode are refused. Test and live share no objects, and `infra/account` records the
mode its objects were created in and refuses a plan that flips it in place.

#### Switching an environment to live mode

1. Remove `billing_return_url` and apply the stack. Wait 90 minutes for open checkouts to expire, cancel every
   subscription in the old mode, and check that the webhook deliveries succeeded. Until step 4 is done, deleting a team
   that has a Stripe customer answers `503`.
2. Remove the environment from `stripe_environments` and apply the account root with the **old** mode's key. Check
   that `tofu state list` shows no Stripe object for it except `module.stripe_mode`. If Stripe refuses to
   deactivate its default portal configuration, take that one object out of state.
3. Set the new mode in `stripe_modes`, list the environment in `stripe_mode_transitions`, and apply with
   `-replace='module.stripe_mode.terraform_data.recorded["<env>"]'`. The plan must replace that record and nothing
   else.
4. Delete each team's billing item (`pk` = `BILLING#<team>`, `sk` = `STRIPE`) from the teams table. It holds a
   customer id that does not exist in the new mode.
5. Set `stripe_mode` for the environment and apply the stack. This replaces every running function, so none keeps an
   old key.
6. Put the environment back in `stripe_environments`, empty `stripe_mode_transitions`, apply with the **new** mode's
   key and write the new API key.
7. Check that a test event is answered `200`, then set `billing_return_url` again.

### Rotating the webhook secret

Stripe shows the secret only when an endpoint is created, so rotating it replaces the endpoint. Apply the account
root with `-replace='stripe_webhook_endpoint.api["<env>"]'`. Expect three replacements: the endpoint, a 35-second
sleep and the parameter. Stop if the parameter would be updated in place, because that can move it to the wrong key.

Events sent during the rotation can be lost, and running functions keep the old secret until they restart. Rotate
when no checkout is in progress, restart the API functions, and process any events the new endpoint did not receive.

### Failed webhook deliveries

The alarm `lookout-<env>-stripe-webhook-failed` means the API answered `500` to a Stripe event and Stripe will send it
again: for up to three days in live mode, but only three times over a few hours in a sandbox. Stripe can disable an
endpoint that keeps failing.

1. Find the cause in `/aws/lambda/lookout-<env>-api`. The line `stripe webhook failed; stripe will retry` has the kind of
   failure; a Stripe error adds its status, type, code and request id. The line
   `stripe webhook: signing secret unavailable` means the API could not read the parameter with the endpoint's secret.
   Its `detail` says why; usually the parameter does not exist yet.
2. Fix it. A `403` from Stripe is a permission missing from the API's restricted key.
3. If Stripe still has retries left, the next one then succeeds. To send an event again yourself, use **Resend** on it
   in the Stripe Dashboard (up to 15 days after it was created), or
   `stripe events resend <event_id> --webhook-endpoint=<endpoint_id>` (up to 30 days). In live mode, add `--live`.

### A price that differs from Stripe

`GET /plans` shows everyone the price in `src/domain/plans.ts` and never asks Stripe. The alarm
`lookout-<env>-billing-price-mismatch` means that in two of the last three hours Stripe charged another price, had no active
price for the plan, or could not be asked. The billing sweeper compares the two every hour, and the API does too when
it lists the plans for a signed-in caller or starts an upgrade. Checkout keeps working and shows the person Stripe's
price before they pay, and the sweeper's refunds and cancels do not depend on the comparison. `pricesCompared` in the
sweeper's `billing cleanup sweep` log line says how many plans that run compared.

Look in `/aws/lambda/lookout-<env>-billing-sweeper` and `/aws/lambda/lookout-<env>-api` for the line's `msg`:

- `plan price in Stripe is not the one GET /plans states`: `stated` is ours and `stripe` is Stripe's, or `null` when there is no
  active price, and then nobody can upgrade. Correct the wrong one: `src/domain/plans.ts` and a deploy, or
  `stripe_plans` and an apply of `infra/account`. During a price change the alarm is expected until both are done.
- `plan price check failed`: the sweeper could not read the price. `kind` says why: `StripeError 401` or `403` is the
  key or its permissions, `StripeError 0`, `429` or `5xx` is Stripe or the network, and another name comes from reading
  the key from SSM.

### Duplicate cleanup

When a second paid subscription reaches a team that already has one, the service cancels it and refunds its first
payment. The webhook does this, and an hourly sweeper retries what is left open. Three alarms watch it:

- **`lookout-<env>-billing-cleanup-overdue`**: a cleanup has been open for more than 24 hours. Find the log lines
  with `msg` `billing cleanup open past 24 hours` in `/aws/lambda/lookout-<env>-billing-sweeper`. They name the
  subscription, what is done and the last error. A repeated `500` or network error usually clears by itself. A `4xx`
  does not: finish the refund yourself.
- **`lookout-<env>-billing-cleanup-needs-operator`**: three refunds failed, so the service has stopped trying. Refund
  the customer another way.
- **`lookout-<env>-billing-sweeper-errors`**: a run failed. The log line names the subscription and the cause, often
  a missing key permission.

A refund you make by hand must carry the metadata `cleanup` = the subscription's id, or the sweeper does not count
it and refunds again. The exception is `needs-operator`: create no refund with that metadata there. Never edit a
cleanup row in DynamoDB.

## A monitor left out of the rules

Two alarms watch for a stored monitor that is not in the rules the engine runs, so it sends no alerts. All other monitors
keep running.

- **`lookout-<env>-monitors-excluded`**: the compiler cannot use the monitor. Apply refuses such a monitor, so this is a
  fault in the service, not something a customer did. Act on it at once: a release can affect many customers.
- **`lookout-<env>-monitors-engine-rejected`**: apply accepted the monitor and the engine then refused it, because the
  engine checks more than apply does. Only that monitor is affected, and the alarm stays on until its team changes it. If
  several appear at once, or right after a release, treat it as a fault in the service.

An alarm goes on when its metric (`MonitorsExcluded` or `MonitorsEngineRejected`) was above 0 at some point in each of three
5-minute periods in a row. Both count monitors, and a team left out whole counts as one. The normal value is 0. Paused
monitors and unclaimed teams stopped after 14 days are not counted, and nothing is left out for being over a plan's limit.

**Find it.** The log line holds monitor names and conditions, which are customer content. Do not open the log stream or
search it with `aws logs tail` or `filter-log-events`, which print whole lines. Run this in CloudWatch Logs Insights on
`/aws/lambda/lookout-<env>-compiler`, and do not expand the result row:

```text
fields @timestamp, version, errors.0.team, errors.0.index, errors.0.code, errors.1.team, errors.1.index, errors.1.code
| filter msg = "monitors left out of the snapshot"
| sort @timestamp desc
| limit 1
```

The line is written when rules are published, not every minute, so start the time range before the alarm began. The newest
line has the current list; add `errors.2` and so on for more. Logs Insights reads only about the first 39 entries of a line.

- `index` is the monitor's place in the team's list, counted from 0. It is empty when the whole team is left out.
- One monitor can have several entries, one for each error.
- The compiler's own errors come first, then `engine_rejected`. `unclaimed_expired` comes last and is normal: ignore it.
- A paused monitor can be listed although it is not counted. The team's `status` shows it as `paused`.
- If `monitors-excluded` is on and no line was written around the time it began, look for a damaged team record with the
  command in [Repairing a damaged team record](#repairing-a-damaged-team-record). A team that had no monitor in the rules
  gets no line, because nothing is published when its record is damaged.

**Fix it.** The code says who has to act:

| Code               | Alarm             | Meaning                                                                       | Fix                                                                                                                 |
| ------------------ | ----------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `engine_rejected`  | `engine-rejected` | The engine refuses a condition that apply accepted                            | The team changes the monitor. It is also tried again when the engine's version changes                              |
| `invalid_team`     | `excluded`        | The team's stored record is damaged, so none of its monitors run              | [Repair the record](#repairing-a-damaged-team-record)                                                               |
| `invalid_function` | `excluded`        | Usually a clash with another monitor's function declarations on that contract | The team uses the parameter names already in use there, or watches fewer functions                                  |
| Any other          | `excluded`        | The compiler refuses what an earlier version accepted                         | Roll the release back or correct the compiler. If the new check is right, the team corrects the monitor and applies |

Tell the team which monitor it is by its place in the list. Its own `status` shows the monitor as `not_running` with the
reason, so you do not need to read or send its content. Do not edit monitors in DynamoDB: apply updates other records with
them. The one exception is the repair below.

**Check it.** The metric returns to 0 on the dashboard, and the alarm clears after one 5-minute period of zeros. An alarm
also clears when the compiler reports nothing for a while, so check that `lookout-<env>-compiler-errors` is not on. While
an alarm is on, another monitor left out for the same cause sends no new notification: look at the number too.

### Repairing a damaged team record

A new apply cannot repair the record: it never writes `slug` or `id`, and the API fails for a team whose `monitors` it
cannot read. The repair is a write to the live table, so an administrator does it. Monitors are customer content: do not
print them unless a step needs it, do not paste them into a ticket or chat, and delete any file you saved them in when you
are done.

1. Find out what wrote the record, and stop it first.
2. Find the record. The log's `errors.0.team` is the stored `slug`, which is no help if that is what is damaged. This lists
   the key of every damaged record and no monitors:

   ```sh
   aws dynamodb scan --table-name lookout-<env>-teams --output json \
     --filter-expression 'sk = :team' --expression-attribute-values '{":team":{"S":"TEAM"}}' \
     --projection-expression 'pk, slug, id, monitors' |
     jq -r '.Items[]
       | [ (if .pk.S != "TEAM#" + (.slug.S // "") then "slug" else empty end),
           (if (.id.S // "") | test("^[A-Za-z0-9_-]*$") then empty else "id" end),
           (if .monitors == null or (.monitors.S // "" | try (fromjson | type) catch "") == "array"
            then empty else "monitors" end) ] as $damaged
       | select($damaged != []) | "\(.pk.S): \($damaged | join(", "))"'
   ```

3. Read `revision` from that item (`sk` = `TEAM`), and nothing else. Make every write below conditional on it being
   unchanged, and write only the damaged attribute.
4. **`slug`** needs no backup: it is the part of `pk` after `TEAM#`. **`id`** needs none either: the service never writes it,
   so remove it, unless you added your own.
5. **`monitors`** has to come from a backup. Restore the table to a new one with point-in-time recovery, to a moment before
   the damage. Read only `revision` and `monitors` of the same item there: the whole item also holds the team's name and
   its encrypted channel secrets.
   - **Same revision as the live item:** copy `monitors` to the live item.
   - **Lower revision:** something wrote the record in between. If that was an apply before the damage, restore to a moment
     after the apply and compare again.
   - **No restore point has the live revision with readable monitors:** stop. This happens when the damaging write also
     raised the revision, or when the damage is older than point-in-time recovery reaches (35 days at most).
6. Check that the metric returns to 0, then delete the restored table. It holds every customer's data.

Never copy `monitors` across revisions, and do not write a guess: other records, such as the shared function declarations,
were written to match the lost list. If you had to stop, leave the live record as it is and tell the team that none of its
monitors are running. Work out by hand, with the team, which monitors it had; its own monitor files are the best source. How
to write them back then has to be planned for that case, together with the records that must match. There is no ready
procedure for it.
