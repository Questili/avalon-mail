import { EventEmitter } from 'node:events';
import { query } from '../db.js';
import { envelopeFromHeaders } from '../messageParser.js';
import { COST, gmailError } from './api.js';
import { ALL } from './labels.js';
import { gmailAccount, each } from './account.js';
import { decimalId, fromApiMessage, headerValue, hexId, isAmbiguous } from './message.js';
import { parseMime } from './mimeStructure.js';
import { GMAIL_TRASH_DELETE_MESSAGE } from './permanentDelete.js';
import * as store from './uidStore.js';

// The Gmail API behind the part of imapflow's ImapFlow this app uses, so sync, search, moves and
// message reading work on a Google account exactly as they do on an IMAP server.

const FRESH_MS = 2000;
// Up to this many messages are fetched with their part list (60 units each) rather than headers
// alone (20). New mail gets its real attachment list; a first load gets a paperclip.
const WITH_PARTS_MAX = 25;
const PARALLEL = 6;
const UNINDEXED_DRAFTS_MAX = 50;
const RECENT_SENT = 25;

const PART_FIELDS = 'partId,mimeType,filename,headers,body/size';
const nested = (depth) => (depth ? `${PART_FIELDS},parts(${nested(depth - 1)})` : PART_FIELDS);
const STRUCTURE_FIELDS = `id,labelIds,snippet,sizeEstimate,internalDate,payload(${nested(8)})`;

export const NO_PERMANENT_DELETE = 'GMAIL_NO_PERMANENT_DELETE';
// The header our own Message-ID travels in, since Gmail gives sent mail a new one.
export const OWN_ID_HEADER = 'X-MailFlow-Message-ID';

const SEARCHES = new Set(['all', 'uid', 'seen', 'flagged', 'deleted', 'answered', 'header', 'or', 'since', 'before', 'gmraw']);
const CAPABILITIES = ['IMAP4rev1', 'IDLE', 'NAMESPACE', 'UIDPLUS', 'MOVE', 'CONDSTORE', 'SPECIAL-USE', 'X-GM-EXT-1'];

// ── Whole messages ──────────────────────────────────────────────────────────
// Opening a mail asks for its structure, then its text, then its images. One download answers all
// of them. The server is small: few at a time, and little kept.
const RAW_CACHE_BYTES = 24 * 1024 * 1024;
const RAW_CACHE_MS = 5 * 60_000;
const rawCache = new Map(); // `${account}:${gmail id}` -> { at, mime, size }
let rawBytes = 0;
let rawSlots = 2;
const rawWaiting = [];

function forgetRaw(key) {
  const held = rawCache.get(key);
  if (held) { rawBytes -= held.size; rawCache.delete(key); }
}
async function rawSlot(run) {
  if (rawSlots > 0) rawSlots--;
  else await new Promise((resolve) => rawWaiting.push(resolve));
  try { return await run(); }
  finally { const next = rawWaiting.shift(); if (next) next(); else rawSlots++; }
}

async function wholeMessage(shared, gmailId, background) {
  const key = `${shared.id}:${gmailId}`;
  const cached = () => {
    const held = rawCache.get(key);
    if (!held || Date.now() - held.at > RAW_CACHE_MS) return null;
    rawCache.delete(key);
    rawCache.set(key, held);
    return held.mime;
  };
  return cached() || rawSlot(async () => {
    const again = cached();
    if (again) return again;
    const { raw } = await shared.api.get(`messages/${gmailId}`, { format: 'raw', fields: 'raw' }, { cost: COST.getFull, background, timeoutMs: 120_000 });
    const bytes = Buffer.from(raw || '', 'base64url');
    const mime = { ...parseMime(bytes), source: bytes };
    forgetRaw(key);
    if (bytes.length <= RAW_CACHE_BYTES / 2) {
      rawCache.set(key, { at: Date.now(), mime, size: bytes.length });
      rawBytes += bytes.length;
      for (const [oldest] of rawCache) {
        if (rawBytes <= RAW_CACHE_BYTES) break;
        forgetRaw(oldest);
      }
    }
    return mime;
  });
}

export class GmailApiClient extends EventEmitter {
  constructor(row, { accessToken, enableIdle = false, ...options }) {
    super();
    this.shared = gmailAccount(row, { accessToken, ...options });
    this.wantsPush = enableIdle;
    this.capabilities = new Map(CAPABILITIES.map((name) => [name, true]));
    this.enabled = new Set(['CONDSTORE']);
    this.namespace = { prefix: '', delimiter: '/' };
    this.states = { NOT_AUTHENTICATED: 1, AUTHENTICATED: 2, SELECTED: 3, LOGOUT: 4 };
    this.state = this.states.NOT_AUTHENTICATED;
    this.usable = false;
    this.isClosed = false;
    this.mailbox = false;
    this.labelId = null;
    this.lockTail = Promise.resolve();
  }

  get idling() { return this.wantsPush && this.usable; }

  async connect() {
    await this.shared.open();
    if (this.isClosed) throw gmailError('Connection not available');
    this.usable = true;
    this.state = this.states.AUTHENTICATED;
    this.shared.attach(this);
  }

  close() {
    if (this.isClosed) return;
    this.isClosed = true;
    this.usable = false;
    this.state = this.states.LOGOUT;
    this.shared.detach(this);
    this.emit('close');
  }
  async logout() { this.close(); }

  fail(err) {
    if (this.isClosed) return;
    this.emit('error', err);
    this.close();
  }

  ready() { if (!this.usable) throw gmailError('Connection not available'); }

  // ── Mailbox state ─────────────────────────────────────────────────────────

  async refreshMailbox() {
    const now = await store.snapshot(this.shared.id, this.labelId);
    if (!now) throw gmailError('This Gmail label no longer exists', { code: 'NONEXISTENT' });
    Object.assign(this.mailbox, {
      exists: now.messages, uidValidity: BigInt(now.uidValidity), uidNext: now.uidNext, highestModseq: now.highestModseq,
    });
    return now;
  }

  // Called for every change to the open mailbox, our own included, as a server does in IDLE.
  async changed({ added, removed, flags }) {
    if (!this.usable) return;
    try { await this.refreshMailbox(); } catch { return; }
    const { path, exists } = this.mailbox;
    if (added) this.emit('exists', { path, count: exists, prevCount: exists - added });
    if (removed) this.emit('expunge', { path });
    if (flags) this.emit('flags', { path });
  }

  async mailboxOpen(path, { readOnly = false } = {}) {
    this.ready();
    await this.shared.sync(FRESH_MS); // first: it may find that the labels have to be listed again
    const label = await this.shared.labelFor(path);
    // All Mail is as large as the mailbox and nothing syncs it in the background. Reading from it
    // or searching it must not wait for a listing of everything.
    if (label.id !== ALL) await this.shared.ensureListed(label);
    else if (!readOnly && !label.listedAt) {
      const listing = this.shared.ensureListed(label, { background: true });
      if (label.uidNext > 1) listing.catch(() => {}); else await listing;
    }
    if (!this.mailbox || this.labelId !== label.id) this.mailbox = { delimiter: '/', flags: new Set(), permanentFlags: new Set(['\\*']) };
    Object.assign(this.mailbox, { path: label.path, readOnly });
    this.labelId = label.id;
    this.label = label;
    this.state = this.states.SELECTED;
    await this.refreshMailbox();
    return this.mailbox;
  }

  async getMailboxLock(path, { acquireTimeout, ...options } = {}) {
    this.ready();
    const before = this.lockTail;
    let release;
    this.lockTail = new Promise((resolve) => { release = resolve; });
    if (acquireTimeout) {
      let timer;
      const late = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('Lock acquisition timed out'), { code: 'LockTimeout' })), acquireTimeout);
      });
      try { await Promise.race([before, late]); }
      catch (err) { before.then(release); throw err; } // whoever is next still waits for the holder
      finally { clearTimeout(timer); }
    } else await before;
    try { await this.mailboxOpen(path, options); }
    catch (err) { release(); throw err; }
    return { path, release };
  }

  async noop() {
    this.ready();
    await this.shared.sync(FRESH_MS);
    if (this.mailbox) await this.refreshMailbox();
    return true;
  }

  async list() { this.ready(); return this.shared.list(); }

  async status(path) {
    this.ready();
    const label = await this.shared.labelFor(path);
    await this.shared.sync(FRESH_MS);
    const now = await store.snapshot(this.shared.id, label.id);
    const out = {
      path: label.path, messages: now.messages, unseen: now.unseen, uidNext: now.uidNext,
      uidValidity: BigInt(now.uidValidity), highestModseq: now.highestModseq,
    };
    if (now.listedAt) return out;
    // Not listed yet: Gmail's own counts, so the sidebar is right from the start.
    const counts = label.id === ALL
      ? { messagesTotal: (await this.shared.api.get('profile', undefined, { cost: COST.profile })).messagesTotal, messagesUnread: 0 }
      : await this.shared.api.get(`labels/${encodeURIComponent(label.id)}`, undefined, { cost: COST.labels });
    out.messages = counts.messagesTotal || 0;
    out.unseen = Math.min(counts.messagesUnread || 0, out.messages);
    return out;
  }

  async mailboxCreate(path) {
    this.ready();
    return this.shared.createLabel([].concat(path).join('/'));
  }
  async mailboxRename(path, newPath) {
    this.ready();
    const to = [].concat(newPath).join('/');
    await this.shared.renameLabel([].concat(path).join('/'), to);
    return { path, newPath: to };
  }
  async mailboxDelete(path) {
    this.ready();
    await this.shared.deleteLabel([].concat(path).join('/'));
    return { path };
  }

  // ── Search ────────────────────────────────────────────────────────────────

  rows(filter) { return store.rowsIn(this.shared.id, this.labelId, filter); }

  async search(criteria, { uid } = {}) {
    this.ready();
    const rows = await this.matching(criteria);
    return uid ? rows.map((row) => row.uid) : rows.map((_, index) => index + 1);
  }

  async matching(criteria) {
    const unknown = Object.keys(criteria).filter((key) => !SEARCHES.has(key));
    if (unknown.length) throw new Error(`Gmail search does not support ${unknown.join(', ')}`);
    const { uid, seen, flagged, deleted, answered, header, or, since, before, gmraw } = criteria;
    if (deleted) return []; // Gmail has no such mark: deleting is immediate.
    const filter = {};
    if (uid !== undefined) filter.range = uid;
    if (seen !== undefined) filter.seen = seen;
    if (flagged !== undefined) filter.flagged = flagged;
    if (answered) filter.flag = '\\Answered';
    const sets = [];
    if (or) {
      const found = new Set();
      for (const one of or) for (const row of await this.matching(one)) found.add(row.gmailId);
      sets.push(found);
    }
    for (const [name, value] of Object.entries(header || {})) sets.push(await this.withHeader(name.toLowerCase(), String(value)));
    const terms = [gmraw, since && `after:${epoch(since)}`, before && `before:${epoch(before)}`].filter(Boolean);
    if (terms.length) sets.push(new Set(await this.gmailSearch(terms.join(' '))));
    if (sets.length) {
      const ids = [...sets[0]].filter((id) => sets.every((set) => set.has(id)));
      if (!ids.length) return [];
      filter.gmailIds = ids;
      if (this.labelId === ALL) await this.allocate(ids);
    }
    return this.rows(filter);
  }

  gmailSearch(q, options) {
    const hidden = this.labelId === 'TRASH' || this.labelId === 'SPAM';
    return this.shared.api.listIds({
      q, ...(this.labelId === ALL ? {} : { labelIds: this.labelId }), ...(hidden ? { includeSpamTrash: true } : {}),
    }, options);
  }

  // Messages found in an All Mail that was never listed get their number there when first named.
  allocate(ids) {
    return this.shared.exclusive(async () => {
      const held = await store.labelsOf(this.shared.id, ids);
      const fresh = ids.filter((id) => !held.get(id)?.labels.includes(ALL));
      if (!fresh.length) return;
      const states = new Map(fresh.map((id) => {
        const { labels = [], seen = true, flagged = false } = held.get(id) || {};
        return [id, { under: [...labels, ALL], seen, flagged }];
      }));
      await store.applyStates(this.shared.id, states);
    });
  }

  // All of Gmail by its own search, as the ids stored in messages.provider_msgid.
  async searchProviderIds(q, max) {
    this.ready();
    return (await this.shared.api.listIds({ q }, { max })).map(decimalId);
  }

  async withHeader(name, value) {
    const bare = value.replace(/[<>\s]/g, '');
    const accountId = this.shared.id;
    const found = new Set();
    const label = await this.shared.labelFor(this.mailbox.path);
    if (name === 'message-id') {
      const own = await query('SELECT gmail_id FROM gmail_uids WHERE account_id = $1 AND label_id = $2 AND own_message_id = $3', [accountId, label.id, `<${bare}>`]);
      for (const row of own.rows) found.add(row.gmail_id);
      for (const id of await this.gmailSearch(`rfc822msgid:${bare}`, { max: 50 })) found.add(id);
      if (!found.size && label.id === 'SENT') {
        for (const row of (await this.rows({})).slice(-RECENT_SENT).reverse()) {
          const { payload } = await this.metadata(row.gmailId, [OWN_ID_HEADER]) || {};
          if (headerValue(payload?.headers, OWN_ID_HEADER.toLowerCase())?.replace(/[<>\s]/g, '') === bare) { found.add(row.gmailId); break; }
        }
      }
      return found;
    }
    const column = { 'in-reply-to': 'in_reply_to', references: 'thread_references' }[name];
    if (!column) throw new Error(`Gmail search does not support the ${name} header`);
    // Gmail cannot search these. The app's own rows can, and drafts it has not stored yet are read.
    const stored = await query(
      `SELECT provider_msgid FROM messages WHERE account_id = $1 AND folder = $2 AND provider_msgid ~ '^[0-9]+$' AND position($3 in coalesce(${column}, '')) > 0`,
      [accountId, label.path, bare]);
    for (const row of stored.rows) found.add(hexId(row.provider_msgid));
    if (label.id === 'DRAFT') for (const [id, headers] of await this.unstoredDrafts(label)) {
      if (String(headerValue(headers, name) || '').includes(bare)) found.add(id);
    }
    return found;
  }

  async unstoredDrafts(label) {
    const rows = await this.rows({});
    const { rows: stored } = await query(
      'SELECT provider_msgid FROM messages WHERE account_id = $1 AND folder = $2 AND provider_msgid IS NOT NULL', [this.shared.id, label.path]);
    const known = new Set(stored.map((row) => row.provider_msgid));
    const held = this.draftHeaders ||= new Map();
    const fresh = rows.filter((row) => !known.has(decimalId(row.gmailId))).slice(-UNINDEXED_DRAFTS_MAX).map((row) => row.gmailId);
    await each(fresh.filter((id) => !held.has(id)), PARALLEL, async (id) => {
      const message = await this.metadata(id, ['In-Reply-To', 'References']);
      held.set(id, message?.payload?.headers || []);
    });
    return fresh.map((id) => [id, held.get(id)]);
  }

  metadata(id, metadataHeaders, background = false) {
    return this.shared.api.get(`messages/${id}`, { format: 'metadata', metadataHeaders }, { cost: COST.getLight, background }).catch(missing);
  }

  // ── Fetch ─────────────────────────────────────────────────────────────────

  async *fetch(range, wanted, { uid, changedSince } = {}) {
    this.ready();
    const wantsBody = wanted.bodyParts || wanted.source;
    const rows = wantsBody ? await this.meant(range, uid) : await this.select(range, uid, changedSince);
    const label = this.label;
    if (!rows.length) return;
    const positions = uid ? null : new Map((await this.rows({})).map((row, index) => [row.uid, index + 1]));
    const base = (row) => ({
      seq: positions?.get(row.uid), uid: row.uid, modseq: row.modseq, emailId: decimalId(row.gmailId),
      flags: new Set([...(row.seen ? ['\\Seen'] : []), ...(row.flagged ? ['\\Flagged'] : []), ...(label.id === 'DRAFT' ? ['\\Draft'] : []), ...row.flags]),
    });
    const finish = (row, message) => {
      if (row.ownMessageId && message.envelope) message.envelope.messageId = row.ownMessageId;
      return { ...base(row), ...message };
    };

    const wantsHeaders = wanted.headers && !wanted.envelope;
    if (!wantsBody && !wanted.envelope && !wanted.headers && !wanted.bodyStructure && !wanted.internalDate && !wanted.size) {
      for (const row of rows) yield base(row);
      return;
    }
    const background = rows.length > WITH_PARTS_MAX;
    let read;
    if (wantsBody || (rows.length === 1 && (wantsHeaders || (wanted.bodyStructure && !wanted.headers)))) {
      read = async (row) => this.fromWhole(row, wanted, background);
    } else if (!wanted.headers && !wanted.bodyStructure) {
      const known = await this.storedEnvelopes(rows);
      read = async (row) => known.get(row.gmailId) || this.fromMetadata(row, background);
    } else if (rows.length <= WITH_PARTS_MAX) {
      read = async (row) => {
        const message = await this.shared.api.get(`messages/${row.gmailId}`, { format: 'full', fields: STRUCTURE_FIELDS }, { cost: COST.getFull }).catch(missing);
        return message && this.settled(message, row, false);
      };
    } else {
      const withFiles = await this.shared.attachmentIds(label);
      read = async (row) => {
        const message = await this.fromMetadata(row, true);
        return message && { ...message, hasAttachments: withFiles.has(row.gmailId) };
      };
    }

    // A few requests ahead of the reader, results in order. Read errors surface at their message.
    const ahead = [];
    let next = 0;
    const start = () => {
      while (ahead.length < PARALLEL && next < rows.length) {
        const row = rows[next++];
        const result = read(row);
        result.catch(() => {});
        ahead.push([row, result]);
      }
    };
    for (start(); ahead.length; start()) {
      const [row, result] = ahead.shift();
      const message = await result;
      this.ready();
      if (message) yield finish(row, message);
    }
  }

  async select(range, uid, changedSince) {
    if (uid) return this.rows({ range, changedSince });
    // By position. The app only ever asks for '1:*' this way, but a position is easily counted.
    const rows = await this.rows({ changedSince });
    if (String(range).trim() === '1:*') return rows;
    return store.parseRange(range).flatMap(([low, high]) => rows.slice((low ?? rows.length) - 1, high ?? rows.length));
  }

  // The app names mail by folder and uid. Should the folder's name have passed to another label since
  // it stored them, the same uid is other mail: nothing may be read into or done to that until the
  // next sync has replaced the rows.
  async meant(range, uid) {
    const rows = await this.select(range, uid);
    if (rows.length && (await store.misnamed(this.shared.id, this.label.path, rows)).length) {
      throw gmailError('This folder changed in Gmail. Refresh it and try again.');
    }
    return rows;
  }

  async fromMetadata(row, background) {
    const message = await this.shared.api.get(`messages/${row.gmailId}`, { format: 'metadata' }, { cost: COST.getLight, background }).catch(missing);
    return message && this.settled(message, row, background);
  }

  // A reply must go to the right person, so addresses that can be read two ways come from the mail itself.
  async settled(message, row, background) {
    const out = fromApiMessage(message);
    if (!isAmbiguous(message.payload?.headers, { ours: !!message.labelIds?.some((id) => id === 'SENT' || id === 'DRAFT') })) return out;
    const mime = await wholeMessage(this.shared, row.gmailId, background).catch(missing);
    return mime ? { ...out, headers: mime.headers, envelope: envelopeFromHeaders(mime.headers) } : null;
  }

  async fromWhole(row, wanted, background) {
    const mime = await wholeMessage(this.shared, row.gmailId, background).catch(missing);
    if (!mime) return null;
    const out = { headers: mime.headers, bodyStructure: mime.structure, size: mime.source.length };
    if (wanted.envelope) out.envelope = envelopeFromHeaders(mime.headers);
    if (wanted.source) {
      const { start = 0, maxLength } = typeof wanted.source === 'object' ? wanted.source : {};
      out.source = mime.source.subarray(start, maxLength ? start + maxLength : undefined);
    }
    if (Array.isArray(wanted.bodyParts)) {
      out.bodyParts = new Map();
      for (const part of wanted.bodyParts) {
        const key = typeof part === 'string' ? part : part.key;
        const bytes = mime.part(key);
        if (bytes === undefined) continue;
        const { start = 0, maxLength } = typeof part === 'object' ? part : {};
        out.bodyParts.set(key.toLowerCase(), bytes.subarray(start, maxLength ? start + maxLength : undefined));
      }
    }
    return out;
  }

  // Who sent what when, from rows the app already has: a Gmail id names one message for good.
  async storedEnvelopes(rows) {
    const { rows: stored } = await query(
      `SELECT DISTINCT ON (provider_msgid) provider_msgid, message_id, subject, from_name, from_email, date
       FROM messages WHERE account_id = $1 AND provider_msgid = ANY($2) AND message_id IS NOT NULL ORDER BY provider_msgid`,
      [this.shared.id, rows.map((row) => decimalId(row.gmailId))]);
    return new Map(stored.map((row) => [hexId(row.provider_msgid), {
      envelope: {
        messageId: row.message_id, subject: row.subject === '(no subject)' ? '' : row.subject, date: row.date,
        from: [{ name: row.from_name || '', address: row.from_email || '' }], sender: [], replyTo: [], to: [], cc: [], bcc: [],
      },
      internalDate: row.date,
    }]));
  }

  // ── Changes ───────────────────────────────────────────────────────────────

  messageFlagsAdd(range, flags, options) { return this.setFlags(range, flags, true, options); }
  messageFlagsRemove(range, flags, options) { return this.setFlags(range, flags, false, options); }

  async setFlags(range, flags, add, { uid } = {}) {
    this.ready();
    const rows = await this.meant(range, uid);
    const named = [].concat(flags).map(String);
    const lower = new Set(named.map((flag) => flag.toLowerCase()));
    const change = { add: [], remove: [] };
    if (lower.has('\\seen')) (add ? change.remove : change.add).push('UNREAD');
    if (lower.has('\\flagged')) (add ? change.add : change.remove).push('STARRED');
    const need = rows.filter((row) => (lower.has('\\seen') && row.seen !== add) || (lower.has('\\flagged') && row.flagged !== add));
    if (need.length) await this.shared.relabel(need.map((row) => row.gmailId), change);
    const local = named.filter((flag) => !['\\seen', '\\flagged', '\\deleted', '\\draft', '\\recent'].includes(flag.toLowerCase()));
    if (local.length && rows.length) {
      await this.shared.exclusive(() => store.applyLocalFlags(this.shared.id, this.labelId, rows.map((row) => row.uid), local, add));
    }
    return true;
  }

  async messageMove(range, path, { uid } = {}) {
    // Gmail keeps a trashed message's labels, and shows them again if it is brought back.
    return this.relabelTo(range, path, uid, (from, to) =>
      (['TRASH', 'SPAM'].includes(to) && !['INBOX', 'TRASH', 'SPAM'].includes(from) ? [] : [from]));
  }
  messageCopy(range, path, { uid } = {}) { return this.relabelTo(range, path, uid, () => []); }

  async relabelTo(range, path, uid, leaving) {
    this.ready();
    const rows = await this.meant(range, uid);
    const target = await this.shared.labelFor(path);
    if (target.id !== ALL) await this.shared.ensureListed(target);
    const remove = target.id === this.labelId ? [] : leaving(this.labelId, target.id);
    if (rows.length) await this.shared.relabel(rows.map((row) => row.gmailId), { add: [target.id], remove });
    const landed = new Map((await store.rowsIn(this.shared.id, target.id, { gmailIds: rows.map((row) => row.gmailId) })).map((row) => [row.gmailId, row.uid]));
    const uidMap = new Map(rows.filter((row) => landed.has(row.gmailId)).map((row) => [row.uid, landed.get(row.gmailId)]));
    if (this.usable && this.mailbox) await this.refreshMailbox();
    return { path: this.mailbox.path, destination: target.path, uidValidity: BigInt(target.uidValidity), uidMap };
  }

  // What EXPUNGE does in each of Gmail's folders. gmail.modify cannot delete a message for good;
  // Gmail does that itself 30 days after it went to Trash.
  async messageDelete(range, { uid } = {}) {
    this.ready();
    const ids = (await this.meant(range, uid)).map((row) => row.gmailId);
    if (!ids.length) return true;
    if (this.labelId === 'TRASH') {
      const err = gmailError(GMAIL_TRASH_DELETE_MESSAGE);
      err.code = NO_PERMANENT_DELETE;
      throw err;
    }
    if (this.labelId === 'DRAFT') for (const id of ids) await this.shared.deleteDraft(id);
    else if (['SPAM', 'SENT', ALL].includes(this.labelId)) await this.shared.relabel(ids, { add: ['TRASH'], remove: ['SPAM', 'INBOX'] });
    else await this.shared.relabel(ids, { remove: [this.labelId] });
    if (this.mailbox) await this.refreshMailbox();
    return true;
  }

  async append(path, content, flags = []) {
    this.ready();
    const label = await this.shared.labelFor(path);
    if (label.id !== ALL) await this.shared.ensureListed(label);
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const lower = new Set([].concat(flags).map((flag) => String(flag).toLowerCase()));
    const { messageId, inReplyTo } = envelopeFromHeaders(parseMime(raw).headers);
    const uid = await this.shared.insert(label, raw, {
      seen: lower.has('\\seen'), flagged: lower.has('\\flagged'),
      flags: [].concat(flags).filter((flag) => !/^\\(seen|flagged|draft|deleted|recent)$/i.test(flag)),
      ownMessageId: messageId, threadId: await this.shared.threadOf(inReplyTo),
    });
    return { destination: label.path, path: label.path, uidValidity: BigInt(label.uidValidity), ...(uid ? { uid } : {}) };
  }
}

const missing = (err) => { if (err.status === 404) return null; throw err; };
const epoch = (date) => Math.floor(new Date(date).getTime() / 1000);
