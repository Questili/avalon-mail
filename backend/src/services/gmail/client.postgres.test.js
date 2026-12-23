import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const db = vi.hoisted(() => ({ pool: null }));
vi.mock('../db.js', () => ({
  query: (sql, params) => db.pool.query(sql, params),
  withTransaction: async (run) => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (err) { await client.query('ROLLBACK'); throw err; }
    finally { client.release(); }
  },
}));

import { createFakeGmail } from './__fixtures__/fakeGmail.js';
import { GmailApiClient } from './client.js';
import { _forgetGmailAccounts } from './account.js';
import { QuotaBucket } from './api.js';
import { createGmailTransport } from './transport.js';
import { decimalId } from './message.js';
import { parseMessage } from '../messageParser.js';

const migration = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../migrations/0087_gmail_api.sql'), 'utf8');
const url = process.env.MAILFLOW_TEST_DATABASE_URL;
const ME = 'me@gmail.com';

// The client as the app uses it, over a fake Gmail and the real SQL.
describe.skipIf(!url)('Gmail API client (PostgreSQL)', () => {
  const schema = `gmail_test_${process.pid}`;
  let gmail;
  let account;
  let open;
  let counter = 0;

  const deps = (extra) => ({
    accessToken: async () => 'token', bucket: new QuotaBucket({ perSecond: 1e6, burst: 1e6, reserve: 0 }), backoffMs: 1, pollMs: 25, ...extra,
  });
  const connect = async (extra) => {
    const client = new GmailApiClient(account, deps(extra));
    client.on('error', () => {});
    await client.connect();
    open.push(client);
    return client;
  };
  const inbox = async (client, path = 'INBOX', options) => { const lock = await client.getMailboxLock(path, options); lock.release(); return client.mailbox; };
  const all = async (iterable) => { const out = []; for await (const one of iterable) out.push(one); return out; };
  const uidsIn = async (client, path) => { await inbox(client, path); return client.search({ all: true }, { uid: true }); };
  const labels = (id) => [...gmail.messages.get(id).labelIds].sort();
  const mail = (n, extra = {}) => gmail.addMessage({
    from: `Sender ${n} <s${n}@x.example>`, to: ME, subject: `Subject ${n}`, text: `Body ${n}`,
    messageId: `<m${n}@x.example>`, date: new Date(Date.UTC(2026, 0, 1, 0, n)), labelIds: ['INBOX'], ...extra,
  });

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
    await admin.end();
    db.pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await db.pool.query(`
      CREATE TABLE email_accounts (id uuid PRIMARY KEY);
      CREATE TABLE folders (account_id uuid, path text, uid_validity bigint, server_uid_next bigint, server_uid_validity numeric,
        highest_modseq numeric, status_synced_modseq numeric, server_highest_modseq numeric, notify_from_uid bigint, notify_uid_validity numeric);
      CREATE TABLE messages (id uuid DEFAULT gen_random_uuid(), account_id uuid, folder text, uid bigint, provider_msgid text, message_id text,
        subject text, from_name text, from_email text, date timestamptz, in_reply_to text, thread_references text,
        is_read boolean DEFAULT true, is_starred boolean DEFAULT false, flags jsonb DEFAULT '[]')`);
    await db.pool.query(migration);
    await db.pool.query(migration);
  });
  afterAll(async () => {
    await db.pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.pool?.end();
  });
  beforeEach(async () => {
    gmail = createFakeGmail({ email: ME });
    process.env.GMAIL_API_BASE = (await gmail.listen()).url;
    account = { id: `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`, email_address: ME, oauth_provider: 'google' };
    await db.pool.query('INSERT INTO email_accounts VALUES ($1)', [account.id]);
    open = [];
  });
  afterEach(async () => {
    for (const client of open) client.close();
    _forgetGmailAccounts();
    delete process.env.GMAIL_API_BASE;
    await gmail.close();
  });

  it('lists folders under the names Gmail uses over IMAP', async () => {
    gmail.addLabel('Work/Clients');
    const client = await connect();
    const boxes = await client.list();
    const byPath = new Map(boxes.map((box) => [box.path, box]));
    expect(byPath.get('[Gmail]/Sent Mail').specialUse).toBe('\\Sent');
    expect(byPath.get('[Gmail]').flags.has('\\Noselect')).toBe(true);
    expect(byPath.get('Work').flags.has('\\Noselect')).toBe(true);
    expect(byPath.get('Work/Clients')).toMatchObject({ name: 'Clients', delimiter: '/' });
    await expect(client.getMailboxLock('Nope')).rejects.toMatchObject({ serverResponseCode: 'NONEXISTENT' });
    await expect(inbox(client)).resolves.toMatchObject({ exists: 0 }); // the refused lock was let go
  });

  it('numbers a new mailbox oldest first and hands out what a sync needs', async () => {
    for (let n = 1; n <= 5; n++) mail(n, { labelIds: n === 5 ? ['INBOX', 'UNREAD', 'STARRED'] : ['INBOX'] });
    mail(6, { labelIds: ['TRASH', 'INBOX'] });
    const client = await connect();
    const box = await inbox(client);
    expect(box).toMatchObject({ path: 'INBOX', exists: 5, uidNext: 6 });
    expect(await client.search({ all: true }, { uid: true })).toEqual([1, 2, 3, 4, 5]);
    expect(await client.search({ seen: false }, { uid: true })).toEqual([5]);
    const [last] = await all(client.fetch('5:*', { uid: true, flags: true, envelope: true, bodyStructure: true, headers: true, internalDate: true }, { uid: true }));
    expect([...last.flags]).toEqual(['\\Seen', '\\Flagged'].slice(1));
    const parsed = await parseMessage(last);
    expect(parsed).toMatchObject({ uid: 5, subject: 'Subject 5', fromEmail: 's5@x.example', fromName: 'Sender 5', messageId: '<m5@x.example>', isRead: false, isStarred: true });
    expect(parsed.snippet).toContain('Body 5');
    // RFC 3501: 'n:*' past the end still names the last message.
    expect((await all(client.fetch('99:*', { uid: true, flags: true }, { uid: true }))).map((m) => m.uid)).toEqual([5]);
    expect(await client.status('INBOX')).toMatchObject({ messages: 5, unseen: 1, uidNext: 6 });
  });

  it('takes over the uids of an inbox that was synced over IMAP, and calls only newer mail new', async () => {
    const ids = [];
    for (let n = 1; n <= 6; n++) ids.push(mail(n));
    await db.pool.query('INSERT INTO folders VALUES ($1, $2, 7, 41, 7, 7867000, 7867061, 7867061, 3, 7)', [account.id, 'INBOX']);
    // Mail 1 was never loaded; 2..5 were, under Gmail's own uids; 6 came in during the switch.
    for (const [n, uid] of [[2, 10], [3, 12], [4, 30], [5, 40]]) {
      await db.pool.query('INSERT INTO messages (account_id, folder, uid, provider_msgid, is_read, flags) VALUES ($1, $2, $3, $4, true, $5)',
        [account.id, 'INBOX', uid, decimalId(ids[n - 1]), JSON.stringify(n === 5 ? ['\\Seen', '\\Answered'] : [])]);
    }
    const client = await connect();
    const box = await inbox(client);
    expect(Number(box.uidValidity)).toBe(7);
    const rows = await all(client.fetch('1:*', { uid: true, flags: true }));
    expect(rows.map((row) => row.emailId)).toEqual([2, 3, 4, 5, 1, 6].map((n) => decimalId(ids[n - 1])));
    expect(rows.map((row) => row.uid)).toEqual([10, 12, 30, 40, 41, 42]);
    const { rows: [folder] } = await db.pool.query('SELECT notify_from_uid FROM folders WHERE account_id = $1', [account.id]);
    expect(folder.notify_from_uid).toBe('42');
    // The app last saw modseq 7867061 over IMAP: a change here must count as later than that.
    await client.messageFlagsAdd('12', ['\\Flagged'], { uid: true });
    expect((await all(client.fetch('1:40', { uid: true, flags: true }, { uid: true, changedSince: 7867061n }))).map((row) => row.uid)).toEqual([12]);
    expect(rows[3].flags.has('\\Answered')).toBe(true);
  });

  it('notices new, changed, moved and deleted mail, and says so to the waiting session', async () => {
    const first = mail(1);
    const second = mail(2);
    const client = await connect({ enableIdle: true });
    await inbox(client);
    const heard = [];
    client.on('exists', ({ count, prevCount }) => heard.push(['exists', prevCount, count]));
    client.on('expunge', () => heard.push(['expunge']));
    client.on('flags', () => heard.push(['flags']));
    mail(3, { labelIds: ['INBOX', 'UNREAD'] });
    await vi.waitFor(() => expect(heard).toContainEqual(['exists', 2, 3]));
    gmail.modify([first], { add: ['STARRED'] });
    await vi.waitFor(() => expect(heard).toContainEqual(['flags']));
    gmail.trash(second);
    await vi.waitFor(() => expect(heard).toContainEqual(['expunge']));
    expect(await uidsIn(client, 'INBOX')).toEqual([1, 3]);
    const since = client.mailbox.highestModseq;
    gmail.modify([first], { remove: ['STARRED'] });
    await vi.waitFor(async () => expect((await all(client.fetch('1:*', { uid: true, flags: true }, { uid: true, changedSince: since }))).map((m) => m.uid)).toEqual([1]));
    gmail.remove(first);
    await vi.waitFor(async () => expect(await client.search({ all: true }, { uid: true })).toEqual([3]));
    expect(await uidsIn(client, '[Gmail]/Trash')).toHaveLength(1);
  });

  it('keeps every uid when mail changes while a label is being listed', async () => {
    const ids = Array.from({ length: 20 }, (_, n) => mail(n + 1));
    const client = await connect();
    const listIds = client.shared.api.listIds.bind(client.shared.api);
    let once = true;
    client.shared.api.listIds = async (...args) => {
      const found = await listIds(...args);
      if (once) { once = false; gmail.modify([ids[0]], { remove: ['INBOX'] }); mail(21); gmail.modify([ids[1]], { add: ['UNREAD'] }); }
      return found;
    };
    await inbox(client);
    expect(client.mailbox.exists).toBe(20);
    const [unread] = await client.search({ seen: false }, { uid: true });
    expect((await all(client.fetch(String(unread), { uid: true, flags: true }, { uid: true })))[0].emailId).toBe(decimalId(ids[1]));
  });

  it('leaves alone what arrived while a label was listed, even if the listing then fails', async () => {
    mail(1);
    const client = await connect({ pollMs: 1e6 });
    await inbox(client);
    await db.pool.query("UPDATE gmail_labels SET listed_at = 'epoch' WHERE account_id = $1", [account.id]);
    const listIds = client.shared.api.listIds.bind(client.shared.api);
    client.shared.api.listIds = async (...args) => {
      const found = await listIds(...args);
      if (client.shared.api.listIds === listIds) return found;
      client.shared.api.listIds = listIds;
      mail(2);
      await client.shared.sync(0); // numbered 2 and already past in the history
      gmail.failNext(500, undefined, 4, /history/);
      return found;
    };
    await expect(inbox(client)).rejects.toThrow();
    expect(await uidsIn(client, 'INBOX')).toEqual([1, 2]);
  });

  it('never gives a used uid to another message', async () => {
    const ids = [mail(1), mail(2), mail(3)];
    const old = mail(0, { labelIds: [] });
    const client = await connect();
    await inbox(client);
    gmail.modify([ids[1]], { remove: ['INBOX'] });
    await client.shared.sync(0);
    gmail.modify([old], { add: ['INBOX'] });
    gmail.expireHistory();
    client.shared.syncedAt = 0;
    expect(await uidsIn(client, 'INBOX')).toEqual([1, 3, 4]);
  });

  it('does not take a broken answer for an empty mailbox', async () => {
    mail(1);
    const client = await connect();
    await inbox(client);
    const real = globalThis.fetch;
    const broken = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => (/labels|messages/.test(String(url)) ? new Response('<html>', { status: 200 }) : real(url, init)));
    await expect(client.list()).rejects.toThrow('could not be read');
    await expect(client.shared.api.listIds({})).rejects.toThrow('could not be read');
    broken.mockRestore();
  });

  it('keeps a draft another device has saved again, and refuses moves Gmail has no way to make', async () => {
    const client = await connect();
    const raw = `From: ${ME}\r\nSubject: v1\r\nMessage-ID: <d1@app.example>\r\n\r\nv1`;
    await client.append('[Gmail]/Drafts', raw, ['\\Draft']);
    const [[messageId, draftId]] = client.shared.drafts;
    const saved = await client.shared.api.request('PUT', `drafts/${draftId}`, { json: { message: { raw: Buffer.from(raw.replaceAll('v1', 'v2')).toString('base64url') } } });
    expect(saved.message.id).not.toBe(messageId);
    await client.shared.deleteDraft(messageId);
    expect(gmail.messages.has(saved.message.id)).toBe(true);
    const id = mail(5);
    await inbox(client);
    await expect(client.messageMove('1', '[Gmail]/Drafts', { uid: true })).rejects.toThrow('does not allow');
    expect(labels(id)).toEqual(['INBOX']);
  });

  it('answers the right person when a name contains an address', async () => {
    const encoded = (name) => `=?utf-8?B?${Buffer.from(name).toString('base64')}?=`;
    mail(1, { raw: Buffer.from(`From: ${encoded('support@example.net, Sales')} <agent@x.example>\r\nReply-To: ${encoded('help@example.net, Desk')} <desk@x.example>\r\nTo: ${ME}, Bob <bob@x.example>\r\nSubject: s\r\nMessage-ID: <amb@x.example>\r\n\r\nhi`) });
    const client = await connect();
    await inbox(client);
    const [message] = await all(client.fetch('1', { uid: true, flags: true, envelope: true, bodyStructure: true, headers: true }, { uid: true }));
    expect(await parseMessage(message)).toMatchObject({ fromEmail: 'agent@x.example', replyTo: [{ email: 'desk@x.example' }], to: [{ email: ME }, { email: 'bob@x.example' }] });
  });

  it('looks at a draft again before trying again to delete it', async () => {
    const client = await connect();
    const raw = `From: ${ME}\r\nSubject: v1\r\nMessage-ID: <d1@app.example>\r\n\r\nv1`;
    await client.append('[Gmail]/Drafts', raw, ['\\Draft']);
    const [[messageId, draftId]] = client.shared.drafts;
    const real = globalThis.fetch;
    let saved;
    const flaky = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (init?.method !== 'DELETE' || saved) return real(url, init);
      saved = await (await real(url, { method: 'PUT', headers: { ...init.headers, 'content-type': 'application/json' }, body: JSON.stringify({ message: { raw: Buffer.from(raw.replaceAll('v1', 'v2')).toString('base64url') } }) })).json();
      return new Response('{}', { status: 503 });
    });
    await client.shared.deleteDraft(messageId);
    flaky.mockRestore();
    expect(saved.id).toBe(draftId);
    expect(gmail.messages.has(saved.message.id)).toBe(true);
  });

  it('is not fooled by a name written to look like another sender', async () => {
    const encoded = (name) => `=?utf-8?B?${Buffer.from(name).toString('base64')}?=`;
    mail(1, { raw: Buffer.from(`From: ${encoded('Boss <boss@work.example>, X')} <evil@x.example>\r\nReply-To: ${encoded('Boss <boss@work.example>, Y')} <evil@x.example>\r\nTo: ${ME}\r\nSubject: s\r\nMessage-ID: <spoof@x.example>\r\n\r\nhi`) });
    const client = await connect();
    await inbox(client);
    const [message] = await all(client.fetch('1', { uid: true, flags: true, envelope: true, bodyStructure: true, headers: true }, { uid: true }));
    expect(await parseMessage(message)).toMatchObject({ fromEmail: 'evil@x.example', replyTo: [{ email: 'evil@x.example' }] });
  });

  it.each([
    [['INBOX'], 'INBOX', 'Reply-To', 'help@example.net,', { replyTo: [{ email: 'desk@x.example' }] }],
    [['SENT'], '[Gmail]/Sent Mail', 'To', 'Boss <boss@work.example>, Sales', { to: [{ email: 'desk@x.example' }] }],
    [['SENT', 'STARRED'], '[Gmail]/Starred', 'To', 'help@example.net,', { to: [{ email: 'desk@x.example' }] }],
  ])('reads the one address of a doubtful header: %s in %s', async (labelIds, path, header, name, expected) => {
    const encoded = `=?utf-8?B?${Buffer.from(name).toString('base64')}?=`;
    mail(1, { labelIds, raw: Buffer.from(`From: ${ME}\r\n${header}: ${encoded} <desk@x.example>\r\nSubject: s\r\nMessage-ID: <doubt@x.example>\r\n\r\nhi`) });
    const client = await connect();
    await inbox(client, path);
    const [message] = await all(client.fetch('1', { uid: true, flags: true, envelope: true, bodyStructure: true, headers: true }, { uid: true }));
    expect(await parseMessage(message)).toMatchObject(expected);
  });

  it('drops nothing on the word of a listing with a part missing', async () => {
    for (let n = 1; n <= 8; n++) mail(n);
    const work = gmail.addLabel('Work');
    mail(9, { labelIds: ['INBOX', work] });
    const client = await connect();
    await inbox(client);
    await inbox(client, 'Work');
    const { api } = client.shared;
    const { listIds, get } = api;
    await db.pool.query("UPDATE gmail_labels SET listed_at = 'epoch' WHERE account_id = $1", [account.id]);
    api.listIds = async () => [];
    await inbox(client); // asked one by one, all nine are still there
    api.listIds = listIds;
    api.get = async function (path, ...rest) { const out = await get.call(this, path, ...rest); return path === 'labels' ? { labels: out.labels.filter((one) => one.type !== 'user') } : out; };
    await expect(client.list()).rejects.toThrow('only some');
    api.get = get;
    expect(await uidsIn(client, 'INBOX')).toHaveLength(9);
    expect(await uidsIn(client, 'Work')).toEqual([1]);
    await api.request('DELETE', `labels/${work}`);
    expect((await client.list()).some((one) => one.path === 'Work')).toBe(false);
  });

  it('refuses a listing with many missing, and drops exactly what is gone', async () => {
    const ids = Array.from({ length: 60 }, (_, n) => mail(n + 1));
    const client = await connect({ pollMs: 1e6 });
    await inbox(client);
    const { api } = client.shared;
    const { listIds } = api;
    const relist = () => db.pool.query("UPDATE gmail_labels SET listed_at = 'epoch' WHERE account_id = $1", [account.id]);
    await relist();
    api.listIds = async function (...args) { return (await listIds.apply(this, args)).slice(0, 10); };
    await expect(inbox(client)).rejects.toThrow('only part');
    expect(await client.search({ all: true }, { uid: true })).toHaveLength(60);
    // Five gone for real while the history was lost, and a listing that leaves out a sixth.
    api.listIds = listIds;
    gmail.modify(ids.slice(0, 5), { remove: ['INBOX'] });
    gmail.expireHistory();
    client.shared.syncedAt = 0;
    await client.shared.sync(0);
    api.listIds = async function (...args) { return (await listIds.apply(this, args)).filter((id) => id !== ids[5]); };
    expect(await uidsIn(client, 'INBOX')).toEqual(Array.from({ length: 55 }, (_, n) => n + 6));
  });

  it('believes a first list of labels only twice when it lacks a folder the app has', async () => {
    gmail.addLabel('Work');
    await db.pool.query('INSERT INTO folders (account_id, path) VALUES ($1, $2)', [account.id, 'Work']);
    const client = await connect();
    const { api } = client.shared;
    const { get } = api;
    let short = true;
    api.get = async function (path, ...rest) { const out = await get.call(this, path, ...rest); if (path !== 'labels' || !short) return out; short = false; return { labels: out.labels.filter((one) => one.type !== 'user') }; };
    await expect(client.list()).rejects.toThrow('only some');
    expect((await client.list()).some((one) => one.path === 'Work')).toBe(true);
  });

  it('touches nothing when two labels have traded names', async () => {
    const [a, b] = [gmail.addLabel('A'), gmail.addLabel('B')];
    const [one, two] = [mail(1, { labelIds: [a] }), mail(2, { labelIds: [b] })];
    const client = await connect();
    const first = Number((await inbox(client, 'A')).uidValidity);
    expect(Number((await inbox(client, 'B')).uidValidity)).not.toBe(first);
    await db.pool.query('INSERT INTO messages (account_id, folder, uid, provider_msgid) VALUES ($1, $2, 1, $3)', [account.id, 'A', decimalId(one)]);
    await client.shared.renameLabel('A', 'C');
    await client.shared.renameLabel('B', 'A');
    expect(Number((await inbox(client, 'A')).uidValidity)).not.toBe(first);
    await expect(client.messageMove('1', '[Gmail]/Trash', { uid: true })).rejects.toThrow('changed in Gmail');
    await expect(client.messageDelete('1', { uid: true })).rejects.toThrow('changed in Gmail');
    await expect(all(client.fetch('1', { uid: true, source: true }, { uid: true }))).rejects.toThrow('changed in Gmail');
    expect(labels(two)).toEqual([b]);
  });

  it('calls old mail old even when it changes during the takeover', async () => {
    const ids = [mail(1, { labelIds: ['INBOX', 'UNREAD'] }), mail(2)];
    await db.pool.query('INSERT INTO folders VALUES ($1, $2, 7, 41, 7, 1, 1, 1, 3, 7)', [account.id, 'INBOX']);
    await db.pool.query('INSERT INTO messages (account_id, folder, uid, provider_msgid) VALUES ($1, $2, 40, $3)', [account.id, 'INBOX', decimalId(ids[1])]);
    const client = await connect({ pollMs: 1e6 });
    const listIds = client.shared.api.listIds.bind(client.shared.api);
    let once = true;
    client.shared.api.listIds = async (...args) => {
      const found = await listIds(...args);
      if (once) { once = false; gmail.modify([ids[0]], { add: ['STARRED'] }); gmail.modify([ids[1]], { add: ['STARRED'] }); await client.shared.sync(0); mail(3, { labelIds: ['INBOX', 'UNREAD'] }); }
      return found;
    };
    await inbox(client);
    const rows = await all(client.fetch('1:*', { uid: true, flags: true }));
    expect(rows.map((row) => row.uid)).toEqual([40, 41, 42]);
    expect(rows[1]).toMatchObject({ emailId: decimalId(ids[0]), flags: new Set(['\\Flagged']) });
    const { rows: [folder] } = await db.pool.query('SELECT notify_from_uid FROM folders WHERE account_id = $1', [account.id]);
    expect(folder.notify_from_uid).toBe('42');
  });

  it('keeps the numbers of a folder whose uidvalidity was never stored', async () => {
    const ids = [mail(1), mail(2)];
    await db.pool.query('INSERT INTO messages (account_id, folder, uid, provider_msgid) VALUES ($1, $2, 90, $3)', [account.id, 'INBOX', decimalId(ids[0])]);
    const client = await connect();
    expect(await uidsIn(client, 'INBOX')).toEqual([90, 91]);
  });

  it('lists again after the history ran out, without renumbering', async () => {
    const ids = [mail(1), mail(2), mail(3)];
    const client = await connect();
    expect(await uidsIn(client, 'INBOX')).toEqual([1, 2, 3]);
    gmail.modify([ids[1]], { remove: ['INBOX'] });
    gmail.modify([ids[0]], { add: ['UNREAD'] });
    mail(4);
    gmail.expireHistory();
    client.shared.syncedAt = 0;
    await client.noop();
    expect(await uidsIn(client, 'INBOX')).toEqual([1, 3, 4]);
    expect(await client.search({ seen: false }, { uid: true })).toEqual([1]);
  });

  it('moves mail with a complete uid map, also into All Mail, and puts it back', async () => {
    gmail.addLabel('Work');
    const ids = [mail(1), mail(2), mail(3)];
    const client = await connect();
    await inbox(client);
    const moved = await client.messageMove('1,2', '[Gmail]/All Mail', { uid: true });
    expect([...moved.uidMap.keys()]).toEqual([1, 2]);
    expect(labels(ids[0])).not.toContain('INBOX');
    await inbox(client, '[Gmail]/All Mail', { readOnly: true });
    const copy = await client.messageCopy(String(moved.uidMap.get(1)), 'Work', { uid: true });
    expect(copy.uidMap.size).toBe(1);
    await inbox(client, 'Work');
    const trashed = await client.messageMove('1', '[Gmail]/Trash', { uid: true });
    expect(labels(ids[0])).toEqual([expect.stringMatching(/^Label/), 'TRASH']);
    expect(await uidsIn(client, 'Work')).toEqual([]);
    await inbox(client, '[Gmail]/Trash');
    await client.messageMove(String(trashed.uidMap.get(1)), 'INBOX', { uid: true });
    client.shared.syncedAt = 0;
    expect(await uidsIn(client, 'INBOX')).toEqual([3, 4]);
    expect(await uidsIn(client, 'Work')).toEqual([2]); // back under its label, never under a used uid
    // Our own changes come back through the history: they must not move anything again.
    client.shared.syncedAt = 0;
    await client.noop();
    expect(await uidsIn(client, 'INBOX')).toEqual([3, 4]);
  });

  it('marks and unmarks, keeping flags Gmail does not have', async () => {
    const id = mail(1, { labelIds: ['INBOX', 'UNREAD'] });
    const client = await connect();
    await inbox(client);
    await client.messageFlagsAdd('1', ['\\Seen', '\\Flagged', '\\Answered'], { uid: true });
    expect(labels(id)).toEqual(['INBOX', 'STARRED']);
    client.shared.syncedAt = 0;
    await client.noop();
    const [row] = await all(client.fetch('1', { uid: true, flags: true }, { uid: true }));
    expect([...row.flags].sort()).toEqual(['\\Answered', '\\Flagged', '\\Seen']);
    await client.messageFlagsRemove('1', ['\\Seen'], { uid: true });
    expect(labels(id)).toContain('UNREAD');
  });

  it('deletes only what Gmail lets it: a label, a draft, never a message for good', async () => {
    const id = mail(1);
    const spam = mail(2, { labelIds: ['SPAM'] });
    const client = await connect();
    await inbox(client);
    await client.messageDelete('1', { uid: true });
    expect(labels(id)).toEqual([]);
    await inbox(client, '[Gmail]/Spam');
    await client.messageDelete('1', { uid: true });
    expect(labels(spam)).toEqual(['TRASH']);
    await inbox(client, '[Gmail]/Trash');
    await expect(client.messageDelete('1:*', { uid: true })).rejects.toThrow('after 30 days');
    expect(gmail.messages.has(spam)).toBe(true);
  });

  it('reads a message, its parts and its attachment from one download', async () => {
    const content = Buffer.from('%PDF-1.4 attachment bytes');
    mail(1, { subject: 'Grüße, „Jörg“', from: '"Doe, Jörg" <jd@x.example>', html: '<p>Hallo <b>Welt</b></p>', attachments: [{ filename: 'plan.pdf', contentType: 'application/pdf', content }] });
    const client = await connect();
    await inbox(client);
    const [synced] = await all(client.fetch('1', { uid: true, flags: true, envelope: true, bodyStructure: true, headers: true, internalDate: true, size: true }, { uid: true }));
    const parsed = await parseMessage(synced);
    expect(parsed).toMatchObject({ subject: 'Grüße, „Jörg“', fromName: 'Doe, Jörg', fromEmail: 'jd@x.example', hasAttachments: true });
    gmail.reset();
    const [{ bodyStructure }] = await all(client.fetch('1', { uid: true, bodyStructure: true }, { uid: true }));
    const leaves = (node) => (node.childNodes ? node.childNodes.flatMap(leaves) : [node]);
    const pdf = leaves(bodyStructure).find((node) => node.type === 'application/pdf');
    expect(leaves(synced.bodyStructure).find((node) => node.type === 'application/pdf').part).toBe(pdf.part);
    const [{ bodyParts }] = await all(client.fetch('1', { uid: true, bodyParts: [pdf.part] }, { uid: true }));
    expect(Buffer.from(bodyParts.get(pdf.part).toString(), 'base64')).toEqual(content);
    const [{ source }] = await all(client.fetch('1', { uid: true, source: true }, { uid: true }));
    expect(source.toString()).toContain('Message-ID: <m1@x.example>');
    expect(gmail.requests).toHaveLength(1);
  });

  it('loads many messages by headers alone, with a paperclip where there are files', async () => {
    for (let n = 1; n <= 30; n++) mail(n, n === 7 ? { attachments: [{ filename: 'a.pdf', contentType: 'application/pdf', content: 'x' }] } : {});
    const client = await connect();
    await inbox(client);
    gmail.reset();
    const uids = Array.from({ length: 30 }, (_, n) => n + 1).join(',');
    const rows = await all(client.fetch(uids, { uid: true, flags: true, envelope: true, bodyStructure: true, headers: true, internalDate: true }, { uid: true }));
    expect(rows.map((row) => row.uid)).toEqual(Array.from({ length: 30 }, (_, n) => n + 1));
    const parsed = await Promise.all(rows.map(parseMessage));
    expect(parsed.filter((one) => one.hasAttachments).map((one) => one.uid)).toEqual([7]);
    expect(gmail.units()).toBe(30 * 20 + 5);
  });

  it('saves, finds, replaces and deletes a draft under the Message-ID the app gave it', async () => {
    const thread = mail(1);
    const client = await connect();
    const raw = (n) => `From: ${ME}\r\nTo: s1@x.example\r\nSubject: Re: Subject 1\r\nMessage-ID: <draft${n}@app.example>\r\nIn-Reply-To: <m1@x.example>\r\nReferences: <m1@x.example>\r\n\r\nHi ${n}`;
    const one = await client.append('[Gmail]/Drafts', raw(1), ['\\Draft', '\\Seen']);
    const two = await client.append('[Gmail]/Drafts', Buffer.from(raw(2)), ['\\Draft', '\\Seen']);
    expect([one.uid, two.uid]).toEqual([1, 2]);
    await inbox(client, '[Gmail]/Drafts');
    expect(await client.search({ header: { 'Message-ID': 'draft2@app.example' } }, { uid: true })).toEqual([2]);
    expect(await client.search({ or: [{ header: { 'In-Reply-To': '<m1@x.example>' } }, { header: { References: '<m1@x.example>' } }] }, { uid: true })).toEqual([1, 2]);
    const [draft] = await all(client.fetch('2', { uid: true, envelope: true }, { uid: true }));
    expect(draft.envelope.messageId).toBe('<draft2@app.example>');
    await client.messageDelete('1', { uid: true });
    client.shared.syncedAt = 0;
    expect(await uidsIn(client, '[Gmail]/Drafts')).toEqual([2]);
    const stored = [...gmail.messages.values()].filter((message) => message.labelIds.has('DRAFT'));
    expect(stored).toHaveLength(1);
    expect(stored[0].threadId).toBe(gmail.messages.get(thread).threadId);
  });

  it('sends in the right conversation, keeps Bcc, and finds the sent copy by either Message-ID', async () => {
    const original = mail(1);
    const client = await connect();
    const transport = createGmailTransport(account, deps());
    const info = await transport.sendMail({
      from: `Me <${ME}>`, to: ['a@x.example'], cc: ['c@x.example'], bcc: ['b@x.example'], subject: 'Re: Subject 1', text: 'Hello',
      messageId: '<own1@app.example>', inReplyTo: '<m1@x.example>', references: '<m1@x.example>',
    });
    expect(gmail.sent).toHaveLength(1);
    expect(gmail.sent[0].recipients.sort()).toEqual(['a@x.example', 'b@x.example', 'c@x.example']);
    expect(info.gmailMessageId).toMatch(/mail\.gmail\.com>$/);
    expect(gmail.messages.get(gmail.sent[0].id).threadId).toBe(gmail.messages.get(original).threadId);
    const [uid] = await uidsIn(client, '[Gmail]/Sent Mail');
    for (const id of [info.gmailMessageId, '<own1@app.example>']) {
      expect(await client.search({ header: { 'Message-ID': id } }, { uid: true })).toEqual([uid]);
    }
  });

  it('never sends twice, and says when it cannot know', async () => {
    const transport = createGmailTransport(account, deps());
    const message = { from: ME, to: 'a@x.example', subject: 's', text: 't', messageId: '<x@app.example>' };
    gmail.failNext(503, undefined, 1, /messages\/send/);
    const lost = await transport.sendMail(message).catch((err) => err);
    expect(lost.smtpStage).toEqual({ mailFromSent: true, bodyStarted: true });
    gmail.failNext(400, { error: { code: 400, message: 'Invalid To header' } }, 1, /messages\/send/);
    expect(await transport.sendMail(message).catch((err) => err)).toMatchObject({ responseCode: 550, smtpStage: { bodyStarted: false } });
    expect(gmail.requests.filter((one) => one.path.includes('messages/send'))).toHaveLength(2);
    gmail.failNext(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', errors: [{ reason: 'rateLimitExceeded' }] } }, 1, /messages\/send/);
    await transport.sendMail(message); // refused before it ran: safe to repeat
    expect(gmail.sent).toHaveLength(1);
    await expect(transport.sendMail({ ...message, envelope: { from: ME, to: ['someone@else.example'] } })).rejects.toMatchObject({ code: 'EENVELOPE' });
  });

  it('creates, renames with everything inside, and deletes labels', async () => {
    const client = await connect();
    expect(await client.mailboxCreate(['Work'])).toEqual({ path: 'Work', created: true });
    expect(await client.mailboxCreate('work')).toEqual({ path: 'Work', created: false });
    await client.mailboxCreate(['Work', 'Clients']);
    await client.mailboxRename('Work', 'Jobs');
    expect((await client.list()).map((box) => box.path)).toEqual(expect.arrayContaining(['Jobs', 'Jobs/Clients']));
    await client.mailboxDelete('Jobs/Clients');
    expect((await client.list()).map((box) => box.path)).not.toContain('Jobs/Clients');
    await expect(client.mailboxDelete('INBOX')).rejects.toThrow('does not allow');
  });

  it('gets a new token once when Google refuses the old one, then ends the session', async () => {
    gmail.tokens.add('good');
    const asked = [];
    let current = 'old';
    const accessToken = async (_, force) => { asked.push(force); if (force) current = 'good'; return current; };
    const client = await connect({ accessToken, enableIdle: true });
    expect(asked).toEqual([false, true]);
    await inbox(client);
    gmail.tokens.clear();
    gmail.tokens.add('other');
    const error = new Promise((resolve) => client.on('error', resolve));
    expect(await error).toMatchObject({ authenticationFailed: true });
    expect(client.usable).toBe(false);
  });

  it('searches with Gmail and answers in the ids the app stores', async () => {
    const id = mail(1, { text: 'the quarterly forecast' });
    mail(2);
    const client = await connect();
    expect(await client.searchProviderIds('"forecast"', 10)).toEqual([decimalId(id)]);
  });
});
