# Security policy

## Report a vulnerability

Email [security@usedalmatian.com](mailto:security@usedalmatian.com), or use GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**. Only the maintainers and the people they add can see a report.

Please do not open a public issue, pull request or discussion about it.

Include what you can of:

- what an attacker could do, and what access they would need;
- the steps or a small example that shows it;
- the commit, file or route affected.

Leave out real credentials, webhook URLs and other people's data. Test against a copy you run yourself (the [README](README.md#run-the-api-locally) shows how), not against the hosted service or another team's account.

## What this covers

This repository: the API, the rule compiler, the alert router and the infrastructure code. There are no versioned releases, so check that the problem is still on `main`.

A problem in the `dalmatian` command or the agent skills belongs to [dalmatian-skills](https://github.com/manifest-finance/dalmatian-skills). If you are not sure which repository it is in, report it here.
