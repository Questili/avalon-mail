import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

vi.mock('../db.js', () => ({ query: vi.fn(), pool: {} }));
import { query } from '../db.js';
import { labelsForMessages, listLabels, setLabel } from './labels.js';
import { labelCondition } from '../../routes/search.js';

vi.mock('../../middleware/auth.js', () => ({ requireAuth: vi.fn() }));

const migration = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../migrations/0079_tags.sql'), 'utf8');
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const USER = id(1), OTHER = id(2), GMAIL = id(10), TURBIFY = id(11), OTHERS_GMAIL = id(12);
const G1 = id(20), T1 = id(21), G_WORK_ONLY = id(22), G1_WORK = id(23);

describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('labels across inboxes (PostgreSQL)', () => {
  let db;
  const schema = `labels_test_${process.pid}`;
  // A mail server that does what Gmail does with a copy, a move and an expunge.
  const imap = {
    ensureFolder: vi.fn(async (_account, path) => ({ path, created: true })),
    copyMessage: vi.fn(async (accountId, uid, from, to) => {
      await db.query(`INSERT INTO messages (account_id, folder, uid, message_id)
        SELECT account_id, $4, uid + 1000, message_id FROM messages WHERE account_id = $1 AND uid = $2 AND folder = $3`, [accountId, uid, from, to]);
      return uid + 1000;
    }),
    removeMessageCopy: vi.fn((accountId, uid, folder) => db.query('DELETE FROM messages WHERE account_id = $1 AND uid = $2 AND folder = $3', [accountId, uid, folder])),
    moveMessage: vi.fn(),
  };
  const row = async (messageId) => (await db.query('SELECT id, account_id, uid::int, folder, message_id FROM messages WHERE id = $1', [messageId])).rows[0];
  const names = async (messageId) => ((await labelsForMessages(USER, [messageId]))[messageId] || []).map((label) => label.name);
  const search = async (name, scope = {}) => (await db.query(
    `SELECT m.id FROM messages m JOIN email_accounts a ON a.id = m.account_id
      WHERE a.user_id = $3 AND ${labelCondition(1, 2, scope)} ORDER BY m.id`, [name, [GMAIL], USER]
  )).rows.map((r) => r.id);

  beforeAll(async () => {
    db = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await db.connect();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}; SET search_path TO ${schema}, public`);
    await db.query(`
      CREATE TABLE users (id uuid PRIMARY KEY);
      CREATE TABLE email_accounts (id uuid PRIMARY KEY, user_id uuid REFERENCES users(id), imap_host text, oauth_provider text,
        enabled boolean DEFAULT true, folder_mappings jsonb DEFAULT '{}');
      CREATE TABLE folders (account_id uuid, path text, name text, delimiter text, special_use text, no_select boolean DEFAULT false, UNIQUE (account_id, path));
      CREATE TABLE messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid REFERENCES email_accounts(id), folder text, uid bigint,
        message_id text, is_deleted boolean DEFAULT false, UNIQUE (account_id, uid, folder));
      INSERT INTO users VALUES ('${USER}'), ('${OTHER}');
      INSERT INTO email_accounts (id, user_id, imap_host) VALUES
        ('${GMAIL}', '${USER}', 'imap.gmail.com'), ('${TURBIFY}', '${USER}', 'imap.bizmail.yahoo.com'), ('${OTHERS_GMAIL}', '${OTHER}', 'imap.gmail.com')`);
    await db.query(migration);
    query.mockImplementation((sql, params) => db.query(sql, params));
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    await db.query(`TRUNCATE folders, messages, message_tags, tag_definitions CASCADE;
      INSERT INTO folders (account_id, path, name, special_use, no_select) VALUES
        ('${GMAIL}', 'INBOX', 'INBOX', '\\Inbox', false), ('${GMAIL}', '[Gmail]', '[Gmail]', null, true),
        ('${GMAIL}', '[Gmail]/All Mail', 'All Mail', '\\All', false), ('${GMAIL}', '[Gmail]/Important', 'Important', null, false),
        ('${GMAIL}', 'Work', 'Work', null, false), ('${TURBIFY}', 'Clients', 'Clients', null, false),
        ('${OTHERS_GMAIL}', 'Secret', 'Secret', null, false);
      INSERT INTO messages (id, account_id, folder, uid, message_id) VALUES
        ('${G1}', '${GMAIL}', 'INBOX', 1, '<g1@x>'), ('${G1_WORK}', '${GMAIL}', 'Work', 5, '<g1@x>'),
        ('${G_WORK_ONLY}', '${GMAIL}', 'Work', 6, '<g2@x>'), ('${T1}', '${TURBIFY}', 'INBOX', 1, '<t1@x>')`);
  });
  afterAll(async () => {
    await db?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db?.end();
  });

  it('lists Gmail labels, not Gmail\'s mailboxes, another server\'s folders or another user\'s labels', async () => {
    expect(await listLabels(USER)).toMatchObject([{ name: 'Work', own: false, accountIds: [GMAIL] }]);
    expect(await names(G1)).toEqual(['Work']);
    expect(await names(T1)).toEqual([]);
  });

  it('puts one label on mail in both kinds of inbox, and finds each email once', async () => {
    const result = await setLabel(imap, USER, [await row(G1), await row(T1)], 'Invoices', true);
    expect(result).toMatchObject({ failed: 0, created: [GMAIL], folders: [{ accountId: GMAIL, folder: 'Invoices' }] });
    expect(result.messageIds.sort()).toEqual([G1, T1, G1_WORK].sort());
    expect((await names(G1)).sort()).toEqual(['Invoices', 'Work']);
    expect(await names(T1)).toEqual(['Invoices']);
    expect(await listLabels(USER)).toMatchObject([{ name: 'Invoices', own: true, accountIds: [GMAIL] }, { name: 'Work' }]);
    expect(await search('invoices')).toHaveLength(2);
    expect(await search('invoices', { folderScope: 'inbox' })).toEqual(expect.arrayContaining([G1, T1]));
    expect(await search('work')).toEqual([G_WORK_ONLY, G1_WORK].sort());
  });

  it('matches a Gmail label whatever its case instead of making a second one', async () => {
    await db.query(`DELETE FROM messages WHERE id = '${G1_WORK}'`);
    await setLabel(imap, USER, [await row(G1)], 'WORK', true);
    expect(imap.ensureFolder).toHaveBeenCalledTimes(1);
    expect(imap.ensureFolder.mock.calls[0][1]).toBe('Work');
    expect(await names(G1)).toEqual(['Work']);
  });

  it('takes a label off, and keeps an archived email whose label was its only folder', async () => {
    await setLabel(imap, USER, [await row(G1)], 'Work', false);
    expect(imap.moveMessage).not.toHaveBeenCalled();
    expect(await names(G1)).toEqual([]);
    expect(await row(G1)).toBeTruthy();

    await setLabel(imap, USER, [await row(G_WORK_ONLY)], 'Work', false);
    expect(imap.moveMessage).toHaveBeenCalledWith(expect.objectContaining({ id: GMAIL }), 6, 'Work', '[Gmail]/All Mail');
  });

  it('counts what the mail server refused and leaves the rest labeled', async () => {
    imap.copyMessage.mockRejectedValueOnce(new Error('offline'));
    const result = await setLabel(imap, USER, [await row(G1), await row(T1)], 'Later', true);
    expect(result.failed).toBe(1);
    expect(await names(T1)).toEqual(['Later']);
    expect(await names(G1)).toEqual(['Work']);
  });
});
