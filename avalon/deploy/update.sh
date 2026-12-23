#!/bin/sh
# Installs a released version: sudo ./update.sh 4.8.0-1
set -eu
version="${1:?Usage: ./update.sh <version>}"
cd /opt/avalon-mail
from="https://github.com/Questili/avalon-mail/releases/download/avalon-v$version"
new=$(mktemp -d)
trap 'rm -rf "$new"' EXIT
for f in images.tar.gz docker-compose.yml docker-compose.override.yml; do
  curl -fsSL --retry 3 -o "$new/$f" "$from/$f"
done
gzip -dc "$new/images.tar.gz" | docker load
if [ -n "$(docker compose ps -q postgres 2>/dev/null || true)" ]; then ./backup.sh; fi
cp "$new/docker-compose.yml" "$new/docker-compose.override.yml" .
sed -i "s/^AVALON_VERSION=.*/AVALON_VERSION=$version/" .env
[ "${2:-}" = --load-only ] || docker compose up -d --wait --remove-orphans
