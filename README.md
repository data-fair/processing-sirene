# data-fair/processing-sirene

Load french Sirene database into a data-fair dataset.

## Development

```bash
npm i
npm run build-types   # regenerate the types after every change of processing-config-schema.json
npm run lint
npm test              # data-fair and the Sirene API are simulated
```

## Release

Publishing is handled automatically by CI: the plugin is pushed to the data-fair registry (`@data-fair/registry`), not to the public npm registry — there is no manual `npm publish`. A push to `main`/`master` publishes to the staging registry; pushing a `v*` tag publishes to production:

```bash
npm version minor       # version bump + v* tag
git push --follow-tags  # CI publishes to the production registry
```

## Catch-up of a window

Each run restarts from the most recent `dateDernierTraitementEtablissement` already loaded. When the
INSEE publishes establishments late with an older date, they are skipped. It happened between
2025-12-05T13:05 and 2025-12-08, during an INSEE mass update (13.8 million establishments, almost all
of them already in the dataset with an older version, a few hundred missing). `scripts/catch-up.ts`
reads such a window again by hand (local INSEE times, without offset) and sends only the
establishments missing from the dataset:

```
INSEE_API_KEY=... FROM=2025-12-05T13:00:00 TO=2025-12-08T00:00:00 node scripts/catch-up.ts --dry-run
INSEE_API_KEY=... DATA_FAIR_API_KEY=... FROM=2025-12-05T13:00:00 TO=2025-12-08T00:00:00 node scripts/catch-up.ts
```

`--dry-run` sends nothing and counts the establishments that would be sent. The script stops before
sending more than `MAX_SEND` establishments (default 5000). `FILTER` adds a Sirene API filter,
`--include-changed` also sends the establishments present with another date (beware: data-fair extends
and indexes every line of a bulk, about 23 s per 1000 lines). `DATA_FAIR_URL` (default
`https://opendata.koumoul.com/data-fair`) and `DATASET_ID` (default `sirene`) can be overridden.

A list of sirets (for instance found in the INSEE stock files) can be read instead of a window:
`SIRETS_FILE=sirets.txt` (one siret per line) replaces `FROM` and `TO`.

## Cleaning of the masked values

The INSEE replaces the values masked by the partial diffusion (`P` in `statutDiffusionEtablissement` or
`statutDiffusionUniteLegale`) with `[ND]`. The processing sends them empty; the two status columns tell
whether an empty value is masked. The lines loaded before keep `[ND]` until the INSEE updates the
establishment: `scripts/clean-nd.ts` patches only the lines that still hold a `[ND]` value, so the rest of
the dataset is not indexed again. Run it after the release of the processing, it can be stopped and run
again at any time:

```
node scripts/clean-nd.ts --dry-run
DATA_FAIR_API_KEY=... MAX_LINES=10 node scripts/clean-nd.ts
DATA_FAIR_API_KEY=... node scripts/clean-nd.ts
```

`--dry-run` counts the lines to clean, column by column. `MAX_LINES` stops after this number of cleaned
lines, `BULK_SIZE` sets the lines per bulk (default 1000). `DATA_FAIR_URL` and `DATASET_ID` as above.
