// Labels across every inbox. On Gmail a label is Gmail's own: a folder holding a copy of the message, so
// what is applied here shows in Gmail too. Every other server has only folders, so there a label is a
// tag kept by this app (store.js). The two are joined by name, so one label can cover all the inboxes.
import { query } from '../db.js';
import { providerProfile } from '../providers.js';
import { applyLabel, removeLabel } from '../labels.js';
import { copiesOfMessage, createDefinition, listDefinitions, setManualTag, tagsForMessages } from './store.js';

const SYSTEM_USES = ['inbox', 'sent', 'drafts', 'trash', 'junk', 'archive', 'all', 'flagged', 'important'];
const SYSTEM_NAMES = ['inbox', 'sent', 'drafts', 'trash', 'spam', 'junk', 'archive', 'all mail', 'starred', 'important', 'chats', '[gmail]'];
const PALETTE = ['#d65a14', '#2563eb', '#16a34a', '#9333ea', '#0891b2', '#ca8a04', '#db2777', '#64748b'];
const key = (name) => name.toLowerCase();
// Gmail does not give label colors over IMAP, so a name always gets the same one here.
export const labelColor = (name) => PALETTE[[...key(name)].reduce((sum, ch) => (sum * 31 + ch.codePointAt(0)) >>> 0, 7) % PALETTE.length];

export const isReservedLabel = (name) => SYSTEM_NAMES.includes(key(name)) || key(name).startsWith('[gmail]/');

async function gmailAccounts(userId) {
  const { rows } = await query('SELECT * FROM email_accounts WHERE user_id = $1 AND enabled = true', [userId]);
  return rows.filter((account) => providerProfile(account)?.labelStore);
}

async function gmailLabelFolders(accounts) {
  if (!accounts.length) return [];
  const { rows } = await query(
    `SELECT account_id, path FROM folders
      WHERE account_id = ANY($1::uuid[]) AND no_select = false
        AND lower(replace(coalesce(special_use, ''), '\\', '')) <> ALL($2::text[])
        AND lower(path) <> ALL($3::text[]) AND lower(path) NOT LIKE '[gmail]/%'
      ORDER BY lower(path)`,
    [accounts.map((account) => account.id), SYSTEM_USES, SYSTEM_NAMES]
  );
  return rows.filter((row) => {
    const mappings = accounts.find((account) => account.id === row.account_id)?.folder_mappings || {};
    return !Object.values(mappings).includes(row.path);
  });
}

// Every label the user has: { name, color, own, accountIds }. `own` is true for one kept by this app,
// which can go on mail in any inbox; accountIds are the Gmail inboxes that have the label themselves.
export async function listLabels(userId) {
  const [definitions, folders] = await Promise.all([
    listDefinitions(userId), gmailAccounts(userId).then(gmailLabelFolders),
  ]);
  const labels = new Map(definitions.map((def) => [key(def.name), { name: def.name, color: def.color, own: true, accountIds: [] }]));
  for (const folder of folders) {
    const label = labels.get(key(folder.path)) || { name: folder.path, color: labelColor(folder.path), own: false, accountIds: [] };
    label.accountIds.push(folder.account_id);
    labels.set(key(folder.path), label);
  }
  return [...labels.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// The labels on each message: tags, plus the Gmail label folders holding a copy of it.
export async function labelsForMessages(userId, messageIds) {
  const [out, accounts] = await Promise.all([tagsForMessages(userId, messageIds), gmailAccounts(userId)]);
  if (!messageIds.length || !accounts.length) return out;
  const folders = await gmailLabelFolders(accounts);
  if (!folders.length) return out;
  const [{ rows }, definitions] = await Promise.all([
    query(
      `SELECT DISTINCT m.id AS message_id, c.folder
         FROM messages m
         JOIN messages c ON c.account_id = m.account_id AND c.is_deleted = false
          AND (c.id = m.id OR (NULLIF(m.message_id, '') IS NOT NULL AND c.message_id = m.message_id))
         JOIN unnest($2::uuid[], $3::text[]) AS f(account_id, path) ON f.account_id = c.account_id AND f.path = c.folder
        WHERE m.id = ANY($1::uuid[])
        ORDER BY c.folder`,
      [messageIds, folders.map((folder) => folder.account_id), folders.map((folder) => folder.path)]
    ),
    listDefinitions(userId),
  ]);
  const colors = new Map(definitions.map((def) => [key(def.name), def.color]));
  for (const row of rows) {
    const labels = (out[row.message_id] ||= []);
    if (labels.some((label) => key(label.name) === key(row.folder))) continue;
    labels.push({ tagId: `gmail:${row.folder}`, name: row.folder, color: colors.get(key(row.folder)) || labelColor(row.folder) });
  }
  return out;
}

// A new Gmail label, listed at once rather than at the next folder sync. Returns the path Gmail gave it.
async function createGmailLabel(imapManager, account, name) {
  const { path } = await imapManager.ensureFolder(account, name, { resolvePath: true });
  await query(
    `INSERT INTO folders (account_id, path, name, delimiter) VALUES ($1, $2, $3, '/') ON CONFLICT (account_id, path) DO NOTHING`,
    [account.id, path, path.split('/').at(-1)]
  );
  return path;
}

async function setGmailLabel(imapManager, account, message, folder, applied) {
  if (applied) return applyLabel(imapManager, account, message, folder);
  const { rows } = await query(
    `SELECT 1 FROM messages WHERE account_id = $1 AND message_id = $2 AND folder <> $3 AND is_deleted = false LIMIT 1`,
    [account.id, message.message_id, folder]
  );
  // The label is the only place left holding the message. Move it to All Mail rather than expunge it,
  // which an account can be set to treat as a delete; removeLabel then only clears our row.
  if (!rows.length && message.folder === folder) {
    const { rows: [allMail] } = await query(
      `SELECT path FROM folders WHERE account_id = $1 AND special_use = '\\All' LIMIT 1`, [account.id]
    );
    if (!allMail) throw new Error('This Gmail inbox has no All Mail folder to keep the email in');
    await imapManager.moveMessage(account, message.uid, folder, allMail.path);
  }
  return removeLabel(imapManager, message, folder);
}

// Put a label on messages, or take it off. `messages` are the user's own rows (ownership checked by the
// caller). Returns { messageIds, folders, created, failed }: every row whose labels changed, the Gmail
// folders touched as { accountId, folder }, the Gmail accounts that got a new label, and how many
// messages could not be changed.
export async function setLabel(imapManager, userId, messages, name, applied) {
  const accounts = new Map((await gmailAccounts(userId)).map((account) => [account.id, account]));
  const gmailFolders = await gmailLabelFolders([...accounts.values()]);
  const changed = new Set();
  const folders = new Map();
  const created = new Set();
  let failed = 0;

  const tagged = messages.filter((message) => !accounts.has(message.account_id));
  if (tagged.length) {
    const find = async () => (await listDefinitions(userId)).find((def) => key(def.name) === key(name));
    const def = await find() || (applied ? await createDefinition(userId, { name, color: labelColor(name) }) || await find() : null);
    for (const message of def ? tagged : []) {
      if (!(await setManualTag(userId, message.id, def.id, applied))) { failed++; continue; }
      for (const id of await copiesOfMessage(userId, message.id)) changed.add(id);
    }
  }

  // One at a time: Gmail allows few connections per account and each change opens one.
  for (const message of messages) {
    const account = accounts.get(message.account_id);
    if (!account) continue;
    const copies = await copiesOfMessage(userId, message.id);
    try {
      let folder = gmailFolders.find((f) => f.account_id === account.id && key(f.path) === key(name))?.path;
      if (!folder && !applied) continue;
      if (!folder) {
        folder = await createGmailLabel(imapManager, account, name);
        gmailFolders.push({ account_id: account.id, path: folder });
        created.add(account.id);
      }
      await setGmailLabel(imapManager, account, message, folder, applied);
      for (const id of copies) changed.add(id);
      folders.set(`${account.id}\n${folder}`, { accountId: account.id, folder });
    } catch (err) {
      failed++;
      console.warn(`Could not ${applied ? 'apply' : 'remove'} a Gmail label on ${message.id}: ${err.message}`);
    }
  }
  return { messageIds: [...changed], folders: [...folders.values()], created: [...created], failed };
}
