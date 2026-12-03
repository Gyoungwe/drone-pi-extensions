# @gyoungwe/research-suite

One Pi package that bundles `pi-core`, `pi-knowledge` and `pi-research` at exact versions, so
official Pi discovers their extensions and skills without a second package resolution. The suite
has no code of its own besides prompts.

## Unpublished 1.0.0 candidate

1.0.0 drops the Drone plugin manifest (`plugin.manifest.json`): the suite is a plain Pi package
(T736). It pins `pi-core@0.3.1`, `pi-knowledge@0.5.1` and `pi-research@1.0.0`. The latest release
is 0.6.0; published suites are immutable. See [CHANGELOG](CHANGELOG.md).

```sh
pi install npm:@gyoungwe/research-suite
```

Configure each bundled package under its own settings key (`pi-research`, …); see their READMEs.

## Entries

`pi.extensions` lists **every** entry each bundled package lists, in package order: full entries
and read-only entries alike (today `pi-core/dist/index.mjs`, `pi-knowledge/dist/index.mjs`,
`pi-research/dist/index.mjs` and `pi-research/dist/index.readonly.mjs`). Plain Pi loads them all,
which is the complete suite; the entries never register the same tool. A bot session selects only
the read-only entries with the package resource filter, for example
`"extensions": ["node_modules/@gyoungwe/pi-research/dist/index.readonly.mjs"]`.

`pi.skills` lists the knowledge and research skills; `pi.prompts` the suite prompts. Tool, event
and `details` contracts belong to each bundled package's README, never to the suite.

## Build and checks

`npm run build` stages the exact dependency versions under `node_modules/` (npm only bundles real
directories) and checks that `pi.extensions` equals the bundled packages' own `pi.extensions`, that
skills are distinct (`research-workflow` belongs to pi-research), and records
`build-manifest.json`. `build:check` verifies the staged result. `npm test` loads every entry and
checks tool ownership and the research evidence gate; `test:pdf` installs the packed suite and
reads a PDF through the bundled pi-research; `smoke:install` loads the installed suite through Pi's
resource loader.

The suite still carries `@gyoungwe/plugin-api` while `pi-core` and `pi-knowledge` depend on it;
it goes with the last of them.

Before upgrading from 0.x, remove any separately installed `@gyoungwe/desktop-ui-pack`,
`@gyoungwe/pi-workbench` and `@gyoungwe/pi-connectors` to avoid duplicate tools.
