import { query, withTransaction } from '../db.js';
import { ALL } from './labels.js';
import { hexId } from './message.js';

// The (label, uid) numbering of a Gmail account: see migration 0087. Every write happens in one
// transaction under the account's row lock, so two writers cannot hand out the same uid.

const CHUNK = 5000;
const SYSTEM_FLAGS = new Set(['\\seen', '\\flagged', '\\recent', '\\deleted', '\\draft']);

const labelRow = (row) => row && {
  labelId: row.label_id, uidValidity: Number(row.uid_validity), uidNext: Number(row.uid_next),
  highestModseq: BigInt(row.highest_modseq), listedAt: row.listed_at ? new Date(row.listed_at) : null,
};

export async function loadAccountState(accountId) {
  // Counting starts above every modseq the folders remember from IMAP, or the app would take our
  // changes for ones it has already seen.
  await query(
    `INSERT INTO gmail_accounts (account_id, modseq)
     SELECT $1, 1 + COALESCE(max(GREATEST(highest_modseq, status_synced_modseq, server_highest_modseq)), 0) FROM folders WHERE account_id = $1
     ON CONFLICT DO NOTHING`, [accountId]);
  const { rows: [row] } = await query('SELECT history_id FROM gmail_accounts WHERE account_id = $1', [accountId]);
  return { historyId: row?.history_id ?? null };
}

export const saveHistoryId = (accountId, historyId, db = { query }) =>
  db.query('UPDATE gmail_accounts SET history_id = $2 WHERE account_id = $1', [accountId, String(historyId)]);

export async function loadLabels(accountId) {
  const { rows } = await query('SELECT * FROM gmail_labels WHERE account_id = $1', [accountId]);
  return new Map(rows.map((row) => [row.label_id, labelRow(row)]));
}

export const dropLabel = (accountId, labelId) => withTransaction(async (db) => {
  await db.query('DELETE FROM gmail_uids WHERE account_id = $1 AND label_id = $2', [accountId, labelId]);
  await db.query('DELETE FROM gmail_labels WHERE account_id = $1 AND label_id = $2', [accountId, labelId]);
});

// The label's row, made on first use. An account that was on IMAP before already has this folder's
// mail stored under Gmail's IMAP uids, each with its Gmail id: those numbers are taken over as they
// are, so nothing is downloaded twice and snoozes, tags and open tabs keep pointing at their mail.
export async function ensureLabel(accountId, labelId, path) {
  const existing = await query('SELECT * FROM gmail_labels WHERE account_id = $1 AND label_id = $2', [accountId, labelId]);
  if (existing.rows[0]) return labelRow(existing.rows[0]);
  return withTransaction(async (db) => {
    await db.query('SELECT 1 FROM gmail_accounts WHERE account_id = $1 FOR UPDATE', [accountId]);
    const again = await db.query('SELECT * FROM gmail_labels WHERE account_id = $1 AND label_id = $2', [accountId, labelId]);
    if (again.rows[0]) return labelRow(again.rows[0]);
    const { rows: [folder] } = await db.query(
      'SELECT uid_validity, server_uid_next, server_uid_validity FROM folders WHERE account_id = $1 AND path = $2', [accountId, path]);
    let validity = Number(folder?.uid_validity) || 0;
    const { rows: [held] } = await db.query(
      `SELECT max(uid) AS top, count(*) FILTER (WHERE provider_msgid ~ '^[0-9]+$') AS known
       FROM messages WHERE account_id = $1 AND folder = $2`, [accountId, path]);
    const adopted = Number(held.known);
    let uidNext = Number(held.top || 0) + 1;
    if (validity && String(folder.server_uid_validity) === String(validity)) uidNext = Math.max(uidNext, Number(folder.server_uid_next) || 1);
    // No two labels of an account share a uidvalidity. When labels trade names, that is how the app
    // sees that the mail it stored under a name is not this label's.
    const { rows: [others] } = await db.query(
      'SELECT max(uid_validity) AS top, COALESCE(bool_or(uid_validity = $2), false) AS taken FROM gmail_labels WHERE account_id = $1', [accountId, validity]);
    if (!validity || !adopted || others.taken) validity = Math.max(Math.floor(Date.now() / 1000), validity + 1, Number(others.top || 0) + 1);
    const { rows: [row] } = await db.query(
      `INSERT INTO gmail_labels (account_id, label_id, uid_validity, uid_next) VALUES ($1, $2, $3, $4) RETURNING *`,
      [accountId, labelId, validity, uidNext]);
    if (adopted) {
      const { rows } = await db.query(
        `SELECT DISTINCT ON (provider_msgid) uid, provider_msgid, is_read, is_starred, flags
         FROM messages WHERE account_id = $1 AND folder = $2 AND provider_msgid ~ '^[0-9]+$'
         ORDER BY provider_msgid, uid DESC`, [accountId, path]);
      await insertRows(db, accountId, rows.map((message) => ({
        labelId, uid: Number(message.uid), gmailId: hexId(message.provider_msgid),
        seen: message.is_read, flagged: message.is_starred,
        flags: (Array.isArray(message.flags) ? message.flags : []).filter((flag) => typeof flag === 'string' && !SYSTEM_FLAGS.has(flag.toLowerCase())),
      })), 1);
    }
    return labelRow(row);
  });
}

async function insertRows(db, accountId, rows, modseq) {
  for (let i = 0; i < rows.length; i += CHUNK) {
    const part = rows.slice(i, i + CHUNK);
    await db.query(
      `INSERT INTO gmail_uids (account_id, label_id, uid, gmail_id, seen, flagged, flags, own_message_id, modseq)
       SELECT $1, r.label_id, r.uid, r.gmail_id, r.seen, r.flagged, ARRAY(SELECT jsonb_array_elements_text(r.flags)), r.own_message_id, $3
       FROM jsonb_to_recordset($2::jsonb) AS r(label_id text, uid bigint, gmail_id text, seen boolean, flagged boolean, flags jsonb, own_message_id text)`,
      [accountId, JSON.stringify(part.map((row) => ({
        label_id: row.labelId, uid: row.uid, gmail_id: row.gmailId, seen: !!row.seen, flagged: !!row.flagged,
        flags: row.flags || [], own_message_id: row.ownMessageId || null,
      }))), modseq]);
  }
}

// Runs `change` with the account locked and one new modseq for everything it touches. It returns
// what changed per label: Map labelId -> { added, removed, flags }.
async function write(accountId, change) {
  return withTransaction(async (db) => {
    const { rows: [state] } = await db.query(
      'UPDATE gmail_accounts SET modseq = modseq + 1 WHERE account_id = $1 RETURNING modseq', [accountId]);
    if (!state) throw new Error('Account deleted');
    const changes = new Map();
    const note = (labelId, what, count = 1) => {
      if (!changes.has(labelId)) changes.set(labelId, { added: 0, removed: 0, flags: 0 });
      changes.get(labelId)[what] += count;
    };
    await change(db, state.modseq, note);
    if (changes.size) {
      await db.query('UPDATE gmail_labels SET highest_modseq = $3 WHERE account_id = $1 AND label_id = ANY($2)',
        [accountId, [...changes.keys()], state.modseq]);
    }
    return changes;
  });
}

async function takeUids(db, accountId, labelId, count) {
  const { rows: [row] } = await db.query(
    'UPDATE gmail_labels SET uid_next = uid_next + $3 WHERE account_id = $1 AND label_id = $2 RETURNING uid_next - $3 AS first',
    [accountId, labelId, count]);
  return row ? Number(row.first) : null;
}

// Messages held under a label that are not among `ids`.
export async function notIn(accountId, labelId, ids) {
  const { rows } = await query(
    'SELECT gmail_id FROM gmail_uids WHERE account_id = $1 AND label_id = $2 AND NOT gmail_id = ANY($3) ORDER BY uid', [accountId, labelId, ids]);
  return rows.map((row) => row.gmail_id);
}

export async function hasFolderOutside(accountId, paths) {
  const { rows } = await query('SELECT 1 FROM folders WHERE account_id = $1 AND NOT path = ANY($2) LIMIT 1', [accountId, paths]);
  return rows.length > 0;
}

// The app's own rows under these uids that belong to another message than `rows` says.
export async function misnamed(accountId, path, rows) {
  const { rows: stored } = await query(
    `SELECT uid, provider_msgid FROM messages WHERE account_id = $1 AND folder = $2 AND uid = ANY($3::bigint[]) AND provider_msgid ~ '^[0-9]+$'`,
    [accountId, path, rows.map((row) => row.uid)]);
  const known = new Map(stored.map((row) => [Number(row.uid), hexId(row.provider_msgid)]));
  return rows.filter((row) => known.has(row.uid) && known.get(row.uid) !== row.gmailId);
}

// A complete listing of one label, newest first. Messages in `except` changed while it was made: the
// caller applies their state right after, so here they are only numbered, never dropped or updated.
// On the first listing after a takeover, mail older than the newest message the app
// already had is old, not new: it is numbered first, and the folder told to announce only the rest.
export function applyListing(accountId, labelId, { ids: found, unread, starred, except = new Set() }, { path }) {
  const ids = [...new Set(found)];
  return write(accountId, async (db, modseq, note) => {
    const { rows: [label] } = await db.query('SELECT listed_at, uid_validity FROM gmail_labels WHERE account_id = $1 AND label_id = $2', [accountId, labelId]);
    if (!label) return;
    const { rows: all } = await db.query('SELECT uid, gmail_id, seen, flagged FROM gmail_uids WHERE account_id = $1 AND label_id = $2', [accountId, labelId]);
    const rows = all.filter((row) => !except.has(row.gmail_id));
    const held = new Set(all.map((row) => row.gmail_id));
    const listed = new Set(ids);

    const gone = rows.filter((row) => !listed.has(row.gmail_id)).map((row) => row.gmail_id);
    if (gone.length) {
      await db.query('DELETE FROM gmail_uids WHERE account_id = $1 AND label_id = $2 AND gmail_id = ANY($3)', [accountId, labelId, gone]);
      note(labelId, 'removed', gone.length);
    }

    const state = (id) => ({ seen: !unread.has(id), flagged: starred.has(id) });
    const drifted = rows.filter((row) => listed.has(row.gmail_id)
      && (row.seen === unread.has(row.gmail_id) || row.flagged !== starred.has(row.gmail_id)));
    for (let i = 0; i < drifted.length; i += CHUNK) {
      const part = drifted.slice(i, i + CHUNK).map((row) => ({ gmail_id: row.gmail_id, ...state(row.gmail_id) }));
      await db.query(
        `UPDATE gmail_uids g SET seen = r.seen, flagged = r.flagged, modseq = $4
         FROM jsonb_to_recordset($3::jsonb) AS r(gmail_id text, seen boolean, flagged boolean)
         WHERE g.account_id = $1 AND g.label_id = $2 AND g.gmail_id = r.gmail_id`,
        [accountId, labelId, JSON.stringify(part), modseq]);
      note(labelId, 'flags', part.length);
    }

    const missing = ids.filter((id) => !held.has(id)).reverse(); // oldest first
    if (missing.length) {
      const first = await takeUids(db, accountId, labelId, missing.length);
      await insertRows(db, accountId, missing.map((id, index) => ({ labelId, uid: first + index, gmailId: id, ...state(id) })), modseq);
      note(labelId, 'added', missing.length);
      if (!label.listed_at && all.length) {
        const newest = ids.findIndex((id) => held.has(id));
        const older = newest < 0 ? 0 : ids.slice(newest).filter((id) => !held.has(id)).length;
        await db.query(
          `UPDATE folders SET notify_from_uid = GREATEST($3, CASE WHEN notify_uid_validity = $4 THEN notify_from_uid END), notify_uid_validity = $4
           WHERE account_id = $1 AND path = $2`, [accountId, path, first + older, label.uid_validity]);
      }
    }
    await db.query('UPDATE gmail_labels SET listed_at = NOW() WHERE account_id = $1 AND label_id = $2', [accountId, labelId]);
  });
}

// Brings the rows of these messages to a known state, whatever they were: `under` is where each is
// shown now, null for a message that no longer exists. Applying the same state twice does nothing,
// so our own changes coming back through the history do no harm.
export function applyStates(accountId, states, { historyId } = {}) {
  return write(accountId, async (db, modseq, note) => {
    const ids = [...states.keys()];
    const { rows } = ids.length
      ? await db.query('SELECT label_id, gmail_id, seen, flagged, flags FROM gmail_uids WHERE account_id = $1 AND gmail_id = ANY($2)', [accountId, ids])
      : { rows: [] };
    const held = new Map(ids.map((id) => [id, new Map()]));
    for (const row of rows) held.get(row.gmail_id).set(row.label_id, row);

    const wanted = new Map(); // labelId -> rows to add
    for (const [id, state] of states) {
      const now = held.get(id);
      const under = new Set(state?.under || []);
      if (state?.inAll && now.has(ALL)) under.add(ALL);
      const leave = [...now.keys()].filter((labelId) => !under.has(labelId));
      if (leave.length) {
        await db.query('DELETE FROM gmail_uids WHERE account_id = $1 AND gmail_id = $2 AND label_id = ANY($3)', [accountId, id, leave]);
        for (const labelId of leave) note(labelId, 'removed');
      }
      if (!state) continue;
      const kept = now.values().next().value?.flags;
      const stay = [...now.values()].filter((row) => under.has(row.label_id));
      if (stay.some((row) => row.seen !== state.seen || row.flagged !== state.flagged)) {
        await db.query('UPDATE gmail_uids SET seen = $3, flagged = $4, modseq = $5 WHERE account_id = $1 AND gmail_id = $2',
          [accountId, id, state.seen, state.flagged, modseq]);
        for (const row of stay) note(row.label_id, 'flags');
      }
      for (const labelId of under) {
        if (now.has(labelId)) continue;
        if (!wanted.has(labelId)) wanted.set(labelId, []);
        wanted.get(labelId).push({ labelId, gmailId: id, seen: state.seen, flagged: state.flagged, flags: state.flags || kept, ownMessageId: state.ownMessageId });
      }
    }
    // A label not listed yet gets nothing added: its first listing numbers all of it in order, so
    // that old mail which changes meanwhile does not end up among the new.
    const { rows: waiting } = await db.query(
      'SELECT label_id FROM gmail_labels WHERE account_id = $1 AND listed_at IS NULL AND label_id <> $2', [accountId, ALL]);
    for (const { label_id: labelId } of waiting) wanted.delete(labelId);
    for (const [labelId, add] of wanted) {
      const first = await takeUids(db, accountId, labelId, add.length);
      if (first == null) continue;
      // Gmail ids grow with time, so mail that arrived together is numbered in order.
      add.sort((a, b) => (a.gmailId.length - b.gmailId.length) || (a.gmailId < b.gmailId ? -1 : 1));
      await insertRows(db, accountId, add.map((row, index) => ({ ...row, uid: first + index })), modseq);
      note(labelId, 'added', add.length);
    }
    if (historyId) await saveHistoryId(accountId, historyId, db);
  });
}

export function applyLocalFlags(accountId, labelId, uids, flags, add) {
  return write(accountId, async (db, modseq, note) => {
    const { rowCount } = await db.query(
      `UPDATE gmail_uids g SET modseq = $5, flags = CASE WHEN $6 THEN ARRAY(SELECT DISTINCT unnest(g.flags || $4::text[]))
         ELSE ARRAY(SELECT f FROM unnest(g.flags) f WHERE NOT f = ANY($4::text[])) END
       WHERE account_id = $1 AND label_id = $2 AND uid = ANY($3::bigint[])`,
      [accountId, labelId, uids, flags, modseq, add]);
    if (rowCount) note(labelId, 'flags', rowCount);
  });
}

export async function snapshot(accountId, labelId) {
  const { rows: [row] } = await query(
    `SELECT l.*, (SELECT count(*) FROM gmail_uids u WHERE u.account_id = l.account_id AND u.label_id = l.label_id) AS messages,
       (SELECT count(*) FROM gmail_uids u WHERE u.account_id = l.account_id AND u.label_id = l.label_id AND NOT u.seen) AS unseen
     FROM gmail_labels l WHERE l.account_id = $1 AND l.label_id = $2`, [accountId, labelId]);
  return row && { ...labelRow(row), messages: Number(row.messages), unseen: Number(row.unseen) };
}

// IMAP's sequence-set, as ranges. '*' is the highest uid in the mailbox, so '900:*' always names at
// least the last message, as RFC 3501 has it.
export function parseRange(range) {
  return String([].concat(range).join(',')).split(',').filter((part) => part.trim()).map((part) => {
    const ends = part.trim().split(':').map((end) => (end === '*' ? null : Number(end)));
    if (ends.length > 2 || ends.some((end) => end !== null && !Number.isSafeInteger(end))) throw new Error(`Bad message range ${part}`);
    const [a, b = a] = ends;
    return a !== null && b !== null && a > b ? [b, a] : a === null && b !== null ? [b, a] : [a, b];
  });
}

export async function rowsIn(accountId, labelId, { range, seen, flagged, changedSince, gmailIds, flag } = {}) {
  const params = [accountId, labelId];
  const where = ['account_id = $1', 'label_id = $2'];
  if (range !== undefined) {
    const exact = [];
    const spans = [];
    for (const [low, high] of parseRange(range)) {
      if (low !== null && low === high) { exact.push(low); continue; }
      const top = '(SELECT max(uid) FROM gmail_uids WHERE account_id = $1 AND label_id = $2)';
      if (low === null) { spans.push(`uid = ${top}`); continue; }
      params.push(low);
      if (high === null) { spans.push(`uid >= LEAST($${params.length}::bigint, ${top})`); continue; }
      params.push(high);
      spans.push(`uid BETWEEN $${params.length - 1} AND $${params.length}`);
    }
    if (exact.length) { params.push(exact); spans.push(`uid = ANY($${params.length}::bigint[])`); }
    if (!spans.length) return [];
    where.push(`(${spans.join(' OR ')})`);
  }
  if (seen !== undefined) { params.push(seen); where.push(`seen = $${params.length}`); }
  if (flagged !== undefined) { params.push(flagged); where.push(`flagged = $${params.length}`); }
  if (flag !== undefined) { params.push(flag); where.push(`$${params.length} = ANY(flags)`); }
  if (changedSince !== undefined) { params.push(String(changedSince)); where.push(`modseq > $${params.length}::bigint`); }
  if (gmailIds !== undefined) { params.push(gmailIds); where.push(`gmail_id = ANY($${params.length})`); }
  const { rows } = await query(
    `SELECT uid, gmail_id, seen, flagged, flags, modseq, own_message_id FROM gmail_uids WHERE ${where.join(' AND ')} ORDER BY uid`, params);
  return rows.map((row) => ({
    uid: Number(row.uid), gmailId: row.gmail_id, seen: row.seen, flagged: row.flagged,
    flags: row.flags, modseq: BigInt(row.modseq), ownMessageId: row.own_message_id,
  }));
}

// Due for a new listing. NULL stays for labels never listed at all.
export const forgetListings = (accountId) =>
  query("UPDATE gmail_labels SET listed_at = 'epoch' WHERE account_id = $1 AND listed_at IS NOT NULL", [accountId]);

// What our rows say about these messages: Map gmail id -> { labels, seen, flagged }.
export async function labelsOf(accountId, gmailIds) {
  const { rows } = await query(
    `SELECT gmail_id, array_agg(label_id) AS labels, bool_and(seen) AS seen, bool_or(flagged) AS flagged
     FROM gmail_uids WHERE account_id = $1 AND gmail_id = ANY($2) GROUP BY gmail_id`, [accountId, gmailIds]);
  return new Map(rows.map((row) => [row.gmail_id, row]));
}

export async function gmailIdOfMessage(accountId, messageId) {
  const { rows: [row] } = await query(
    `SELECT provider_msgid FROM messages WHERE account_id = $1 AND message_id = ANY($2) AND provider_msgid ~ '^[0-9]+$' LIMIT 1`,
    [accountId, [`<${messageId}>`, messageId]]);
  return row ? hexId(row.provider_msgid) : null;
}
