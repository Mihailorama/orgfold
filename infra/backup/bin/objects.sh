#!/bin/sh
# objects.sh backup|restore: app buckets <-> an encrypted copy in the backup bucket (rclone).
# backup:  sync each bucket to vault:<bucket>/current. Objects the sync would overwrite or delete
#          move to vault:<bucket>/versions/<run time>, kept BACKUP_OBJECTS_RETENTION_DAYS days.
# restore: copy vault:<bucket>/current into the app bucket (adds/overwrites, never deletes).
. /backup/bin/lib.sh
# Serialize scheduled copies and operator runs against the same repository.
exec 9>/var/lib/restore-check/.objects.lock
flock 9
rclone_env
cmd=${1:?usage: objects.sh backup|restore}
stamp=$(date -u +%Y%m%dT%H%M%SZ)
cutoff=$(date -u -d "@$(($(now) - BACKUP_OBJECTS_RETENTION_DAYS * 86400))" +%Y%m%d%H%M%S)
prune_versions() {
  versions_status=0
  dirs=$(rclone lsf --dirs-only "vault:$1/versions") || versions_status=$?
  case "$versions_status" in
    3|4) return 0 ;; # no previous version for this bucket yet
    0) ;;
    *) return 1 ;;
  esac
  for d in $dirs; do
    echo "$d" | grep -Eq '^[0-9]{8}T[0-9]{6}Z/$' || continue
    [ "$(echo "$d" | tr -dc 0-9)" -ge "$cutoff" ] ||
      rclone purge "vault:$1/versions/${d%/}" || return 1
  done
}
rc=0
for b in $BACKUP_APP_BUCKETS; do
  group=job/objects/bucket/$b
  if [ "$cmd" = restore ]; then
    rclone copy "vault:$b/current" "app:$b" && log "restored objects of bucket $b" \
      || { log "ERROR: restoring bucket $b failed"; rc=1; }
    continue
  fi
  listed=0
  rclone lsf "app:$b" --max-depth 1 >/dev/null || listed=$?
  if [ "$listed" = 3 ] || [ "$listed" = 4 ]; then
    log "bucket $b does not exist: nothing to back up"
    continue
  fi
  if [ "$listed" = 0 ] &&
    rclone sync "app:$b" "vault:$b/current" --backup-dir "vault:$b/versions/$stamp" &&
    prune_versions "$b"; then
    log "objects of bucket $b backed up"
  else
    log "ERROR: object backup of bucket $b failed"
    echo "object_backup_last_failure_timestamp_seconds $(now)" | push_metrics "$group" POST
    rc=1
    continue
  fi
  echo "object_backup_last_success_timestamp_seconds $(now)" | push_metrics "$group" POST
done
exit $rc
