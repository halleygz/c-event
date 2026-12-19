# Independent Phase 1 verification

Use only `carnival_verify_{fresh,upgrade,mismatch}` on local port `55453`. The
helpers ignore the workspace `DB_URL` and provide explicit local environment
values to commands that need them. There are no Phase 2+ checks in this gate.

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

Gate checklist (application connections pending the foundation handoff):

| Target | Required evidence |
| --- | --- |
| Fresh | Run the shipped migration entry point on an empty database; inspect constraints/indexes; rerun and verify safe repeatability. |
| Legacy upgrade | Apply only the core-auth baseline; provision a real Better Auth credential identity, sign in with the core-only auth config, and capture the session cookie. Include verification records. Run the full migration and compare pre-existing user/account/session/verification rows. Use the same cookie on the actual Next auth handler, then sign in again with the original password. |
| Mismatch | Deliberately drift the core-only schema; run the shipped migration and assert a failure. Compare normalized full dumps before and after to detect partial changes, including migration bookkeeping. |
| Auth HTTP | Use the actual Next handler for sign-in, session lookup, active organization selection, and negative cases. Wrong credentials and cross-org selection must not give a usable session or change the authorized organization. No public self-provisioning or self-escalation. |
| Protected boundary | With real session cookies, check unauthenticated, missing membership, inactive staff, each wrong role, correct admin, wrong org and wrong booth, as applicable. Check that rejected requests create no audit/operation side effects. |
| Batches and audit | Call the shipped protected action/function to create `1–100`; count `available` tickets and corresponding `created` events. Reject duplicate and ambiguous overlapping ranges. Use distinct PostgreSQL connections for a genuine concurrent constraint check. Inject a late database failure to prove the batch, tickets, events and mutation receipt roll back together. Exercise SQL UPDATE, DELETE and TRUNCATE of existing audit data and verify rows remain unchanged. |
| Project gate | Use Bun and the shipped TypeScript and production build commands after coordinating `.next` ownership with the supervisor. |
