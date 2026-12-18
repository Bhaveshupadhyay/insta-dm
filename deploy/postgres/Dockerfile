# Postgres 18 with pgBackRest for continuous WAL archiving to Cloudflare R2
# (docs/PRODUCT_PLAN.md section 1.5). Pinned to the major version: rebuilding
# picks up minor releases only.
FROM postgres:18

RUN apt-get update \
 && apt-get install -y --no-install-recommends pgbackrest ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /var/log/pgbackrest /var/lib/pgbackrest /var/spool/pgbackrest /etc/pgbackrest \
 && chown -R postgres:postgres /var/log/pgbackrest /var/lib/pgbackrest /var/spool/pgbackrest /etc/pgbackrest

COPY entrypoint-backrest.sh pgbackrest-archive-push.sh /usr/local/bin/
COPY initdb/ /docker-entrypoint-initdb.d/

ENTRYPOINT ["entrypoint-backrest.sh"]
CMD ["postgres"]
