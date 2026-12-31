#!/bin/bash
# Each PostgreSQL dump is transactionally consistent;
# separate databases are not a single point-in-time snapshot. Restore with the
# worker stopped, then reconcile workflow state and current provider allowances.
set -euo pipefail
umask 077
mode=${1:-production}
case "$mode" in
  production)
    cd "${SCOUTALERT_DEPLOY_DIR:-/opt/scoutalert}"
    source ./host.env
    databases=(scoutalert)
    if [ ! -e temporal-on-vicmac ]; then
      databases+=(temporal temporal_visibility)
    fi
    user=postgres
    prefix=backups
    ;;
  home-temporal)
    # Enable only after local PostgreSQL and dedicated S3 write access are ready.
    cd "${SCOUTALERT_DEPLOY_DIR:-$HOME/.local/share/scoutalert}"
    case "${PGHOST:-}" in
      /*|127.0.0.1|::1) ;;
      *) echo 'A local PostgreSQL socket or loopback address is required.' >&2; exit 1 ;;
    esac
    databases=(temporal temporal_visibility)
    user=${PGUSER:?Configure the local Temporal backup role}
    prefix=backups/home-temporal
    ;;
  *) echo 'Unsupported backup mode.' >&2; exit 1 ;;
esac
: "${SCOUTALERT_BACKUP_BUCKET:?Configure the private backup bucket}"
: "${AWS_REGION:?Configure the AWS region}"

# Use the matching server tools already installed at the database location.
run_postgres_tool() {
  if [ "$mode" = production ]; then
    docker compose exec -T postgres "$@"
    return
  fi
  "$@"
}

backup_dir=$(mktemp -d "$PWD/backup.XXXXXXXX")
trap 'rm -rf "$backup_dir"' EXIT
stamp=$(date -u +%Y-%m-%dT%H-%M-%SZ)

for database in "${databases[@]}"; do
  dump="$backup_dir/$database.dump"
  run_postgres_tool pg_dump --no-password -U "$user" -d "$database" -Fc > "$dump"
  test -s "$dump"
  # Reading the table of contents alone misses truncated table data.
  run_postgres_tool pg_restore --exit-on-error --file=/dev/null < "$dump"
done

cd "$backup_dir"
sha256sum ./*.dump > SHA256SUMS
tar -czf databases.tar.gz SHA256SUMS "${databases[@]/%/.dump}"
gzip -t databases.tar.gz
key="$prefix/$stamp/databases.tar.gz"
if [ "$mode" = home-temporal ]; then
  # A single encrypted PutObject works with the write-only policy. Multipart
  # parts would omit the required encryption header and be rejected.
  aws s3api put-object --bucket "$SCOUTALERT_BACKUP_BUCKET" --key "$key" \
    --body databases.tar.gz --region "$AWS_REGION" --server-side-encryption AES256 >/dev/null
else
  aws s3 cp databases.tar.gz "s3://$SCOUTALERT_BACKUP_BUCKET/$key" \
    --region "$AWS_REGION" --sse AES256 --only-show-errors
fi
sha256sum databases.tar.gz
printf 'Backup uploaded: %s/%s\n' "$prefix" "$stamp"
