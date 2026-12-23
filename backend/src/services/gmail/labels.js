// Gmail's labels under the folder names Gmail's IMAP server gives them, which is how the rest of
// the app, and every folder row already stored, knows them.
export const ALL = 'ALL'; // Not a Gmail label: every message outside Spam and Trash.

export const SYSTEM = [
  { id: 'INBOX', path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' },
  { id: null, path: '[Gmail]', name: '[Gmail]', flags: ['\\Noselect', '\\HasChildren'] },
  { id: ALL, path: '[Gmail]/All Mail', name: 'All Mail', specialUse: '\\All' },
  { id: 'DRAFT', path: '[Gmail]/Drafts', name: 'Drafts', specialUse: '\\Drafts' },
  { id: 'IMPORTANT', path: '[Gmail]/Important', name: 'Important' },
  { id: 'SENT', path: '[Gmail]/Sent Mail', name: 'Sent Mail', specialUse: '\\Sent' },
  { id: 'SPAM', path: '[Gmail]/Spam', name: 'Spam', specialUse: '\\Junk' },
  { id: 'STARRED', path: '[Gmail]/Starred', name: 'Starred', specialUse: '\\Flagged' },
  { id: 'TRASH', path: '[Gmail]/Trash', name: 'Trash', specialUse: '\\Trash' },
];

// Labels Gmail sets itself and refuses in a change.
export const IMMUTABLE = new Set(['SENT', 'DRAFT', ALL]);
const HIDDEN = new Set(['TRASH', 'SPAM']);

const box = ({ path, name, specialUse, flags = [] }) => ({
  path, name, delimiter: '/', flags: new Set(flags), listed: true, subscribed: true,
  ...(specialUse ? { specialUse } : {}),
});

export function mailboxList(userLabels) {
  const paths = new Set(SYSTEM.map((label) => label.path.toLowerCase()));
  const own = [];
  for (const label of userLabels) {
    if (paths.has(label.name.toLowerCase())) continue;
    paths.add(label.name.toLowerCase());
    own.push(box({ path: label.name, name: label.name.split('/').at(-1) }));
  }
  // "Work/Clients" can exist without "Work". The tree still needs the parent.
  for (const label of userLabels) {
    const parts = label.name.split('/');
    for (let depth = 1; depth < parts.length; depth++) {
      const path = parts.slice(0, depth).join('/');
      if (!path || paths.has(path.toLowerCase())) continue;
      paths.add(path.toLowerCase());
      own.push(box({ path, name: parts[depth - 1], flags: ['\\Noselect', '\\HasChildren'] }));
    }
  }
  return [...SYSTEM.map(box), ...own.sort((a, b) => a.path.localeCompare(b.path))];
}

// Which of the labels in `tracked` a message with these labels is shown under. Gmail shows mail in
// Trash or Spam nowhere else, though it keeps its other labels.
export function shownUnder(labelIds, tracked) {
  const own = new Set(labelIds);
  for (const id of ['TRASH', 'SPAM']) if (own.has(id)) return tracked.has(id) ? [id] : [];
  const shown = [];
  for (const id of tracked) if (id === ALL || (own.has(id) && !HIDDEN.has(id))) shown.push(id);
  return shown;
}
