#!/bin/sh
# The weekly restore test (R16-60): the newest snapshot into throwaway stores of a compose project of its own, the
# forget list imported, ops verify, the app booted until /health/ready; one JSON line; everything removed after.
set -eu

EVENTSTORE_KIND='__EVENTSTORE_KIND__'
PERSONAL_SERVICE='__PERSONAL_SERVICE__'
HAS_FORGET='__HAS_FORGET__'
HAS_FILES='__HAS_FILES__'
MONGO_DB='__MONGO_DB__'
RESTIC_IMAGE='__RESTIC_IMAGE__'
READY_S=300

snapshot=''
fail() {
    printf '{"ok":false,"snapshot":"%s","step":"%s","error":"%s"}\n' "$snapshot" "$1" "$2"
    exit 1
}

self=$(hostname)
label() { docker inspect -f "{{index .Config.Labels \"com.docker.compose.$1\"}}" "$self"; }
project=$(label project) || fail setup 'the restore test runs as a service of compose.prod.yaml'
workdir=$(label project.working_dir)
volume_at() {
    docker inspect -f "{{range .Mounts}}{{if eq .Destination \"$1\"}}{{.Name}}{{end}}{{end}}" "$self"
}
api=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter 'label=com.docker.compose.service=api' |
    head -n 1)
[ -n "$api" ] || fail setup 'the api is not running, so its image is unknown'
APP_IMAGE=$(docker inspect -f '{{.Config.Image}}' "$api")
export APP_IMAGE

rt="$project-restore-test"
restore=$(volume_at /restore)
override=/tmp/restore-test.override.yaml
# The throwaway project: stores and the api only, on its own network, nothing published, the app's own image.
cat >"$override" <<'YAML'
services:
  api:
    image: ${APP_IMAGE}
    networks: !override [default]
    ports: !reset []
    depends_on: !reset {}
YAML
dc() { docker compose -p "$rt" --project-directory "$workdir" -f /app/compose.prod.yaml -f "$override" "$@"; }
cleanup() {
    docker network disconnect "${rt}_default" "$self" >/dev/null 2>&1 || true
    dc down -v --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

# 1. The newest snapshot.
restic() {
    repo=''
    case "$RESTIC_REPOSITORY" in /*) repo="-v $RESTIC_REPOSITORY:$RESTIC_REPOSITORY:ro" ;; esac
    # shellcheck disable=SC2086
    docker run --rm -e RESTIC_REPOSITORY -e RESTIC_PASSWORD -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY \
        -v "$restore:/restore" $repo "$RESTIC_IMAGE" --no-cache --no-lock "$@"
}
rm -rf /restore/work
snapshot=$(restic snapshots latest --tag esdm --json | sed -n 's/.*"short_id":"\([0-9a-f]*\)".*/\1/p' | head -n 1)
[ -n "$snapshot" ] || fail restic 'no snapshot'
restic restore "$snapshot" --target /restore >/dev/null || fail restic 'restic restore failed'
src=/restore/work/snapshot

# 2. The stores, restored in the order of the backup.
dc up -d --wait readstore >/dev/null 2>&1 || fail mongo 'the throwaway readstore did not start'
mongo_ok() {
    dc exec -T readstore mongosh --quiet -u root -p "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin \
        --eval 'quit(db.getSiblingDB("admin").getUser("backup") === null ? 1 : 0)' >/dev/null 2>&1
}
tries=0
until mongo_ok && sleep 3 && mongo_ok; do
    tries=$((tries + 1))
    [ "$tries" -lt 60 ] || fail mongo 'the throwaway readstore made no users'
    sleep 2
done
dc exec -T readstore mongorestore --quiet --archive --gzip --drop --nsInclude "$MONGO_DB.*" -u root \
    -p "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin <"$src/mongo.archive.gz" || fail mongo 'mongorestore failed'

dc up -d --wait --no-deps eventstore >/dev/null 2>&1 || fail eventstore 'the throwaway eventstore did not start'
if [ "$EVENTSTORE_KIND" = postgres ]; then
    dc exec -T eventstore pg_restore -U postgres -d app --exit-on-error <"$src/eventstore.pgdump" ||
        fail eventstore 'pg_restore failed'
else
    docker network connect "${rt}_default" "$self" || fail eventstore 'no way into the throwaway network'
    cat "$src"/eventstore/*.ndjson >/tmp/events.ndjson
    wget -q -O /tmp/restored.ndjson --header "Authorization: Bearer $ESDB_API_TOKEN" \
        --header 'Content-Type: application/x-ndjson' --post-file /tmp/events.ndjson \
        "http://$rt-eventstore-1:3000/api/v2/management/restore-backup" || fail eventstore 'the restore API refused'
    if grep -q '"type":"error"' /tmp/restored.ndjson; then fail eventstore 'the restore reported an error'; fi
fi
if [ -n "$PERSONAL_SERVICE" ]; then
    dc up -d --wait --no-deps "$PERSONAL_SERVICE" >/dev/null 2>&1 || fail postgres 'the throwaway PostgreSQL did not start'
    dc exec -T "$PERSONAL_SERVICE" pg_restore -U postgres -d app --exit-on-error <"$src/postgres.pgdump" ||
        fail postgres 'pg_restore failed'
fi
if [ "$HAS_FILES" = yes ]; then
    dc run --rm --no-deps -T --user root --entrypoint tar -v "$restore:/restore:ro" api \
        -xzf /restore/work/snapshot/files.tar.gz -C /app/files || fail files 'the files did not unpack'
fi

# 3. The forget list of the snapshot, then 4. verify, both before the first boot.
ops() {
    dc run --rm --no-deps -T --entrypoint ops -e OPS_FILES_DIR=/restore/work/snapshot -v "$restore:/restore:ro" api "$@"
}
if [ "$HAS_FORGET" = yes ]; then
    ops forgotten-import /restore/work/snapshot/forgotten.json >/dev/null || fail forget 'ops forgotten-import failed'
fi
verify=$(ops verify | tail -n 1) || fail verify "ops verify found a broken chain: $verify"
case "$verify" in *'"brokenAt":"'*) broken=1 ;; *) broken=0 ;; esac
personal=$(printf '%s' "$verify" | sed -n 's/.*"personalBroken":\[\([^]]*\)\].*/\1/p' | grep -o '"subject"' | wc -l)

# 5. The app on the restored stores, until it is ready.
dc up -d --no-deps api >/dev/null 2>&1 || fail boot 'the api did not start'
waited=0
until dc exec -T api deno eval \
    "const r = await fetch('http://127.0.0.1:3100/health/ready'); Deno.exit(r.status === 200 ? 0 : 1)" >/dev/null 2>&1; do
    waited=$((waited + 2))
    [ "$waited" -lt "$READY_S" ] || fail boot "not ready in ${READY_S}s"
    sleep 2
done

ok=true
[ "$broken" = 0 ] && [ "$personal" = 0 ] || ok=false
printf '{"ok":%s,"snapshot":"%s","verify":{"broken":%s,"personalBroken":%s}}\n' "$ok" "$snapshot" "$broken" "$personal"
[ "$ok" = true ]
