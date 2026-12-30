<p align="center"><img src="mac/app/frontend/bruma.svg" width="96" alt=""></p>
<h1 align="center">bruma</h1>
<p align="center"><b>A lightweight macOS Worker for checking and delivering GitHub pull requests.</b></p>
<p align="center"><a href="#quick-start">Quick start</a> · <a href="docs/worker-pr-handoff.md">Worker flow</a> · <a href="https://github.com/Nooobhh/bruma/releases">Releases</a> · English · <a href="README.zh-CN.md">简体中文</a></p>

## Is it for you?

If you develop with coding agents on a Mac, Bruma lets you decide which repositories get automated checks, merges, or releases. The agent opens a PR. A standalone Worker on your Mac handles the steps you enable.

For a full evaluation, one model writes behavioral tests. The Worker runs the same cases on the default branch and on the proposed merge. You can see what changed and reproduce failures without adding generated tests to the author’s branch.

## Quick start

**1 · Install from the checkout.** You need macOS, Node.js 22.18+, Go 1.26+, Git and Xcode Command Line Tools. For GitHub delivery, authenticate the GitHub CLI (`gh`) with write access to the repository.

```bash
npm ci
mkdir -p ~/.local/bin
ln -s "$PWD/bin/bruma.mjs" ~/.local/bin/bruma
ln -s "$PWD/bin/boxci.mjs" ~/.local/bin/boxci
export PATH="$HOME/.local/bin:$PATH"
bruma app install
bruma health
```

Bruma.app runs from `~/Applications/Bruma.app` and starts at login. Closing its window leaves the Worker running. To add optional coding agent checks, run `bruma hooks install`.

**2 · Register a repository.** Choose it in Bruma.app’s Projects page or run this in a new project:

```bash
bruma project register --description "One sentence about the project"
bruma project list
bruma worker cicd status
```

Registration alone does not enable delivery. Configure the stages in the main checkout’s Git-ignored `.bruma/project.yml`. For evaluation, set the model endpoint, name and key in Bruma.app. Review the commands and paths before confirming activation in the app or with `bruma project confirm`. Changes to the approved configuration require confirmation again.

**3 · Hand off an existing PR.** With the Worker online, the project confirmed for CI or CD and the global CI/CD switch on, open or reuse a PR against the default branch. The Worker periodically scans eligible PRs. To request processing now:

```bash
bruma ship owner/repo#123
bruma worker cicd status
bruma pending
```

## What runs on a PR?

| Project setting | Worker behavior |
| --- | --- |
| `none` | No automatic delivery. You can still run `boxci` manually. |
| `ci` | Run the checks and evaluation selected by the project’s `lanes`. Never merge or publish. |
| `cd` | Allow merges and configured releases without Bruma CI. |
| `full` | Require the applicable CI results before CD. |

`lanes.critical` forces the full path; `lanes.confirm` also requires a human decision before merging. If a generated test is wrong, submit evidence with `bruma dispute`. Only a person should resolve a pending decision in Bruma.app or with `bruma approve`.

If `bruma/check` fails, see the PR comment for a summary, a reproduction command and, when available, the log path on the Worker Mac. You can use `bruma retry` to rerun a failed check or recover from an evaluation execution error, not to override a failed assertion. If a manual merge is still at the tip of the default branch and eligible for deployment, only you can confirm it in Bruma.app or with `bruma backfill`.

See the [configuration and failure recovery guide](docs/worker-pr-handoff.md) and the [coding agent skill](skills/bruma/SKILL.md). Legacy hub documentation is preserved under the [`archive/hub-v1` tag](https://github.com/Nooobhh/bruma/tree/archive/hub-v1).

## Where commands run

`boxci` runs committed code in a local temporary directory by default. Local runs sharing a cache directory queue behind one another, even across projects and whether started by you or the Worker. Set `ci.box` to an InstaBox machine for remote CI. A run stays local if all requested stages are in `ci.local`. Publishing runs from the Mac, not in `boxci`.

```bash
boxci run test
boxci status
```

From a linked worktree, use `boxci run --config <main-checkout>/.bruma/project.yml test` with the actual path.

## Development

Run `npm run typecheck && npm test` for TypeScript and Node.js checks, then `cd mac/app && go test ./internal/bruma && go vet .` for the app. With a local `test` stage covering these commands, run `boxci run test` instead.

## Security and privacy

- The model receives PR context, code changes, repository paths and selected examples. It has no tools. Test evidence and disputes can be visible on GitHub.
- The model key is stored in `~/.local/share/bruma/secrets.json` (plaintext, mode `0600`). Neither Git ignore rules nor a temporary directory isolates processes running as your user.
- Run only trusted code. Remote CI sends source to the selected machine. Keep credentials out of stage commands, inputs and logs.

## License

[MIT](LICENSE)
