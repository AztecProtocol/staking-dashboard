#!/bin/bash
# Deploy an atp-indexer image to this box. Runs ON the box (the deploy workflow pushes and
# invokes it via SSM).
#
#   box-deploy.sh IMAGE            metadata-only / same-app update: pull + restart. The
#                                  container adopts the current schema (same Ponder build
#                                  fingerprint) and is back at head in seconds.
#   box-deploy.sh IMAGE NEW_SCHEMA indexing-code update: Ponder refuses to reuse the old
#                                  app's schema, so run the new build as a parallel container
#                                  against NEW_SCHEMA (rebuilds from the shared ponder_sync
#                                  cache, minutes, no RPC refetch), sanity-check row counts,
#                                  then flip the serving container. The old schema stays in
#                                  Postgres as the instant rollback.
set -euo pipefail

APP_DIR=/opt/staking-dashboard-atp
IMAGE="${1:?usage: box-deploy.sh IMAGE [NEW_SCHEMA]}"
NEW_SCHEMA="${2:-}"
cd "$APP_DIR"

compose() { docker compose "$@"; }

# The serving schema and image. The running container is asked first; if it is down (a failed
# swap leaves it crash-looping) the override this script last wrote is the record of what it
# was serving. Without that fallback a box whose container is down cannot be redeployed: the
# A/B parity check runs psql against an empty schema name and set -e kills the script before
# it flips.
current_schema() {
  local s
  s="$(compose exec -T atp-indexer sh -c 'echo $DATABASE_SCHEMA' 2>/dev/null | tr -d '\r' || true)"
  [ -n "$s" ] || s="$(sed -n 's/^ *DATABASE_SCHEMA: *"\(.*\)"$/\1/p' docker-compose.override.yml 2>/dev/null || true)"
  echo "$s"
}

current_image() {
  sed -n 's/^ *image: *//p' docker-compose.override.yml 2>/dev/null || true
}

# Docker keeps a container's json-file log with no size limit, and the indexer logs ~90MB a day,
# so the log alone grew to several GB on the 30GB root disk. The compose file is written only at
# first boot (user_data), so the limit is set here, in the files this script writes on every deploy.
log_limits() {
  cat <<'YAML'
    logging:
      driver: json-file
      options:
        max-size: "50m"
        max-file: "3"
YAML
}

write_override() { # $1=image $2=schema
  cat > docker-compose.override.yml <<EOF
# Written by box-deploy.sh — the currently served image + schema.
services:
  atp-indexer:
    image: $1
    environment:
      DATABASE_SCHEMA: "$2"
$(log_limits)
EOF
}

wait_ready() { # $1=service $2=port $3=timeout_s
  for _ in $(seq 1 "$(($3 / 5))"); do
    if compose exec -T "$1" wget -qO- "http://localhost:$2/ready" >/dev/null 2>&1; then return 0; fi
    sleep 5
  done
  return 1
}

# Every deploy pulls a new image and nothing removed the old ones, so a box filled its root disk
# (where Docker keeps images) and the next pull failed with "no space left on device". Remove the
# images no container uses before the pull. An image with a container, running or stopped, stays:
# the serving image (the rollback target below), Postgres, Caddy, and a builder still in place. A
# removed image is pulled again from ECR if a later deploy asks for it.
# This runs first, before the steps below write to the root disk.
docker image prune -af 2>&1 | tail -1 || true
echo "root disk: $(df -h / | awk 'NR==2 {print $3" used, "$4" free ("$5")"}')"
./refresh-ecr-login.sh >/dev/null
[ -x ./fetch-env.sh ] && ./fetch-env.sh || true
grep -q '^RPC_URL=' env/atp-indexer.env || { echo "env/atp-indexer.env not populated; aborting" >&2; exit 1; }
docker pull "$IMAGE" >/dev/null

CURRENT="$(current_schema)"
PREVIOUS_IMAGE="$(current_image)"
echo "current schema: ${CURRENT:-<none>}  requested: ${NEW_SCHEMA:-<same>}"

if [ -z "$NEW_SCHEMA" ] || [ "$NEW_SCHEMA" = "$CURRENT" ]; then
  # Same-app update: swap the image in place.
  write_override "$IMAGE" "${CURRENT:?cannot determine current schema; pass NEW_SCHEMA explicitly}"
  compose up -d atp-indexer
  if ! wait_ready atp-indexer 42068 120; then
    # Ponder fingerprints the whole src/ tree, so an image whose indexing code differs refuses to
    # start on the old schema. Put the previous image back rather than leave the API down.
    echo "serving container failed /ready after image swap; restoring ${PREVIOUS_IMAGE:-<unknown>}" >&2
    if [ -n "$PREVIOUS_IMAGE" ]; then
      write_override "$PREVIOUS_IMAGE" "$CURRENT"
      compose up -d atp-indexer
    fi
    exit 1
  fi
  echo "deployed $IMAGE on schema $CURRENT"
  exit 0
fi

# A/B: build the new schema in a parallel container while the current one keeps serving.
cat > docker-compose.ab.yml <<EOF
services:
  atp-indexer-next:
    image: $IMAGE
    restart: unless-stopped
    command: ["yarn", "start"]
    env_file: [./env/atp-indexer.env]
    environment:
      POSTGRES_CONNECTION_STRING: "postgresql://ponder:ponder@local-postgres:5432/ponder"
      DATABASE_SCHEMA: "$NEW_SCHEMA"
      NODE_ENV: "production"
      PORT: "42069"
$(log_limits)
    depends_on:
      local-postgres: { condition: service_healthy }
EOF
compose -f docker-compose.yml -f docker-compose.override.yml -f docker-compose.ab.yml up -d atp-indexer-next

echo "waiting for the new schema to rebuild from the ponder_sync cache (timeout 45m)..."
# /ready answers 200 once the builder has finished backfill, whether it built the schema fresh
# or resumed it (a rerun of the same NEW_SCHEMA). The wait is bounded by wall clock, not by a
# count of checks: each check used to read the builder's whole log, which grows with the
# backfill, so a slow build pushed the loop past SSM's 60-minute limit and the run ended with
# no output at all.
abc() { compose -f docker-compose.yml -f docker-compose.override.yml -f docker-compose.ab.yml "$@"; }
next_ready() {
  abc exec -T atp-indexer-next wget -qO- http://localhost:42069/ready >/dev/null 2>&1
}
DEADLINE=$((SECONDS + 45 * 60))
while [ "$SECONDS" -lt "$DEADLINE" ]; do
  next_ready && break
  sleep 10
done
# Why a builder isn't ready: its container state and the tail of its log. The Actions log of this
# public repo is public, so URLs (RPC keys) and connection strings are redacted, and the output is
# kept short because SSM returns only the first 24KB of stdout.
builder_diagnostics() {
  echo "--- atp-indexer-next state ---"
  docker inspect --format 'status={{.State.Status}} restarts={{.RestartCount}} started={{.State.StartedAt}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} error={{.State.Error}}' \
    "$(abc ps -q atp-indexer-next 2>/dev/null)" 2>/dev/null || echo "container not found"
  echo "--- atp-indexer-next log, last 60 lines (redacted) ---"
  abc logs --no-color --tail 60 atp-indexer-next 2>&1 \
    | sed -E 's#[a-zA-Z][a-zA-Z0-9+.-]*://[^[:space:]"'"'"']+#<redacted-url>#g' \
    | cut -c1-300
}
next_ready || {
  echo "backfill did not complete in time; leaving current container serving" >&2
  builder_diagnostics
  exit 1
}

# Sanity: the new schema must hold at least as much history as the old (staking is live, so
# strictly-fewer rows means the rebuild is wrong).
psql_count() { compose exec -T local-postgres psql -U ponder -d ponder -tAc "select count(*) from \"$1\".atp_position" 2>/dev/null | tr -d '\r' || true; }
OLD_N="$(psql_count "$CURRENT")"; NEW_N="$(psql_count "$NEW_SCHEMA")"
echo "atp_position: old($CURRENT)=$OLD_N new($NEW_SCHEMA)=$NEW_N"
[ -n "$NEW_N" ] && [ "$NEW_N" -ge "${OLD_N:-0}" ] || { echo "parity check failed; not flipping" >&2; exit 1; }

# Flip: serve the new image+schema, retire the builder.
write_override "$IMAGE" "$NEW_SCHEMA"
compose up -d atp-indexer
wait_ready atp-indexer 42068 120 || { echo "serving container failed /ready after flip" >&2; exit 1; }
compose -f docker-compose.yml -f docker-compose.override.yml -f docker-compose.ab.yml rm -sf atp-indexer-next >/dev/null 2>&1 || true
rm -f docker-compose.ab.yml
echo "deployed $IMAGE on schema $NEW_SCHEMA (previous schema $CURRENT retained as rollback)"
