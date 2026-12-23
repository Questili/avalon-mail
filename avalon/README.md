# Avalon Flow mail

A rebranded copy of [MailFlow](https://github.com/maathimself/mailflow) by maathimself, under the
same [AGPL-3.0 licence](../LICENSE). Modified by Questili since 23 December 2026: the name, logo,
layout, colours and font, and the source link.

The app's look is edited in `frontend/src` on this branch, so a MailFlow release can conflict there;
run `npm test` in `frontend` after merging. The name stays MailFlow in the source: `avalon/brand.mjs`
writes the renamed copy that the images are built from, and stops when a release has moved something
it changes.

## What differs from MailFlow

- AI is hidden. `AI_SHOWN` in `frontend/src/utils/features.js` brings back every AI control.
- Labels work across all inboxes (`backend/src/services/tags/labels.js`). On Gmail a label is Gmail's
  own; on every other server it is a MailFlow tag. The two are joined by name.
- New users get a guided "add your inboxes" screen (`frontend/src/setup`) with Turbify business mail
  built in, and a guide to send them, `frontend/public/guide.html`.
- Google sign-in uses the old Avalon app's client, from `GOOGLE_*` in the server's `.env`. Its callback,
  `https://mail.avalonflow.com/oauth/google/callback`, has to be listed on that client in Google Cloud.
- Google sign-ins ask only for `gmail.modify`, `openid`, `email` and `profile`, the scopes that client is verified
  for, so those inboxes run on the Gmail API and never on IMAP or SMTP. `backend/src/services/gmail` puts the API
  behind the part of imapflow's client the engine uses, and keeps the uids Gmail lacks (migration 0087). What
  follows from it: a first load runs at about 240 messages a minute, Google's quota; mail in Trash cannot be deleted
  for good; Gmail gives sent mail its own Message-ID, which is read back after sending. Gmail with an app password
  still uses IMAP.

## Update to a new MailFlow release

```bash
git fetch upstream --tags
git merge v4.9.0
node avalon/brand.mjs ../avalon-mail-build
git tag avalon-v4.9.0-1 && git push origin avalon avalon-v4.9.0-1
```

When the "Avalon Flow images" workflow is done, on the server:

```bash
cd /opt/avalon-mail && sudo ./update.sh 4.9.0-1
```

It backs up the database first. MailFlow migrates the database on start, so going back to an older
version means restoring that backup too.

## Server files

`/opt/avalon-mail` holds the two compose files from the release, `backup.sh` and `update.sh` from
`avalon/deploy`, and `.env`. Losing
`ENCRYPTION_KEY` from `.env` makes every saved mailbox password unreadable.

## Restore a backup

```bash
cd /opt/avalon-mail
sudo docker compose stop backend
sudo docker compose exec -T postgres pg_restore -U mailflow -d mailflow --clean --if-exists < backups/avalon-YYYY-MM-DD.dump
sudo docker compose start backend
```
