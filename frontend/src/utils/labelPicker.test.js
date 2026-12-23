import test from 'node:test';
import assert from 'node:assert/strict';
import { selectedPickerMessage, labelsFor, labelTargets } from './labelPicker.js';
import { labelFromQuery, labelQuery } from '../tags/labelQuery.js';

test('picker captures selected message identity from a sidebar section', () => {
  const s = { selectedMessageId: 'rail', messages: [{ id: 'other' }], searchResults: [], threadMessages: {},
    gtdSections: { todo: { threads: [{ id: 'rail', account_id: 'a1', folder: 'Action' }] } } };
  const captured = selectedPickerMessage(s);
  s.selectedMessageId = 'other';
  assert.deepEqual(captured, { id: 'rail', account_id: 'a1', folder: 'Action', thread_id: undefined, message_count: undefined });
});

test('picker captures the frontmost open message window when the list has no selection', () => {
  const captured = selectedPickerMessage({
    selectedMessageId: null,
    messages: [
      { id: 'behind', account_id: 'a1', folder: 'INBOX' },
      { id: 'front', account_id: 'a1', folder: 'Projects' },
    ],
    messageWindows: [
      { messageId: 'behind', z: 2, minimized: false },
      { messageId: 'front', z: 4, minimized: false },
    ],
  });
  assert.equal(captured.id, 'front');
  assert.equal(captured.folder, 'Projects');
});

test('picker uses the active search row when its id also exists in the mailbox list', () => {
  const captured = selectedPickerMessage({
    selectedMessageId: 'same', searchQuery: 'project',
    messages: [{ id: 'same', account_id: 'a1', folder: 'INBOX' }],
    searchResults: [{ id: 'same', account_id: 'a2', folder: 'Projects' }],
  });
  assert.equal(captured.account_id, 'a2');
  assert.equal(captured.folder, 'Projects');
});

test('a Gmail label is offered only for mail in its inbox, the app\'s own labels everywhere', () => {
  const labels = [
    { name: 'Clients', own: true, accountIds: [] },
    { name: 'Receipts', own: false, accountIds: ['gmail-1'] },
    { name: 'Travel', own: false, accountIds: ['gmail-2'] },
  ];
  const names = messages => labelsFor(labels, messages).map(label => label.name);
  assert.deepEqual(names([{ account_id: 'gmail-1' }]), ['Clients', 'Receipts']);
  assert.deepEqual(names([{ account_id: 'turbify' }]), ['Clients']);
  assert.deepEqual(names([{ account_id: 'turbify' }, { account_id: 'gmail-2' }]), ['Clients', 'Travel']);
});

test('a conversation is labeled whole: its own account, one copy of each email', async () => {
  const getThread = async () => ({ messages: [
    { id: 'm1', account_id: 'a1', folder: 'INBOX', message_id: '<one>' },
    { id: 'duplicate', account_id: 'a1', folder: 'Archive', message_id: '<one>' },
    { id: 'm2', account_id: 'a1', folder: 'INBOX', message_id: '<two>' },
    { id: 'other', account_id: 'a2', folder: 'INBOX', message_id: '<three>' },
  ] });
  const thread = { id: 'm1', account_id: 'a1', folder: 'INBOX', thread_id: 'thread', message_count: 4 };
  assert.deepEqual(await labelTargets([thread, { id: 'single', account_id: 'a2' }], getThread), ['m1', 'm2', 'single']);
  assert.deepEqual(await labelTargets([{ ...thread, id: 'gone', account_id: 'a3' }], getThread), ['gone']);
});

test('a label name survives the trip through the search box', () => {
  for (const name of ['Invoices', 'Work/Clients', 'a "quoted" \\ name']) assert.equal(labelFromQuery(labelQuery(name)), name);
  assert.equal(labelFromQuery('label:"Invoices" from:sam'), null);
  assert.equal(labelFromQuery('invoices'), null);
});
