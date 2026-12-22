# Lookout account: deploy identities, keys and secrets

The GitHub Actions roles that deploy and plan `infra/`, and the permissions boundary every
role `infra/` creates must carry. An account administrator applies this root
([`docs/self-hosting.md`](../../docs/self-hosting.md)), because the identity a pipeline
deploys with must not administer its own permissions. Why that holds is in the header of `roles.tf`.

| File                  | What                                                                                                                                                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `roles.tf`            | Boundary, OIDC trust, deploy role IAM scope and denies, pull request plan role                                                                                                                                           |
| `deploy.tf`           | Deploy role service permissions: Lookout resources by name, by service where AWS names them                                                                                                                              |
| `secrets.tf`          | Channel-secrets and parameters KMS keys (key policies refuse the CI roles), the two SecureString parameters                                                                                                              |
| `stripe.tf`           | Per environment in `stripe_environments`, in its `stripe_modes` mode: Stripe products, prices, webhook endpoint and the two Stripe parameters ([`docs/self-hosting.md`](../../docs/self-hosting.md#stripe))              |
| `modules/stripe-mode` | Per environment, the Stripe mode its objects in state were created in; refuses a plan whose `stripe_modes` differs, kept while the environment is off ([`docs/self-hosting.md`](../../docs/self-hosting.md#stripe-mode)) |
| `api_domain.tf`       | Per environment in `api_domains`, the API's own address: ACM certificate, API Gateway custom domain and mapping to the existing HTTP API ([The API address](#the-api-address))                                           |
| `quotas.tf`           | Lambda concurrent executions for this account in `aws_region` (a regional quota every environment there shares), requested at 1000; header has the provider's behaviour                                                  |
| `terraform.tfvars`    | Every environment in the account, each one's HTTP API ID and API host name, committed so no apply can leave one out                                                                                                      |

Two conditions outside this code keep it sound, and you must check both before the
roles exist: each GitHub environment is restricted to `main` before its deploy role trusts it, and the account holds no role on `/lookout-<env>-workload/` that this stack did not
create with the boundary.

```bash
cd infra/account
tofu fmt -check && tofu init -backend=false && tofu validate && tofu test
```

## The API address

`api_domains` in `terraform.tfvars` gives an environment's HTTP API a second address, such as
`https://api.example.com`, beside its `execute-api` address. Both reach the same API (`alert_api_ids`). The
execute-api address keeps working: the engine's alerts and Stripe's webhook deliveries name it, and the CLI
refuses redirects. The stack refuses to destroy the API (`prevent_destroy`), because the address contains the
API's ID.

Apply it in two steps, because the certificate must be issued before the domain can use it:

1. Add the host name to `api_domains`, then apply with `-target='aws_acm_certificate.api["<env>"]'`. Create the
   `CNAME` in the output `api_certificate_validation_records`, and wait until ACM shows the certificate as
   `ISSUED`. A CAA record on the domain, if there is one, must allow `amazon.com`.
2. Apply again without `-target`. Create the `CNAME` in the output `api_domain_records`.

Both records must be plain DNS, never proxied by a CDN. `POST /v1/signup` limits anonymous sign-ups by source
address, and behind a proxy unrelated people would share one allowance. The validation record stays in place for
good: ACM renews the certificate through it.

Then set `public_api_url` in `infra/environments/<env>/terraform.tfvars`, which is the address the API names in
discovery, the MCP endpoint, `/connect`, `start.md` and `llms.txt`.

To undo it, delete the `api` DNS record first, then remove the entry from `api_domains` and apply.
