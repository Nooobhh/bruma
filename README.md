<p align="center"><img src="mac/app/frontend/bruma.svg" width="96" alt=""></p>
<h1 align="center">bruma</h1>
<p align="center"><b>A local macOS Worker that registers projects, evaluates pull requests, and runs the CI/CD steps you enable.</b></p>
<p align="center"><a href="#quick-start">Quick start</a> · <a href="docs/worker-pr-handoff.md">Worker flow</a> · <a href="https://github.com/Nooobhh/bruma/releases">Releases</a> · English · <a href="README.zh-CN.md">简体中文</a></p>

## Is it for you?

You use coding agents such as Claude Code or Codex on a Mac and want one local Worker to keep project delivery predictable:

- **Agents develop normally.** They can commit, push a feature branch, and create or reuse a pull request.
- **Projects opt in locally.** Bruma registers a repository and stores its CI/CD settings in an ignored `.bruma/` directory.
- **Delivery is evidence-based.** One evaluation model generates behavioral tests; the Worker runs them against the base and merge snapshots before it proceeds.
- **The Worker stays local.** It runs without a hub, SSH tunnel, or Alma. Model API keys stay outside your repositories.

The legacy hub mode remains in the codebase for later refactoring, but it is not part of the standalone Worker workflow.

## Quick start

**1 · Install.** Use Node 22.18 or later. Building Bruma.app also requires Go 1.26 or later and the Xcode Command Line Tools.

```bash
npm install
ln -s "$PWD/bin/bruma.mjs" ~/.local/bin/bruma
ln -s "$PWD/bin/boxci.mjs" ~/.local/bin/boxci
```

**2 · Run the standalone Worker.** The first install defaults to standalone mode and starts Bruma.app as a login item.

```bash
bruma app install
bruma health
bruma project list
bruma worker cicd status
```

**3 · Register a project.** Use Bruma.app’s Projects page to choose a local Git repository, or run the CLI from that repository:

```bash
bruma project register --description "One sentence about the project"
```

Registration creates `.bruma/project.yml` and makes sure `.bruma/` is ignored. Registration alone does not enable CI/CD.

## Project delivery

Configure CI, CD, or both in Bruma.app. Automatic delivery requires all three conditions:

1. The project is registered in the local Worker.
2. The project enables CI or CD.
3. The Worker’s global CI/CD switch is on.

The intended handoff is:

```text
coding agent → commit and push a branch → create or reuse a PR
    → hand the existing PR to Bruma
    → Worker evaluates and runs the configured CI/CD
    → merge and publish only when the project permits them
```

The existing PR is handed to the Worker with:

```bash
bruma ship owner/repo#123
```

The Worker rechecks project registration, repository identity, configuration, PR state, and the global switch before it runs. If evaluation or a required manual decision fails, it leaves the PR for correction or human handling.

See [Worker flow and implementation plan](docs/worker-pr-handoff.md) for the agreed responsibilities and next steps.

## Mac app and dashboard

```bash
node bin/bruma.mjs app install
node bin/bruma.mjs health
```

Bruma.app is installed in `~/Applications/Bruma.app` and starts at login. The dashboard shows Worker health, registered projects, the CI/CD switch, queued tasks, and errors. Closing the window does not stop the Worker.

## Hook status

The Hook integration is planned separately. Its target behavior is deliberately narrow:

- allow ordinary commits, branch pushes, and PR creation;
- block an Agent’s direct PR merge and direct push to the default branch when the project is eligible for Bruma delivery;
- tell the Agent to hand the existing PR to the Worker.

Until that integration is implemented and installed, do not assume an Agent-side merge is blocked.

## CI and evaluation

Project CI configuration lives in the ignored `.bruma/project.yml`. A project can define local or remote stages, a check stage, and an evaluation stage. The evaluation model receives PR context and selected reference materials, but no tools or project secrets. The Worker runs the generated tests against the base and merge snapshots and records the evidence.

Model credentials are stored in `~/.local/share/bruma/secrets.json` (a plaintext file with mode `0600`), not in the project directory. `.gitignore` prevents Git tracking but is not a process-level security boundary for the same user.

## boxci

`boxci` can run a project’s committed test and build stages on a dedicated machine. It does not deploy or upload secrets.

```bash
boxci run test build
boxci status
```

## Legacy hub mode

The repository still contains the former hub, ticket, notification, and remote deployment code for a later refactoring phase. This mode is not required by standalone Worker installation and is not the workflow described above.

## License

MIT
