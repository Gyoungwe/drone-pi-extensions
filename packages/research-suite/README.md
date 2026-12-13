# @gyoungwe/research-suite

**1.0.1** (released alongside `Drone v0.35.0`, tag [`research-suite-v1.0.1`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/research-suite-v1.0.1), repository `Latest` release). See [CHANGELOG](CHANGELOG.md).

One Pi package that bundles `@gyoungwe/pi-core@1.1.0`, `@gyoungwe/pi-knowledge@1.0.1` and `@gyoungwe/pi-research@1.0.1` at exact versions, so official Pi discovers their extensions and skills without a second package resolution. The suite has no code of its own besides prompts; Drone `v0.35.0` bundles the same extensions automatically.

## Install and configure in plain Pi

Packages in this repository are distributed as GitHub Release tarballs (not on the public npm registry). Peer dependency: `@earendil-works/pi-coding-agent` `>=1.9.0 <2.0.0` (bundled `pi-core` and `pi-research` use Pi 1.9 `systemPromptOptions.sections` to preserve Prompt Cache).

```sh
gh release download research-suite-v1.0.1 -R Gyoungwe/drone-pi-extensions --pattern 'gyoungwe-research-suite-1.0.1.tgz'
pi install ./gyoungwe-research-suite-1.0.1.tgz
```

Or download `gyoungwe-research-suite-1.0.1.tgz` from the [GitHub Release](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/research-suite-v1.0.1) and run `pi install /path/to/gyoungwe-research-suite-1.0.1.tgz`.

In `1.0.1`, bundled `pi-knowledge@1.0.1` (`domain.knowledge-base`) and `pi-research@1.0.1` (`domain.literature-web` and `domain.knowledge-base`) use `exposure: "deferred"`, while `pi-core@1.1.0` tools remain `direct`. Plain Pi users need `"defaultTools": ["+tool_search"]` (or `--tools +tool_search`), or `drone-harness`, to activate deferred domain tools.

Configure each bundled package under its own settings key (`pi-core`, `pi-knowledge`, `pi-research`); see their READMEs:

- [`@gyoungwe/pi-core`](../pi-core/README.md) (`1.1.0`)
- [`@gyoungwe/pi-knowledge`](../pi-knowledge/README.md) (`1.0.1`)
- [`@gyoungwe/pi-research`](../pi-research/README.md) (`1.0.1`)

## Entries

`pi.extensions` lists **all 6 entries** declared by the three bundled packages, in package order (full entries and read-only entries alike):

1. `./node_modules/@gyoungwe/pi-core/dist/index.mjs`
2. `./node_modules/@gyoungwe/pi-core/dist/index.readonly.mjs`
3. `./node_modules/@gyoungwe/pi-knowledge/dist/index.mjs`
4. `./node_modules/@gyoungwe/pi-knowledge/dist/index.readonly.mjs`
5. `./node_modules/@gyoungwe/pi-research/dist/index.mjs`
6. `./node_modules/@gyoungwe/pi-research/dist/index.readonly.mjs`

Plain Pi loads them all, which is the complete suite; the entries never register the same tool. A bot session selects only the read-only entries with the package resource filter, for example `"extensions": ["node_modules/@gyoungwe/pi-core/dist/index.readonly.mjs", "node_modules/@gyoungwe/pi-knowledge/dist/index.readonly.mjs", "node_modules/@gyoungwe/pi-research/dist/index.readonly.mjs"]`.

`pi.skills` lists the knowledge and research skills (`./node_modules/@gyoungwe/pi-knowledge/skills/*`, `./node_modules/@gyoungwe/pi-research/skills/*`); `pi.prompts` lists the suite prompts (`./prompts/*.md`). Tool, event and `details` contracts belong to each bundled package's README, never to the suite.

## Build and checks

`npm run build` stages the exact dependency versions under `node_modules/` (npm only bundles real directories) and checks that `pi.extensions` equals the bundled packages' own `pi.extensions`, that skills are distinct (`research-workflow` belongs to pi-research), and records `build-manifest.json`. `build:check` verifies the staged result. `npm test` loads every entry and checks tool ownership and the research evidence gate; `test:pdf` installs the packed suite and reads a PDF through the bundled pi-research; `smoke:install` loads the installed suite through Pi's resource loader.

Before upgrading from 0.x, remove any separately installed `@gyoungwe/desktop-ui-pack`, `@gyoungwe/pi-workbench` and `@gyoungwe/pi-connectors` to avoid duplicate tools.
