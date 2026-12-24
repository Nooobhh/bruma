<p align="center"><img src="mac/app/frontend/bruma.svg" width="96" alt=""></p>
<h1 align="center">bruma</h1>
<p align="center"><b>A personal agent hub: it takes requests and alerts, sends the work to coding agents, ships what they finish, and only asks you when a decision is yours.</b></p>
<p align="center"><a href="#quick-start">Quick start</a> · <a href="docs/hub.md">Docs</a> · <a href="https://github.com/Nooobhh/bruma/releases">Releases</a> · English · <a href="README.zh-CN.md">简体中文</a></p>

## Is it for you?

You run several projects with coding agents (Claude Code, Codex) and talk to a personal agent (Alma) from your phone. bruma is the layer between them:

- **You say what you want, once.** A request from chat or an alert from a service becomes a ticket; the hub decides whether to take it, which project it belongs to and how to run it.
- **Agents only develop.** Checks, review, merge, versioning and release are a fixed pipeline, not something each agent improvises.
- **Rules live in hooks, not prompts.** "Don't build the whole repo on the laptop" or "don't merge your own PR" are enforced where the command runs.
- **You see every project's progress** without asking, and pick up any session from your phone.

It is built for one person and one Mac plus a small server. It is not a hosted service.

## Quick start

**1 · Install.** Use Node 22.18 or later. Building Bruma.app also requires Go 1.26 or later and the Xcode Command Line Tools.

```bash
npm install
ln -s "$PWD/bin/bruma.mjs" ~/.local/bin/bruma
ln -s "$PWD/bin/boxci.mjs" ~/.local/bin/boxci
```

**Standalone on Mac.** On first install, `bruma app install` starts a local worker without a hub, SSH tunnel or Alma. In Bruma.app’s Projects page, click **登记新项目** to choose a Git repository directory; the native picker opens at your home directory (`~/`). The worker checks only the selected repository. Registration stays local. `bruma project list` shows registered projects. `bruma health` shows the process, version and heartbeat; `bruma worker cicd status` shows tasks and why they stopped.

[CI](docs/operations.md#standalone-ci) checks the merged snapshot and runs model-generated tests against the base and the merge. It writes evidence to GitHub, not to the author’s branch. [CD](docs/operations.md#standalone-cd) can merge and publish automatically. CD alone runs no Bruma CI; with both enabled, CD requires matching check and evaluation evidence. Push a branch and create its PR on GitHub, then run `bruma ship <owner/repo#PR>` to queue it with the registered project’s worker. Local approval commands are not available yet, so tasks that need a decision pause. Upgrades keep the current mode. The steps below use hub mode.

**2 · Configure.** In standalone mode, use **登记新项目** in Bruma.app to choose each project directory, then choose whether it uses CI, CD or both. The directory picker starts at `~/`; only the selected repository is checked. In hub mode, register a project with a short description. Project registration remains independent of automated delivery.

```bash
bruma init --description "One sentence about the project"   # registers it in the hub
```

**3 · Run.**

```bash
bruma serve            # the hub (keep it running; state is in SQLite)
bruma app install --mode hub  # run the executor in Bruma.app; add --tunnel <host> for a remote hub
bruma hooks install    # guard, progress sync and doc review hooks for Claude Code, Codex and Alma
```

`bruma --help` lists every command.

## Mac menu bar and dashboard

To install or update Bruma.app from a specific checkout, run these commands at its root. This selects the code in that directory even if the `bruma` command on your PATH points to an older release.

```bash
node bin/bruma.mjs app install
node bin/bruma.mjs health
```

The installer puts the app in `~/Applications/Bruma.app` and starts it at login. Keep the checkout in place because the worker loads its code from there. A first install defaults to standalone mode. Upgrades keep the existing mode and SSH tunnel settings. To switch modes, let active tasks finish and follow the [Mac setup guide](docs/operations.md).

Click Bruma’s flock icon in the menu bar to see worker status, project and task counts, and up to four tasks that put items needing attention first. Choose **打开 Bruma** to open the dashboard. Closing the window keeps the worker running. Right-click the icon to open logs or quit.

The **Projects** page lists only registered or disabled projects in standalone mode. Click **登记新项目** to choose and configure a repository; the native directory picker starts at `~/`. You can toggle CI/CD for this Mac. The **交付** page shows pull requests and publish tasks. In hub mode, these pages show projects and open tickets assigned to this Mac. Click a task with a pull request to open it on GitHub.

## Hand off a request

Tell Alma what you want. It runs `bruma request`, and the hub triages it: a small model filters out what is clearly not a task, a larger one decides whether to take it, which project it belongs to and how to run it. You get the answer right away: taken, or not sure and why.

The executor on the Mac picks the ticket up, opens a worktree, and starts an agent: an interactive herdr session for work that needs a conversation, or a headless `codex exec` for a one-shot job. When the agent needs a decision, you get a notification with options; on Feishu it is a card with buttons. A decision with a default goes ahead on its own after 3 hours.

Work Alma does itself is only recorded (`bruma track`, `bruma report`), not routed back through the hub.

## Ship when you say "ship"

While an agent works, there is no pull request. When you say "ship", it runs `bruma ship`, which picks a lane from the project's rules:

| Change | Lane |
|---|---|
| Docs only | merged directly |
| Small and outside critical paths (default: 30 lines, 3 files) | checked, then merged directly |
| Anything else | a pull request through the full pipeline |

The full pipeline runs on its own once the PR is open: checks on a remote machine (boxci) → review of the code in the diff by a headless Codex (docs are not reviewed) → a second model throws out findings that don't hold up → merge → a version cut from the Conventional Commit titles, with a tag and a GitHub Release → publish → read the live version back. A PR that fails review turns into a labelled draft, and the findings go back to the session that wrote it. Pushing a fix turns it back into a normal PR.

When the work was handed out by another session, that session hears back once everything is live.

## Rules in hooks, not prompts

`bruma hooks install` puts a check in front of every shell command that Claude Code, Codex and Alma run:

- No full builds or full test runs on the laptop in projects that use boxci: use `boxci run <stage>`.
- In delivered repos, no merging, no pushing to the default branch (README changes excepted) and no opening PRs by hand: `bruma ship` does that.
- Commit and PR titles are English [Conventional Commits](https://www.conventionalcommits.org).
- Worktrees go inside the repo (`.worktrees/<topic>`), not next to it.

The guard stops forgetting, not someone set on getting around it. When it fails it lets the command through, and every block is logged. It ignores what you type yourself.

If you keep a list of private words in `~/.config/bruma/private-words.txt` (one per line), the same install also adds a pre-push check to your public GitHub repos: a push whose new commits mention one of those words in the message, an added line or a file path is refused, and `bruma ship` checks the PR title and body the same way. Branches and PRs are public the moment they are pushed, so the check runs before the push, not before the merge.

## See where every project stands

The same install adds a sync hook. Every coding session in one of your GitHub projects reports its project, branch, your last message and the agent's last reply. Full transcripts and tool output are never sent.

```bash
bruma lines                # active development lines, latest turn each
bruma line my-app          # one project: lines, recent turns, resume command
bruma resume my-app        # continue the latest session in herdr, from your phone if you like
bruma digest               # what changed since the last digest (built by code, no model)
```

## Alerts

Services push alerts to a small inbox relay, and the hub pulls them from there. A per-source table in hub.yml decides what each alert means. Alerts you have allowed open a headless ticket, and the fix ships through the same pipeline. Everything else is only recorded (`bruma alerts`).

## boxci

`boxci` sends a project's committed code to a remote InstaBox machine. It runs the stages listed in `.bruma/project.yml` and brings back the results and artifacts. It runs tests and builds only, never deploys, and never uploads secrets. Usage: [skills/boxci/SKILL.md](skills/boxci/SKILL.md).

```bash
boxci run test build
boxci status
```

## How it fits together

```
 phone ── Alma (Mac) ── request / answer ──▶ hub (server, SQLite)
                                              ▲   triage, tickets, outbox
 services ── alerts ──▶ inbox relay ── pull ──┘
                             ▲
                             └── notifications ── Feishu / Telegram

 hub ◀── SSH tunnel ── executor (Bruma.app, a menu bar app on the Mac)
                         ├─ herdr sessions / codex exec ──▶ worktree ──▶ commit ──▶ bruma ship
                         └─ delivery: boxci check → Codex review → critic → merge → release → verify

standalone worker (Bruma.app) ── local project settings ──▶ GitHub PRs ──▶ CI / CD
```

The hub only listens on localhost. The Mac reaches it over an SSH tunnel, and nothing else talks to it directly.

## Development

```bash
npm test             # boxci, guard and sync with node --test; core and hub with vitest. No network.
npm run typecheck
cd mac/app && go vet ./... && go test ./...   # Bruma.app; part of `boxci run test`
```

| Path | What |
|---|---|
| `server/core/` | Rules from event to ticket: dedup, triage, tickets, decisions, dispatch |
| `server/hub/` | The hub process: intake, triage models, storage, HTTP, notifications |
| `server/inbox/` | The inbox relay (Node built-ins only) |
| `mac/executor/` | The Mac executor and the delivery pipeline |
| `mac/hooks/` | The hooks: guard, sync, docs self-check |
| `mac/cli/` | `bruma ship`, `bruma init`, boxci |
| `mac/app/` | Bruma.app: keeps the local worker and optional SSH tunnel running and shows projects and tasks in the menu bar panel and dashboard (Go, Wails) |
| `shared/` | The few helpers both sides use |
| `bin/` | Entry points: `bruma`, `boxci`, the inbox relay, the executor process |
| `deploy/server/` | Server service files, setup and the relay's self-probe |
| `skills/` | Instructions for agents (boxci, bruma, development workflow) |
| `scripts/deploy.sh` | Release: relay, hub, then the Mac |

`server/` deploys to the servers and `mac/` runs only on the Mac. They never import each other; what both need lives in `shared/` (`test/boundaries.spec.ts` checks this).

bruma ships itself through its own pipeline. `bruma health` shows the hub's and the executor's versions; a change is live when both match. How each part runs, where the logs are and how to deploy by hand: [docs/operations.md](docs/operations.md) (Chinese).

## Security / privacy

- The hub has no password and binds to localhost; keep it that way unless it moves behind something that authenticates.
- boxci uploads committed code only: no secrets, no deploy step.
- Review sees the PR diff in a scratch directory, not your checkout.
- The sync hook sends short, length-limited text with secret-looking fields masked; masking is best effort.

## License

[MIT](LICENSE). `server/core/` carries its own MIT notice in [server/core/LICENSE](server/core/LICENSE).
