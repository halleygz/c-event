# Carnival Operations

A mobile-first app for physical ticket sales, booth check-in, prize claims,
kitchen orders, and cash reconciliation. See the [project brief](docs/PROJECT_SPEC.md)
and [verified build progress](docs/BUILD_PROGRESS.md).

## Run locally

Use Bun 1.5 and Node.js 22 or later. Point `DB_URL` at a **disposable**
PostgreSQL 15+ database for development and tests; an exported value
overrides the workspace `.env`. Do not change that file or expose its URL.
For a new local database, one option is:

```sh
podman run --name carnival-dev-db --rm -d \
  -e POSTGRES_USER=carnival -e POSTGRES_DB=carnival \
  -e POSTGRES_PASSWORD=local-development-only \
  -p 127.0.0.1:55432:5432 docker.io/library/postgres:17-alpine
podman exec carnival-dev-db pg_isready -h 127.0.0.1 -U carnival -d carnival
```

Run the following from the project root once PostgreSQL is ready:

```sh
export DB_URL='postgresql://carnival:local-development-only@127.0.0.1:55432/carnival'
export BETTER_AUTH_URL='http://localhost:3000'
export BETTER_AUTH_SECRET="$(openssl rand -base64 32)"
bun install --frozen-lockfile
bun run db:migrate                 # read-only plan
bun run db:migrate --apply         # local database only
read -r -s OWNER_PASSWORD          # enter a 12–128 character password
printf '%s\n' "$OWNER_PASSWORD" | bun run operator:bootstrap \
  --email operator@example.test --org-slug carnival-local \
  --org-name 'Local Carnival' --provision --name 'Local Operator'
unset OWNER_PASSWORD
bun run dev --hostname 127.0.0.1
```

Visit `http://localhost:3000`, sign in, select **Local Carnival**, then open
**Administration** from the operator workspace. Create booths, catalog items,
staff accounts, and a printed ticket batch before opening the stations. For a
production-style local run, replace the final command with
`bun run build` followed by `bun run start --hostname 127.0.0.1`.

## Checks and deployment

```sh
bun run check
bun run test
bun run build
```

The phase-specific [verification runbooks](tests/verification/README.md)
use dedicated disposable data. Do not run fixtures, concurrency tests, or the
smoke test against Neon.

See [Foundation](docs/FOUNDATION.md) for the additive migration procedure,
legacy credentials, and operator bootstrap. The configured Neon database
may be inspected with `bun run db:migrate` (read-only). Do not use
`--apply` there until the exact project/branch is approved for DDL; the
current Neon status is in [Build progress](docs/BUILD_PROGRESS.md).
