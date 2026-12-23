import { selectedMessage } from './messageHotkeys.js';

export function selectedPickerMessage(state) {
  const row = selectedMessage(state);
  if (!row?.account_id) return null;
  return { id: row.id, account_id: row.account_id, folder: row.folder,
    thread_id: row.thread_id, message_count: row.message_count };
}

// The labels that can go on these messages: this app's own anywhere, a Gmail label only in its inbox.
export function labelsFor(labels, messages) {
  const accountIds = new Set(messages.map(message => message.account_id));
  return labels.filter(label => label.own || label.accountIds.some(id => accountIds.has(id)));
}

// The ids to label. A row that stands for a conversation labels all of it, one copy of each email.
export async function labelTargets(messages, getThread) {
  const ids = await Promise.all(messages.map(async message => {
    if (!message.thread_id || !(Number(message.message_count) > 1)) return [message.id];
    const { messages: thread = [] } = await getThread(message.thread_id, message.folder, false);
    const seen = new Set();
    const found = thread.filter(row => {
      const key = row.message_id || row.id;
      if (row.account_id !== message.account_id || seen.has(key)) return false;
      seen.add(key);
      return true;
    }).map(row => row.id);
    return found.length ? found : [message.id];
  }));
  return [...new Set(ids.flat())];
}
