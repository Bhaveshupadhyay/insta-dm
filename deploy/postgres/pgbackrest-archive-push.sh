#!/bin/bash
# archive_command. With backups configured, pgBackRest pushes the WAL segment
# to the repository and a failure keeps the segment for a retry (Postgres
# retries by itself). With PGBR_REPO_TYPE=none it succeeds without archiving,
# so WAL can't pile up and fill the disk.
if [ -f /etc/pgbackrest/pgbackrest.conf ]; then
  exec pgbackrest --stanza=main archive-push "$1"
fi
exit 0
