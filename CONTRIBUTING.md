# Contributing

For people and for coding agents. This repository is Dalmatian's API. The `dalmatian` command and the agent skills are in [dalmatian-skills](https://github.com/manifest-finance/dalmatian-skills), and the engine is in [dalmatian-engine](https://github.com/manifest-finance/dalmatian-engine).

**A security problem never goes in an issue or a pull request.** Write to [security@usedalmatian.com](mailto:security@usedalmatian.com), or use the other way in [SECURITY.md](SECURITY.md).

## Propose a change

Open an issue. Say what you did, what you expected and what happened, or what you want to change and why.

Only the team can open pull requests at the moment. The rest of this page applies to every pull request.

- **One change per pull request.** Keep refactoring, formatting and dependency updates apart from changes in behavior.
- Add or change a test when behavior changes.
- Merging does not deploy the hosted service.

## Checks

You need Node 22, `python3` and `bash`. No cloud, WorkOS or Stripe account is needed.

```sh
npm ci
npm run typecheck
npm run lint                # npm run fmt fixes most findings
npm run check:contract
npm run check:alert-types
npm test
npm run build
```

`npm test` skips the DynamoDB tests. Run them too when you change `src/store/` or code that uses it: [docs/development.md](docs/development.md#commands) has the two commands.

For a change in `infra/`, with [OpenTofu](https://opentofu.org) 1.11 or later:

```sh
(
  for dir in infra infra/account; do
    (cd "$dir" && tofu fmt -check -recursive && tofu init -backend=false && tofu validate && tofu test) || exit 1
  done
)
```

Some files are generated. Change the source, then run the command:

| Source                         | Command                   |
| ------------------------------ | ------------------------- |
| `api/openapi.yaml`             | `npm run gen:contract`    |
| `schema/lookout.alert.v1.json` | `npm run gen:alert-types` |

`api/openapi.yaml` and `src/mcp/patterns.md` also exist in dalmatian-skills. Name the matching pull request there, or say why none is needed.

## Title and description

Title: `type(scope): what changes`, at most 72 characters. The scope is optional. Types: `feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`.

Description: what changes for users, why, and how you checked it, in a few short sentences. Say what you did not check. For example:

> **feat(infra): alarm when alerts are given up on**
>
> Whoever runs the service now gets an alarm when it stops trying to deliver an alert, because Discord or Slack stayed unreachable or refused the message, or a channel's secret could not be decrypted. Before, this left only a log line. If you run your own copy, applying `infra/` adds one metric filter and one alarm.
>
> Checked: `npm test` and `tofu test` pass.

## Everything here is public

That includes titles, descriptions, comments, branch names, commit messages, test data and screenshots, and the old versions of anything you edit or force-push. Leave out:

- tokens, keys, webhook URLs and RPC URLs that contain a key, even expired ones;
- other people's names and email addresses, and anything about who uses Dalmatian or what they monitor;
- cloud account IDs, internal hosts, and paths or session links from your machine;
- links that readers cannot open, and plans that are not announced;
- anything about a security problem that is not fixed yet.

Use made-up data, such as `dev@example.com` and account `111111111111`. Commit with your [GitHub noreply address](https://docs.github.com/en/account-and-profile/how-tos/email-preferences/setting-your-commit-email-address).

### Check it before you post it

Commit, write the description to a file outside the repository, then run this. It needs git 2.36 or later and [gitleaks](https://github.com/gitleaks/gitleaks).

```sh
python3 .github/pr-check/check.py --title "fix: ..." --body-file <file> --require-gitleaks
```

It looks for much of the list above in the title, the description, your commit messages and the lines you add, and says where it found something, not what. The "PR check" workflow runs it again, but by then the text is public. It does not read branch names, comments or binary files, and it cannot tell a customer or an unannounced plan from any other word: read for those yourself.

- **A false alarm:** put `pr-check:allow` and the reason on that line, or `gitleaks:allow` if the secret scan found it.
- **"use your GitHub noreply address":** set `git config user.email` to that address, then run `git commit --amend --reset-author --no-edit`. For more than one commit, use `git rebase origin/main --exec 'git commit --amend --reset-author --no-edit'`.

## Licence

The code is source available under [PolyForm Shield 1.0.0](LICENSE). Submit only work you have the right to submit. Do not copy code from dalmatian-engine or any other AGPL or GPL project into this repository.

Everyone who takes part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
