# Avalon Flow mail

A rebranded copy of [MailFlow](https://github.com/maathimself/mailflow) by maathimself, under the
same [AGPL-3.0 licence](../LICENSE). Modified by Questili since 23 December 2026: the name, logo and
colours, and the source link.

MailFlow's files are unchanged here. `avalon/brand.mjs` writes the rebranded copy that the images
are built from, and stops when a MailFlow release has moved something it changes.

## Update to a new MailFlow release

```bash
git fetch upstream --tags
git merge v4.9.0
node avalon/brand.mjs ../avalon-mail-build
git tag avalon-v4.9.0-1 && git push origin avalon avalon-v4.9.0-1
```

When the "Avalon Flow images" workflow is done, on the server:

```bash
cd /opt/avalon-mail
sudo ./backup.sh
sudo sed -i 's/^AVALON_VERSION=.*/AVALON_VERSION=4.9.0-1/' .env
sudo docker compose pull && sudo docker compose up -d
```

Compare `docker-compose.ghcr.yml` with the server's `docker-compose.yml` on each update.

## Server files

`/opt/avalon-mail` holds MailFlow's `docker-compose.ghcr.yml` as `docker-compose.yml`, plus
`docker-compose.override.yml` and `backup.sh` from `avalon/deploy`, and `.env`. Losing
`ENCRYPTION_KEY` from `.env` makes every saved mailbox password unreadable.

## Restore a backup

```bash
cd /opt/avalon-mail
sudo docker compose stop backend
sudo docker compose exec -T postgres pg_restore -U mailflow -d mailflow --clean --if-exists < backups/avalon-YYYY-MM-DD.dump
sudo docker compose start backend
```
