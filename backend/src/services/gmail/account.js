import { GmailApi, QuotaBucket, COST, gmailError } from './api.js';
import { ALL, SYSTEM, IMMUTABLE, mailboxList, shownUnder } from './labels.js';
import * as store from './uidStore.js';

// One per Google account, shared by all its clients: the sync session, the pool, a first load.
// It owns the change feed (users.history.list) and every change made to the mailbox.

const POLL_MS = 10_000;
const LABELS_FRESH_MS = 60_000;
// The change feed has never been seen to lose anything; a full listing now and then, five units
// per 500 messages, makes sure of it.
const RELIST_AFTER_MS = 24 * 60 * 60 * 1000;
const ATTACHMENT_IDS_FRESH_MS = 30 * 60_000;
const MAX_BATCH = 1000;
const POLL_FAILURES_BEFORE_CLOSE = 6;
const DRAFT_DELETE_TRIES = 4;
// Of what a listing no longer names, this many are asked about one by one before any is dropped.
const GONE_CHECKED = 20;
const ALWAYS_LISTED = ['INBOX', 'SENT', 'DRAFT', 'TRASH', 'SPAM'];

const accounts = new Map();

export function gmailAccount(row, deps) {
  let shared = accounts.get(row.id);
  if (!shared) accounts.set(row.id, shared = new GmailAccount(row, deps));
  shared.adopt(row);
  return shared;
}
export const _forgetGmailAccounts = () => { for (const one of accounts.values()) one.stop(); accounts.clear(); };

const chunks = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

export class GmailAccount {
  constructor(row, { accessToken, bucket, backoffMs, pollMs = POLL_MS }) {
    this.id = row.id;
    this.row = row;
    this.pollMs = pollMs;
    this.api = new GmailApi({ token: (force) => accessToken(this.row, force), bucket: bucket || new QuotaBucket(), backoffMs });
    this.clients = new Set();
    this.tail = Promise.resolve();
    this.listings = new Map();   // labelId -> the listing under way
    this.withFiles = new Map();  // labelId -> { at, ids: Promise<Set> } of has:attachment
    this.drafts = new Map();     // message id -> draft id
    this.userLabels = null;
    this.labelsAt = 0;
    this.historyId = null;
    this.syncedAt = 0;
    this.pollFailures = 0;
  }

  // The newest tokens win: a sign-in again replaces them while an older row is still held here.
  adopt(row) {
    if (new Date(row.oauth_token_expiry || 0) >= new Date(this.row.oauth_token_expiry || 0)) this.row = row;
  }

  exclusive(run) {
    const turn = this.tail.then(run, run);
    this.tail = turn.catch(() => {});
    return turn;
  }

  async open() {
    const profile = await this.api.get('profile', undefined, { cost: COST.profile });
    if (this.historyId) return;
    await this.exclusive(async () => {
      if (this.historyId) return;
      const { historyId } = await store.loadAccountState(this.id);
      if (!historyId) await store.saveHistoryId(this.id, profile.historyId);
      this.historyId = historyId || String(profile.historyId);
    });
  }

  attach(client) {
    this.clients.add(client);
    if (client.wantsPush && !this.timer) this.schedule();
  }
  detach(client) {
    this.clients.delete(client);
    if (![...this.clients].some((one) => one.wantsPush)) this.stop();
  }
  stop() { clearTimeout(this.timer); this.timer = null; }

  schedule() {
    const timer = this.timer = setTimeout(async () => {
      try {
        await this.sync(0);
        this.pollFailures = 0;
      } catch (err) {
        this.pollFailures++;
        // A sign-in Google refuses, or Gmail out of reach for a while: end the session, so the
        // manager reports it and connects again on its own schedule.
        if (err.authenticationFailed || this.pollFailures >= POLL_FAILURES_BEFORE_CLOSE) {
          this.pollFailures = 0;
          for (const client of [...this.clients]) if (client.wantsPush) client.fail(err);
        }
      }
      if (this.timer === timer) this.schedule();
    }, this.pollMs);
    timer.unref?.();
  }

  // ── Labels ────────────────────────────────────────────────────────────────

  async labels(maxAge = LABELS_FRESH_MS) {
    if (!this.userLabels || Date.now() - this.labelsAt > maxAge) {
      const ask = async () => (await this.api.get('labels', undefined, { cost: COST.labels })).labels;
      const labels = await ask();
      // The app drops a folder and its mail when its label is not listed, so the list must be whole.
      const listed = new Set(labels?.map((label) => label.id));
      if (!ALWAYS_LISTED.every((id) => listed.has(id))) throw gmailError('Gmail did not list its labels');
      await this.confirmDeleted([...(await store.loadLabels(this.id)).keys()].filter((id) => !listed.has(id) && !SYSTEM.some((label) => label.id === id)));
      // A folder from the IMAP days has no label id to ask about: two answers must agree it is gone.
      if (await store.hasFolderOutside(this.id, mailboxList(labels.filter((label) => label.type === 'user')).map((box) => box.path))) {
        const again = new Set((await ask())?.map((label) => label.id));
        if (again.size !== listed.size || [...listed].some((id) => !again.has(id))) throw gmailError('Gmail listed only some of its labels');
      }
      this.userLabels = labels.filter((label) => label.type === 'user').map(({ id, name }) => ({ id, name }));
      this.labelsAt = Date.now();
    }
    return this.userLabels;
  }

  async confirmDeleted(labelIds) {
    for (const id of labelIds) {
      try { await this.api.get(`labels/${encodeURIComponent(id)}`, undefined, { cost: COST.labels }); }
      catch (err) {
        if (err.status !== 404) throw err;
        await store.dropLabel(this.id, id);
        continue;
      }
      throw gmailError('Gmail listed only some of its labels');
    }
  }

  async list() { return mailboxList(await this.labels(0)); }

  async findLabel(path) {
    const key = String(path).toLowerCase();
    const system = SYSTEM.find((label) => label.path.toLowerCase() === key);
    if (system) return system.id ? { id: system.id, path: system.path } : null;
    const match = (labels) => labels.find((label) => label.name.toLowerCase() === key);
    const found = match(await this.labels()) || match(await this.labels(2000));
    return found ? { id: found.id, path: found.name } : null;
  }

  async labelFor(path) {
    const label = await this.findLabel(path);
    if (!label) throw gmailError(`No Gmail label "${path}"`, { code: 'NONEXISTENT' });
    return { ...label, ...await store.ensureLabel(this.id, label.id, label.path) };
  }

  async createLabel(name) {
    const existing = await this.findLabel(name);
    if (existing) return { path: existing.path, created: false };
    try {
      const label = await this.api.post('labels', { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' }, { cost: COST.labelWrite, once: true });
      this.userLabels?.push({ id: label.id, name: label.name });
      return { path: label.name, created: true };
    } catch (err) {
      if (err.status !== 409) throw err;
      await this.labels(0);
      return { path: (await this.findLabel(name))?.path || name, created: false };
    }
  }

  async renameLabel(from, to) {
    const inside = `${from.toLowerCase()}/`;
    const moving = (await this.labels(0)).filter(({ name }) => name.toLowerCase() === from.toLowerCase() || name.toLowerCase().startsWith(inside));
    if (!moving.length) throw gmailError(`No Gmail label "${from}"`, { code: 'NONEXISTENT' });
    for (const label of moving) {
      const name = to + label.name.slice(from.length);
      await this.api.request('PATCH', `labels/${encodeURIComponent(label.id)}`, { json: { name }, cost: COST.labelWrite });
      label.name = name;
    }
  }

  async deleteLabel(path) {
    const label = (await this.labels(0)).find(({ name }) => name.toLowerCase() === path.toLowerCase());
    if (!label) {
      if (SYSTEM.some((one) => one.path.toLowerCase() === path.toLowerCase())) throw gmailError('Gmail does not allow deleting this folder');
      throw gmailError(`No Gmail label "${path}"`, { code: 'NONEXISTENT' });
    }
    await this.api.request('DELETE', `labels/${encodeURIComponent(label.id)}`, { cost: COST.labelWrite });
    this.userLabels = this.userLabels.filter(({ id }) => id !== label.id);
    await store.dropLabel(this.id, label.id);
  }

  // ── What is under each label ──────────────────────────────────────────────

  // Lists the whole label unless that was done recently. The listing takes a while, and mail moves
  // meanwhile: whatever changed since it began is taken from the change feed, not the listing.
  ensureListed(label, { background = false } = {}) {
    if (label.listedAt && Date.now() - label.listedAt < RELIST_AFTER_MS) return Promise.resolve();
    const running = this.listings.get(label.id);
    if (running) return running;
    const run = (async () => {
      const since = this.historyId;
      const scope = label.id === ALL ? {} : { labelIds: label.id };
      const hidden = label.id === 'TRASH' || label.id === 'SPAM' ? { includeSpamTrash: true } : {};
      const only = (extra) => ({ ...hidden, labelIds: [].concat(scope.labelIds || [], extra) });
      const [ids, unread, starred] = await Promise.all([
        this.api.listIds({ ...scope, ...hidden }, { background }),
        this.api.listIds(only('UNREAD'), { background }),
        this.api.listIds(only('STARRED'), { background }),
      ]);
      await this.exclusive(async () => {
        const started = Date.now();
        const feed = await this.changesSince(since);
        const still = await this.confirmGone(label, ids, feed.latest, () => this.api.listIds({ ...scope, ...hidden }));
        await this.announce(await store.applyListing(this.id, label.id, {
          ids, unread: new Set(unread), starred: new Set(starred), except: new Set([...feed.latest.keys(), ...still]),
        }, { path: label.path }));
        await this.settle(feed, started);
      });
    })().finally(() => this.listings.delete(label.id));
    this.listings.set(label.id, run);
    return run;
  }

  // A listing with a part missing looks just like mail that was moved away. A few are asked about one
  // by one; more must be absent from a second listing as well, and a sample of them truly gone.
  // Resolves those that are still there.
  async confirmGone(label, ids, touched, listAgain) {
    const absent = () => store.notIn(this.id, label.id, [...ids, ...touched.keys()]);
    let gone = await absent();
    if (gone.length > GONE_CHECKED) {
      const both = [...await listAgain(), ...ids]; // the newer listing first, as the order numbers new mail
      ids.length = 0;
      for (const id of both) ids.push(id);
      gone = await absent();
    }
    const step = Math.max(1, gone.length / GONE_CHECKED);
    const asked = Array.from({ length: Math.min(GONE_CHECKED, gone.length) }, (_, i) => gone[Math.floor(i * step)]);
    const still = [];
    await each(asked, 6, async (id) => {
      const labels = await this.currentLabels(id);
      if (labels && shownUnder(labels, new Set([label.id])).length) still.push(id);
    });
    if (gone.length > asked.length && still.length > 1) throw gmailError('Gmail listed only part of this folder');
    return still;
  }

  // Brings the stored state up to date with Gmail unless that was done in the last `maxAge` ms.
  sync(maxAge = 0) {
    const asked = Date.now();
    return this.exclusive(async () => {
      if (this.syncedAt >= asked || Date.now() - this.syncedAt < maxAge) return;
      await this.readHistory(this.historyId);
    });
  }

  async readHistory(from) {
    const started = Date.now();
    let feed;
    try { feed = await this.changesSince(from); }
    catch (err) {
      if (err.status !== 404) throw err;
      return this.startOver(started);
    }
    await this.settle(feed, started);
  }

  // Every message touched since a point in the history, with the labels it has now.
  async changesSince(from) {
    const latest = new Map(); // message id -> its labels now, null once deleted, undefined if not said
    let historyId = from;
    for await (const { items, page } of this.api.pages('history', { startHistoryId: from, maxResults: 500 }, 'history', { cost: COST.history })) {
      for (const record of items) {
        for (const kind of ['messagesAdded', 'labelsAdded', 'labelsRemoved']) {
          for (const { message } of record[kind] || []) latest.set(message.id, message.labelIds);
        }
        for (const { message } of record.messagesDeleted || []) latest.set(message.id, null);
      }
      if (page.historyId) historyId = String(page.historyId);
    }
    const unsaid = [...latest].filter(([, labels]) => labels === undefined).map(([id]) => id);
    await each(unsaid, 6, async (id) => latest.set(id, await this.currentLabels(id)));
    return { latest, historyId };
  }

  async settle({ latest, historyId }, started) {
    if (latest.size) {
      const tracked = await this.tracked();
      const states = new Map([...latest].map(([id, labels]) => [id, labels && this.stateOf(labels, tracked)]));
      for (const part of chunks([...states], MAX_BATCH)) await this.announce(await store.applyStates(this.id, new Map(part)));
    }
    if (historyId !== this.historyId && BigInt(historyId) > BigInt(this.historyId)) {
      await store.saveHistoryId(this.id, historyId);
      this.historyId = historyId;
    }
    this.syncedAt = started;
  }

  async currentLabels(id) {
    try { return (await this.api.get(`messages/${id}`, { format: 'minimal' }, { cost: COST.getLight })).labelIds || []; }
    catch (err) { if (err.status === 404) return null; throw err; }
  }

  // The app was away longer than Gmail keeps its history (about a week). Begin a new history here
  // and list each label again when it is next opened.
  async startOver(started) {
    const { historyId } = await this.api.get('profile', undefined, { cost: COST.profile });
    await store.forgetListings(this.id);
    await store.saveHistoryId(this.id, historyId);
    this.historyId = String(historyId);
    this.syncedAt = started;
  }

  // Labels whose rows are kept current. All Mail is one only once it has been listed: until then it
  // holds just the messages that were moved there from here.
  async tracked() {
    const labels = await store.loadLabels(this.id);
    return new Set([...labels.values()].filter((label) => label.labelId !== ALL || label.listedAt).map((label) => label.labelId));
  }

  stateOf(labelIds, tracked) {
    const hidden = labelIds.includes('TRASH') || labelIds.includes('SPAM');
    return { under: shownUnder(labelIds, tracked), inAll: !hidden, seen: !labelIds.includes('UNREAD'), flagged: labelIds.includes('STARRED') };
  }

  async announce(changes) {
    for (const client of [...this.clients]) {
      const change = client.mailbox && changes.get(client.labelId);
      if (change) await client.changed(change);
    }
  }

  // ── Changes ───────────────────────────────────────────────────────────────

  // Adds and removes labels at Gmail and at once in our own rows. The rows are then right for the
  // labels named here; any other effect (mail coming back from Trash into its old labels) follows
  // from the change feed.
  async relabel(gmailIds, { add = [], remove = [] }) {
    if (add.some((id) => id !== ALL && IMMUTABLE.has(id))) throw gmailError('Gmail does not allow moving mail into Sent or Drafts');
    const adding = add.filter((id) => !IMMUTABLE.has(id));
    const removing = remove.filter((id) => !IMMUTABLE.has(id) && !adding.includes(id));
    for (const ids of chunks([...new Set(gmailIds)], MAX_BATCH)) {
      await this.exclusive(async () => {
        if (adding.length || removing.length) {
          await this.api.post('messages/batchModify', { ids, addLabelIds: adding, removeLabelIds: removing }, { cost: COST.batchModify });
        }
        const rows = await store.labelsOf(this.id, ids);
        const tracked = await this.tracked();
        if (add.includes(ALL)) tracked.add(ALL); // a move has to name the new uid there too
        const states = new Map();
        for (const id of ids) {
          const held = rows.get(id) || { labels: [], seen: true, flagged: false };
          const labels = new Set([...held.labels, ...adding]);
          for (const label of removing) labels.delete(label);
          const state = this.stateOf([...labels], tracked);
          state.seen = adding.includes('UNREAD') ? false : removing.includes('UNREAD') ? true : held.seen;
          state.flagged = adding.includes('STARRED') ? true : removing.includes('STARRED') ? false : held.flagged;
          states.set(id, state);
        }
        await this.announce(await store.applyStates(this.id, states));
        this.syncedAt = 0;
      });
    }
  }

  // ── Messages ──────────────────────────────────────────────────────────────

  // Whether a message has files, for the paperclip on mail loaded without its part list.
  attachmentIds(label) {
    const held = this.withFiles.get(label.id);
    if (held && Date.now() - held.at < ATTACHMENT_IDS_FRESH_MS) return held.ids;
    const query = { q: 'has:attachment', ...(label.id === ALL ? {} : { labelIds: label.id }), ...(['TRASH', 'SPAM'].includes(label.id) ? { includeSpamTrash: true } : {}) };
    const ids = this.api.listIds(query, { background: true }).then((list) => new Set(list));
    this.withFiles.set(label.id, { at: Date.now(), ids });
    ids.catch(() => this.withFiles.delete(label.id));
    return ids;
  }

  async threadOf(messageId) {
    const bare = String(messageId || '').replace(/[<>\s]/g, '');
    if (!bare) return null;
    const known = await store.gmailIdOfMessage(this.id, bare);
    try {
      if (known) return (await this.api.get(`messages/${known}`, { format: 'minimal' }, { cost: COST.getLight })).threadId;
      const { messages } = await this.api.get('messages', { q: `rfc822msgid:${bare}`, maxResults: 1 }, { cost: COST.list });
      return messages?.[0]?.threadId || null;
    } catch (err) {
      if (err.authenticationFailed) throw err;
      return null; // The mail still goes out; Gmail then decides its conversation itself.
    }
  }

  async draftIdOf(messageId) {
    if (!this.drafts.has(messageId)) {
      this.drafts.clear();
      for await (const { items } of this.api.pages('drafts', { maxResults: 500 }, 'drafts', { cost: COST.draftsList })) {
        for (const draft of items) this.drafts.set(draft.message.id, draft.id);
      }
    }
    return this.drafts.get(messageId) || null;
  }

  // Stores a message under a label. Resolves its uid there.
  async insert(label, raw, { seen, flagged, flags, ownMessageId, threadId }) {
    const draft = label.id === 'DRAFT';
    const message = threadId ? { threadId } : {};
    const labelIds = [...(IMMUTABLE.has(label.id) && label.id !== 'SENT' ? [] : [label.id]), ...(seen ? [] : ['UNREAD']), ...(flagged ? ['STARRED'] : [])];
    const stored = draft
      ? await this.api.upload('drafts', { message }, raw, { cost: COST.draftWrite })
      : await this.api.upload('messages', { ...message, labelIds }, raw, { cost: COST.insert, query: { uploadType: 'multipart', internalDateSource: 'dateHeader' } });
    const id = draft ? stored.message.id : stored.id;
    if (draft) this.drafts.set(id, stored.id);
    return this.exclusive(async () => {
      await this.announce(await store.applyStates(this.id, new Map([[id, {
        under: [label.id], seen: draft || !!seen, flagged: !!flagged, flags, ownMessageId: draft ? ownMessageId : null,
      }]])));
      this.syncedAt = 0;
      const [row] = await store.rowsIn(this.id, label.id, { gmailIds: [id] });
      return row?.uid ?? null;
    });
  }

  // A draft keeps its id when another device saves it again, and then holds a new message. Deleting
  // it is final and Gmail has no conditional delete, so each attempt first looks at what the draft
  // holds, with nothing between the two: no retry, no wait for quota or a new token.
  async deleteDraft(gmailId) {
    const draftId = await this.draftIdOf(gmailId);
    if (draftId) {
      for (let attempt = 1; ; attempt++) {
        try {
          const { message } = await this.api.get(`drafts/${draftId}`, { format: 'minimal' }, { cost: COST.getLight + COST.draftWrite });
          if (message?.id === gmailId) await this.api.request('DELETE', `drafts/${draftId}`, { cost: 0, tries: 1, sameToken: true });
          break;
        } catch (err) {
          if (err.status === 404) break;
          if (attempt >= DRAFT_DELETE_TRIES) throw err;
          await new Promise((resolve) => setTimeout(resolve, this.api.wait(attempt)));
        }
      }
    } else if (await this.currentLabels(gmailId)) return this.relabel([gmailId], { add: ['TRASH'] });
    this.drafts.delete(gmailId);
    await this.exclusive(async () => {
      await this.announce(await store.applyStates(this.id, new Map([[gmailId, null]])));
      this.syncedAt = 0;
    });
  }
}

// Runs `work` over a list, at most `width` at a time.
export async function each(list, width, work) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, list.length) }, async () => {
    while (next < list.length) await work(list[next++]);
  }));
}
