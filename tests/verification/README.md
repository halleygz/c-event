# Independent Phase 1 verification

Use only `carnival_verify_{fresh,upgrade,mismatch}` on local port `55453`.
The runner ignores the workspace `DB_URL`, pins the database and Better Auth
environment for each child process, and starts and stops the built Next app
on `http://localhost:4311`. There are no Phase 2+ route or browser checks.

Confirm the three assigned databases and engine version before applying any
migration:

```sh
for db in fresh upgrade mismatch; do
  podman exec --env PGPASSWORD=local-carnival-test carnival-isolated-postgres \
    psql -h 127.0.0.1 -U carnival_test -d "carnival_verify_$db" \
    -X -v ON_ERROR_STOP=1 -Atc \
    "select current_database(), current_user, current_setting('server_version_num');"
done
```

Run from the project root with port `4311` free and exclusive use of `.next`:

```sh
export DB_URL='postgresql://carnival_test:local-carnival-test@127.0.0.1:55453/carnival_verify_fresh'
export BETTER_AUTH_URL='http://localhost:4311'
export BETTER_AUTH_SECRET='carnival-phase-one-verification-only-nonproduction-secret'
export NEXT_TELEMETRY_DISABLED=1
bun install --frozen-lockfile
bun run check
bun run test src/server/authorization.test.ts
bun run build
bun tests/verification/phase1.ts --reset
```

Without `--reset`, all selected databases must be empty. `--reset` drops
the app schemas and `btree_gist` only in the assigned local databases; omit
it if the database is already empty. To rerun just one scenario, append
`fresh`, `upgrade`, or `mismatch`. All test sign-ins share one loopback IP;
the runner honors Better Auth's production `X-Retry-After` header, so the
full test run takes approximately one minute.

Gate checklist:

| Target | Required evidence |
| --- | --- |
| Fresh | Run the shipped migration entry point on an empty database; inspect constraints/indexes; rerun and verify safe repeatability. |
| Legacy upgrade | Apply only the core-auth baseline; provision a real Better Auth credential identity, sign in with the core-only auth config, and capture the session cookie. Include verification records. Run the full migration and compare pre-existing user/account/session/verification rows. Use the same cookie on the actual Next auth handler, then sign in again with the original password. |
| Mismatch | Deliberately drift the core-only schema; run the shipped migration and assert a failure. Compare normalized full dumps before and after to detect partial changes, including migration bookkeeping. |
| Auth HTTP | Use the actual Next handler for sign-in, session lookup, active organization selection, and negative cases. Wrong credentials cannot create a session; cross-org attempts cannot select the unauthorized organization. Signed-out cookies cannot authorize. No public self-provisioning or self-escalation. |
| Protected boundary | With real session cookies, check unauthenticated, missing membership, inactive staff, each wrong role, correct admin, wrong org and wrong booth, as applicable. Check that rejected requests create no audit/operation side effects. |
| Batches and audit | Call the shipped HTTP action to create `1–100`; count `available` tickets and corresponding `created` events. Reject duplicate and ambiguous overlapping ranges. Observe real PostgreSQL backend blocking before releasing competing requests for the overlapping and same-key cases. Inject a failure on the third audit insert to prove batch, tickets, events and receipt roll back together. Exercise SQL UPDATE, DELETE and TRUNCATE of existing audit data and verify rows remain unchanged. |
| Other constraints | Check SQLSTATEs for cross-org and duplicate keys, invalid ranges, catalog pricing, one claim per winning ticket, positive kitchen quantities, and one direct order per ticket. The SQL-only prerequisite sale fixtures are rolled back; this does not exercise later operation endpoints. |
| Project gate | Use Bun and the shipped TypeScript and production build commands after coordinating `.next` ownership with the supervisor. |
