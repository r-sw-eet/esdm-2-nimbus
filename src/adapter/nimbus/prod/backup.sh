#!/bin/sh
# One backup (R16-59): MongoDB, the event store, PostgreSQL, the forget list, the files, then one restic snapshot.
# Runs in the service `backup` of compose.prod.yaml, which reaches the other containers through the Docker socket.
set -eu

EVENTSTORE_KIND='__EVENTSTORE_KIND__'
PERSONAL_SERVICE='__PERSONAL_SERVICE__'
HAS_FORGET='__HAS_FORGET__'
HAS_FILES='__HAS_FILES__'
MONGO_DB='__MONGO_DB__'
RESTIC_IMAGE='__RESTIC_IMAGE__'
KEEP='--keep-daily 7 --keep-weekly 4 --keep-monthly 6'

fail() {
    printf '{"ok":false,"step":"%s","error":"%s"}\n' "$1" "$2"
    exit 1
}

self=$(hostname)
project=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$self") ||
    fail setup 'the backup runs as a service of compose.prod.yaml'
container() {
    docker ps -q --filter "label=com.docker.compose.project=$project" \
        --filter "label=com.docker.compose.service=$1" | head -n 1
}
volume_at() {
    docker inspect -f "{{range .Mounts}}{{if eq .Destination \"$1\"}}{{.Name}}{{end}}{{end}}" "$self"
}
bytes() { du -sb "$1" | cut -f1; }
parts=''
part() {
    parts="$parts${parts:+,}{\"name\":\"$1\",\"kind\":\"$2\",\"bytes\":$(bytes "$3")}"
}
sunday() { [ "$(date +%u)" = 7 ]; }

work="${BACKUP_WORK:-/work}/snapshot"
rm -rf "$work"
mkdir -p "$work"

# 1. MongoDB first: the oldest part of a snapshot, so a restored read store is never ahead of the events.
mongo=$(container readstore)
[ -n "$mongo" ] || fail mongo 'the readstore is not running'
docker exec -e BACKUP_PW="$MONGO_BACKUP_PASSWORD" "$mongo" sh -c \
    "mongodump --quiet --archive --gzip --db '$MONGO_DB' -u backup -p \"\$BACKUP_PW\" --authenticationDatabase admin" \
    >"$work/mongo.archive.gz" || fail mongo 'mongodump failed'
part mongo full "$work/mongo.archive.gz"

# 2. The event store.
esdb_backup() {
    wget -q -O "$2" --header "Authorization: Bearer $ESDB_API_TOKEN" --header 'Content-Type: application/json' \
        --post-data "$1" http://eventstore:3000/api/v2/management/create-backup &&
        ! grep -q '"type":"error"' "$2" && [ "$(tail -n 1 "$2")" = '{"type":"end","data":{}}' ] && return 0
    rm -f "$2"
    return 1
}
if [ "$EVENTSTORE_KIND" = postgres ]; then
    events=$(container eventstore)
    [ -n "$events" ] || fail eventstore 'the eventstore is not running'
    docker exec "$events" pg_dump -U postgres -d app -Fc >"$work/eventstore.pgdump" || fail eventstore 'pg_dump failed'
    part eventstore full "$work/eventstore.pgdump"
else
    # A full backup on Sundays or without a chain, else an increment after the last backed up event.
    chain="${BACKUP_STATE:-/state}/eventstore"
    mkdir -p "$chain"
    last=$(ls "$chain" 2>/dev/null | sort | tail -n 1)
    if sunday || [ -z "$last" ]; then
        rm -f "$chain"/*.ndjson
        kind=full
        body='{"lastBackedUpEvent":null}'
        next=000
    else
        kind=incremental
        body=$(grep '"type":"lastBackedUpEvent"' "$chain/$last" | sed 's/^{"type":"lastBackedUpEvent","data":\(.*\)}$/{"lastBackedUpEvent":\1}/')
        next=$(printf '%03d' $((1${last%%-*} - 1000 + 1)))
    fi
    # An increment the store refuses (a chain of another store, after a restore) starts a new chain.
    if ! esdb_backup "$body" "$chain/$next-$kind.ndjson" && [ "$kind" = incremental ]; then
        rm -f "$chain"/*.ndjson
        kind=full
        esdb_backup '{"lastBackedUpEvent":null}' "$chain/000-full.ndjson" || fail eventstore 'the backup did not end cleanly'
    elif [ ! -s "$chain/$next-$kind.ndjson" ]; then
        fail eventstore 'the backup did not end cleanly'
    fi
    mkdir -p "$work/eventstore"
    cp "$chain"/*.ndjson "$work/eventstore/"
    part eventstore "$kind" "$work/eventstore"
fi

# 3. PostgreSQL beside EventSourcingDB, after it: newer personal rows are safe, newer events are not.
if [ -n "$PERSONAL_SERVICE" ]; then
    personal=$(container "$PERSONAL_SERVICE")
    [ -n "$personal" ] || fail postgres "the $PERSONAL_SERVICE store is not running"
    docker exec "$personal" pg_dump -U postgres -d app -Fc >"$work/postgres.pgdump" || fail postgres 'pg_dump failed'
    part postgres full "$work/postgres.pgdump"
fi

# 4. The forget list, last of the databases, so it holds every forget the snapshot may miss.
if [ "$HAS_FORGET" = yes ]; then
    api=$(container api)
    [ -n "$api" ] || fail forget 'the api is not running'
    docker exec "$api" ops forgotten-export /app/ops-files/forgotten.json >/dev/null || fail forget 'ops forgotten-export failed'
    docker exec "$api" cat /app/ops-files/forgotten.json >"$work/forgotten.json" || fail forget 'no forget list'
fi

# 5. The files volume, metadata included.
if [ "$HAS_FILES" = yes ]; then
    tar -C "${BACKUP_FILES:-/files}" -czf "$work/files.tar.gz" . || fail files 'tar failed'
    part files full "$work/files.tar.gz"
fi

# 6. One restic snapshot of all of it; a repository that is a local folder is mounted at its own path.
restic() {
    repo=''
    case "$RESTIC_REPOSITORY" in
        /*)
            # A local folder keeps the owner of the folder, not root.
            owner=$(docker run --rm --entrypoint stat -v "$RESTIC_REPOSITORY:/repo:ro" "$RESTIC_IMAGE" -c %u:%g /repo)
            repo="--user $owner -v $RESTIC_REPOSITORY:$RESTIC_REPOSITORY"
            ;;
    esac
    # shellcheck disable=SC2086
    docker run --rm -i -e RESTIC_REPOSITORY -e RESTIC_PASSWORD -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY \
        -v "$(volume_at /work):/work:ro" $repo "$RESTIC_IMAGE" --no-cache "$@"
}
restic cat config >/dev/null 2>&1 || restic init >/dev/null || fail restic 'restic init failed'
snapshot=$(restic backup --json --host "$project" --tag esdm /work/snapshot |
    sed -n 's/.*"message_type":"summary".*"snapshot_id":"\([0-9a-f]*\)".*/\1/p')
[ -n "$snapshot" ] || fail restic 'restic backup failed'
# shellcheck disable=SC2086
restic forget --prune --tag esdm $KEEP >/dev/null || fail restic 'restic forget failed'
if sunday; then restic check >/dev/null || fail restic 'restic check failed'; fi

printf '{"ok":true,"snapshot":"%s","parts":[%s]}\n' "$snapshot" "$parts"
