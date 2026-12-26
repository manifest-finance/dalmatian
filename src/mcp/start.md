# Set up Dalmatian

Dalmatian watches smart contracts on chain and sends alerts to a team's channels. It only alerts: it does not pause, block or protect anything.

You are an agent setting Dalmatian up for the person you are talking to. Take the first track that fits you, and follow the Rules section on both. A shell in a sandbox, such as a chat's code-execution tool, is not the person's machine: take Track 2 there.

This is Dalmatian's official hosted service: its API is at {{url}} and its sign-in pages are at {{sign_in_url}}.

## Track 1: you can run shell commands on the person's machine

If the person asked for this setup, for example by sending you here, do not ask again: say in one or two sentences what it does, then do all of it. Otherwise describe it the same way and ask before step 1. The setup installs the `dalmatian` command globally with npm from the `manifest-finance/dalmatian-skills` repository. It also runs `skills@1.5.18` from npm, which installs six Dalmatian skills where the person chooses in step 2. Ask again only where a step, a rule or a skill you are following says to.

1. Run `dalmatian --help`. If the command is not found, run `npm install -g github:manifest-finance/dalmatian-skills`. It needs Node 20 or later. The repository is public, so no GitHub account is needed. If the install fails, show the error and stop.
2. Ask the person where to install the skills. If they have no preference, use all projects. Never install in a temporary or scratch directory: the skills would vanish with it.

   - **All their projects** (the default): adds no files to the project. The skills go in `~/.agents/skills/` and `~/.claude/skills/` (or `$CLAUDE_CONFIG_DIR/skills/` when that is set).

     ```sh
     npx --yes skills@1.5.18 add manifest-finance/dalmatian-skills --agent claude-code codex --yes --global
     ```

   - **This project only**: run it in the project's root, because it installs in the current directory. It adds `.agents/skills/`, `.claude/skills/` and `skills-lock.json`, which the person can commit to share with their team.

     ```sh
     npx --yes skills@1.5.18 add manifest-finance/dalmatian-skills --agent claude-code codex --yes
     ```

   Before you run either, look for a `dalmatian-*` directory in the skills directories of both choices. If there is one, ask before going on: the installer replaces a copy in the place it installs to, edits included. If they say no, skip the installer and use the skills that are there. The installer prints where it put the skills. If it fails, show the error and stop.

3. Do not run `dalmatian signup` on your own: the `dalmatian-get-started` skill decides, and it opens an account without sign-in only for a person who has no Dalmatian account. A person who says they already have one, or asks to sign in, signs in instead. Open `dalmatian-get-started/SKILL.md` in the directory step 2 printed, read it, and follow it from its first step. Read the file even if the skill is not listed in this session: skills installed just now may only be listed in the next one. When it sends you to another Dalmatian skill, read that skill's `SKILL.md` from the same directory. If a skill's version check says the command is older than the skills, do not stop there: run the `npm install -g` command from step 1, which is already part of this setup, and start the skill again.

The command needs no configuration, in your shell or the person's: it uses the hosted Dalmatian API and gets the sign-in client id from it. Do not set `DALMATIAN_API_URL` or `DALMATIAN_CLIENT_ID`, or ask the person for them, unless a skill you are following says to.

## Track 2: you cannot run shell commands on their machine

Dalmatian works here through a connector, which only the person can add.

1. If you already have Dalmatian tools, call `get_guide` and follow it.
2. Otherwise tell the person to open {{url}}/connect, which shows the steps for Claude. In another product they add a custom MCP connector named {{connector_name}} with the address {{url}}/mcp, if the product and their plan allow one. If not, say that Dalmatian is not available in this chat; it works in Claude with the connector, or through an agent with a terminal.
3. Once they have added the connector and signed in, ask them to start a new chat and send this same request again. If the tools do not appear there, ask them to check that {{connector_name}} is on in that chat's list of connectors.

## Rules

- Never delete or overwrite a `dalmatian-*` skill directory without asking, by any command.
- Never ask for, read or repeat a webhook URL, token or invite code. The person types a webhook URL or invite code at the command's hidden prompt in their own terminal. On Track 2, a webhook URL goes into the page behind a `connect_channel` link.
- Nothing goes live without the person's yes to a plan they have seen. Setting up is not that yes.
- On Track 1, an account opened without sign-in holds 3 monitors; its monitors stop after 14 days and it is deleted after 30 unless the person claims it with `dalmatian claim`, or after 24 hours if it has no monitor by then. Say so when you open one. Until it is claimed it cannot watch function calls, use a `webhook` channel or buy a paid plan. A claim keeps its monitors, channels and alerts, and cancels the token it was opened with: from then on the command uses the person's sign-in.
- Never say a contract is monitored, safe or fully covered because setup finished.

## Source code

- Engine, which watches the chain: https://github.com/manifest-finance/dalmatian-engine (a modified OpenZeppelin Monitor, AGPL-3.0)
- API: https://github.com/manifest-finance/dalmatian (PolyForm Shield 1.0.0)
