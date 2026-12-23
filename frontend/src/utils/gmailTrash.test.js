import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GMAIL_TRASH_DELETE_NOTICE,
  cannotDeleteMessage,
  cannotEmptyFolder,
  emptyFolderConfirmMessage,
} from './gmailTrash.js';

const GOOGLE_ACCOUNT = { id: 'g1', oauth_provider: 'google', folder_mappings: {} };
const APP_PW_GMAIL = { id: 'g2', oauth_provider: null, imap_host: 'imap.gmail.com', folder_mappings: {} };
const FOLDERS = {
  g1: [
    { path: 'INBOX', name: 'INBOX' },
    { path: '[Gmail]/Trash', name: 'Trash', special_use: '\\Trash' },
    { path: '[Gmail]/Spam', name: 'Spam', special_use: '\\Junk' },
    { path: '[Gmail]/Drafts', name: 'Drafts', special_use: '\\Drafts' },
  ],
  g2: [
    { path: '[Gmail]/Trash', name: 'Trash', special_use: '\\Trash' },
    { path: '[Gmail]/Spam', name: 'Spam', special_use: '\\Junk' },
  ],
};

describe('gmailTrash helpers', () => {
  test('blocks permanent delete only for Trash on Google OAuth accounts', () => {
    const state = { accounts: [GOOGLE_ACCOUNT, APP_PW_GMAIL], folders: FOLDERS };
    assert.equal(cannotDeleteMessage({ account_id: 'g1', folder: '[Gmail]/Trash' }, state), true);
    assert.equal(cannotDeleteMessage({ account_id: 'g1', folder: '[Gmail]/Bin' }, { accounts: [GOOGLE_ACCOUNT], folders: {} }), true);
    assert.equal(cannotDeleteMessage({ account_id: 'g1', folder: 'CustomBin', in_trash: true }, { accounts: [GOOGLE_ACCOUNT], folders: {} }), true);
    // Allowed: Inbox, Spam, Drafts, and app-password Gmail Trash.
    assert.equal(cannotDeleteMessage({ account_id: 'g1', folder: 'INBOX' }, state), false);
    assert.equal(cannotDeleteMessage({ account_id: 'g1', folder: '[Gmail]/Spam' }, state), false);
    assert.equal(cannotDeleteMessage({ account_id: 'g1', folder: '[Gmail]/Drafts' }, state), false);
    assert.equal(cannotDeleteMessage({ account_id: 'g1', folder: '[Gmail]/Trash', is_draft: true }, state), false);
    assert.equal(cannotDeleteMessage({ account_id: 'g2', folder: '[Gmail]/Trash' }, state), false);
  });

  test('hides Empty only for Trash on Google OAuth accounts and rewords Spam confirm', () => {
    const t = (_k, { name }) => `Empty "${name}"? permanent`;
    assert.equal(cannotEmptyFolder(GOOGLE_ACCOUNT, FOLDERS.g1[1], FOLDERS.g1), true);
    assert.equal(cannotEmptyFolder(GOOGLE_ACCOUNT, FOLDERS.g1[2], FOLDERS.g1), false);
    assert.equal(cannotEmptyFolder(APP_PW_GMAIL, FOLDERS.g2[0], FOLDERS.g2), false);

    assert.equal(
      emptyFolderConfirmMessage(GOOGLE_ACCOUNT, '[Gmail]/Spam', 'Spam', t, FOLDERS.g1),
      'Empty "Spam"? Its messages move to Trash.',
    );
    assert.equal(
      emptyFolderConfirmMessage(APP_PW_GMAIL, '[Gmail]/Spam', 'Spam', t, FOLDERS.g2),
      'Empty "Spam"? permanent',
    );
    assert.equal(
      GMAIL_TRASH_DELETE_NOTICE,
      'Gmail deletes mail in Trash after 30 days. To delete it sooner, open Gmail.',
    );
  });
});
