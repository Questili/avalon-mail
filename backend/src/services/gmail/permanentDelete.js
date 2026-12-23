import { usesGmailApi } from '../providers.js';

// Google OAuth accounts use the Gmail REST API with the gmail.modify scope,
// which permits moving mail to Trash and permanently deleting drafts, but does
// not allow permanently deleting mail already in Trash. App-password Gmail
// accounts stay on IMAP and are unaffected.
export const GMAIL_TRASH_DELETE_MESSAGE =
  'Gmail deletes mail in Trash after 30 days. To delete it sooner, open Gmail.';

export function cannotDeleteForever(account, path, trashPaths) {
  if (!usesGmailApi(account) || !path || !trashPaths) return false;
  if (typeof trashPaths.has === 'function') return trashPaths.has(path);
  return Array.isArray(trashPaths) && trashPaths.includes(path);
}
