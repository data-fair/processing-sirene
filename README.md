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

## Geolocation dataset

When a geolocation dataset is configured (optional), each run:

1. deletes the positions of the establishments in partial diffusion (`P` in `statutDiffusionEtablissement`
   or `statutDiffusionUniteLegale`) before writing their Sirene lines, so that the extension of the
   Sirene dataset does not find them anymore;
2. removes the positions still shown on establishments in partial diffusion;
3. updates the Sirene lines whose position was changed by the previous import, and only these ones;
4. imports the monthly INSEE parquet when a new one is published, without the establishments in partial
   diffusion. A long import is resumed at the next run.

The geolocation dataset must be editable, with `siret` as its primary key and at least the columns of the
INSEE parquet (an import is refused otherwise), and the automatic update of the extension must be disabled
on the Sirene dataset. The progress is kept in `extras.sireneGeoloc` of the
geolocation dataset. Positions that are no longer in the INSEE file are removed at the end of the
import, which is refused when the file has 10% fewer lines than the dataset. After the very first import,
every line has changed: a full update of the extension is needed once.

The deletions and the updates of the Sirene lines must be processed by data-fair in the request, so that
the extension sees them at once: when the deployment defers the bulks (`ES_MAX_BULK_LINES` lowered), they
are sent one line at a time, which is much slower.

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

`--dry-run` counts the lines to clean, column by column. Before each bulk, the siret and the emptied columns are appended to
`BACKUP_FILE` (default `clean-nd-<DATASET_ID>.ndjson.gz` in the current directory, read with `zcat`). `MAX_LINES` stops after this number of cleaned
lines, `BULK_SIZE` sets the lines per bulk (default 2500, sent without waiting for the indexing). `CONCURRENCY` sets the bulks sent at the same time (default 1, parallel bulks can be rejected by data-fair). `DATA_FAIR_URL` and `DATASET_ID` as above.
