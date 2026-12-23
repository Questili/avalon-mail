import { folderRole } from './folderDisplay.js';

// Google OAuth accounts use the Gmail REST API with the gmail.modify scope, which
// permits moving mail to Trash and deleting drafts, but does not allow permanently
// deleting mail already in Trash. App-password Gmail accounts stay on IMAP.
export const GMAIL_TRASH_DELETE_NOTICE =
  'Gmail deletes mail in Trash after 30 days. To delete it sooner, open Gmail.';

const TRASH_PATH_RE = /^(?:\[gmail\]\/|\[google mail\]\/)?(?:trash|bin|deleted|deleted items|deleted messages)$/i;
const SPAM_PATH_RE = /^(?:\[gmail\]\/|\[google mail\]\/)?(?:spam|junk|junk e-?mail|junk mail|bulk mail)$/i;

export function isGmailApiAccount(account) {
  return account?.oauth_provider === 'google';
}

export function isTrashFolder(folderOrPath, account, accountFolders = []) {
  if (!folderOrPath) return false;
  const path = typeof folderOrPath === 'string' ? folderOrPath : folderOrPath.path;
  if (!path) return false;
  const folder = typeof folderOrPath === 'string'
    ? (Array.isArray(accountFolders) ? accountFolders.find(f => f?.path === path) : null) || { path }
    : folderOrPath;
  const role = folderRole(folder, account?.folder_mappings);
  if (role) return role === 'trash';
  return TRASH_PATH_RE.test(path);
}

export function isSpamFolder(folderOrPath, account, accountFolders = []) {
  if (!folderOrPath) return false;
  const path = typeof folderOrPath === 'string' ? folderOrPath : folderOrPath.path;
  if (!path) return false;
  const folder = typeof folderOrPath === 'string'
    ? (Array.isArray(accountFolders) ? accountFolders.find(f => f?.path === path) : null) || { path }
    : folderOrPath;
  const role = folderRole(folder, account?.folder_mappings);
  if (role) return role === 'spam';
  return SPAM_PATH_RE.test(path);
}

export function cannotEmptyFolder(account, folderObj, accountFolders = []) {
  return isGmailApiAccount(account) && isTrashFolder(folderObj, account, accountFolders);
}

export function emptyFolderConfirmMessage(account, folderPath, displayName, t, accountFolders = []) {
  if (isGmailApiAccount(account) && isSpamFolder(folderPath, account, accountFolders)) {
    return `Empty "${displayName}"? Its messages move to Trash.`;
  }
  return t('sidebar.confirmEmpty', { name: displayName });
}

export function cannotDeleteMessage(message, { accounts, folders } = {}) {
  if (!message) return false;
  const account = (accounts || []).find(a => a?.id === message.account_id);
  if (!isGmailApiAccount(account)) return false;
  if (message.is_draft) return false;
  const accountFolders = folders?.[message.account_id] || [];
  const folderObj = accountFolders.find(f => f?.path === message.folder)
    || (message.folder ? { path: message.folder } : null);
  if (folderObj && folderRole(folderObj, account?.folder_mappings) === 'drafts') return false;
  return Boolean(message.in_trash) || isTrashFolder(message.folder, account, accountFolders);
}

export function notifyGmailTrashDelete(addNotification) {
  addNotification({
    title: GMAIL_TRASH_DELETE_NOTICE,
    allowWrap: true,
  });
}
