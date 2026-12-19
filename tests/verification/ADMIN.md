# Phase 2 independent verification

This gate owns `carnival_verify_admin` on `127.0.0.1:55453` and the
production Next app on `http://localhost:4313`. The harness checks the
database name, PostgreSQL version, and non-superuser ownership before use.
It does not use the workspace `DB_URL` or share Phase 1 databases.

## Prepare and validate the historical fixture

```sh
bun tests/verification/admin-fixture.ts
bun test tests/verification/admin-exports.test.ts
```

The first command expects an empty assigned database. Use
`bun tests/verification/admin-fixture.ts --reset` to drop and recreate the
app schemas **only in that database**. It runs the shipped migrator, creates
two credentialed Better Auth owners via the shipped bootstrap, and
provisions a seller, inactive admin, and dual member whose roles differ
between events. It applies `admin-history.sql` as fixture data, not as a
migration, and validates hand-calculated totals against PostgreSQL. No Next
process or build is needed.

| Scope | Cash tickets | Prize | Gross cents | Refund cents | Net cents | Voided | Redeemed | Audit events |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| North | 4 | 1 | 2325 | 250 | 2075 | 2 | 1 | 22 |
| South | 2 | 0 | 111110 | 345 | 110765 | 1 | 1 | 8 |

North includes wheel cash of 1250 cents, tea charges of 475 and 600 cents
(now priced at 975), a real zero-price cash allocation, a prize linked to its
parent (the destination entry lists 750 cents, but the award took no cash),
a 250-cent partial refund, and an unsold void. Both tenants have
`HIST-0001`; buyer search `mara ri` finds a south-only match and two north
matches, so testing only public serials would not be enough. Names and notes
include commas, double quotes, `%`/`_`, and spreadsheet-formula prefixes.

`admin-exports.ts` is a test-only utility. It parses quoted CSV without
normalizing away formula escapes and extracts text from actual PDF bytes
using `pdftotext -layout`. Its unit tests do not count as application export
verification.

## Run the production and browser gate

Run only with exclusive use of `.next` and port `4313` free:

```sh
export DB_URL='postgresql://carnival_test:local-carnival-test@127.0.0.1:55453/carnival_verify_admin'
export BETTER_AUTH_URL='http://localhost:4313'
export BETTER_AUTH_SECRET='carnival-phase-two-verification-only-nonproduction-secret'
export NEXT_TELEMETRY_DISABLED=1
bun install --frozen-lockfile
bun run check
bun run test
bun run build
bun tests/verification/phase2.ts --reset
```

The integration runner seeds the fixture, starts and stops the real
production server, and signs in through Better Auth. It uses project
Playwright and `/usr/bin/google-chrome` for the browser check, and `pdftotext`
for real PDF assertions. It honors Better Auth's production rate-limit delay
on its shared loopback IP. To rerun selected checks, append any of `reports`,
`audit`, `numeric`, `browser`, `scope`, `inventory`, `staff`, `batches`.
`--use-seeded` is only for an already prepared fixture to which no writes
have been made.

- Browser: sign-in, organization selection/role changes, admin navigation,
  sign-out, direct protected-page visits, forms, and actual CSV/PDF downloads.
- Exercise booth, catalog, staff, and batch mutations through their actual
  surfaces. Compare database rows and audit/receipt side effects before and
  after a write, rejected cross-org write, and retry where applicable.
- Compare the admin summary and normalized CSV/PDF values with the same
  hand-calculated fixture totals. Check anonymous, wrong-role, and cross-org
  export access and formula escaping of actual exported data.
- Check audit timeline and buyer search, including cross-tenant leakage and
  search metacharacters.
