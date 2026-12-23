#!/bin/sh
# Nightly database dump, kept 7 days. The server's daily snapshot carries these off the machine.
set -eu
umask 077
cd /opt/avalon-mail
mkdir -p backups
out="backups/avalon-$(date +%F).dump"
docker compose exec -T postgres pg_dump -U mailflow -d mailflow -Fc > "$out.part"
docker compose exec -T postgres pg_restore --list < "$out.part" > /dev/null
mv "$out.part" "$out"
find backups -name 'avalon-*.dump' -mtime +7 -delete
