const KEY = 'mailflow_setup_guide';

// Turbify business mail, from help.turbify.com/article/imap-settings-business-mail. Its incoming
// server is Yahoo's own; only the outgoing one is specific to business mail.
export const TURBIFY_SERVERS = {
  imap_host: 'imap.mail.yahoo.com', imap_port: 993,
  smtp_host: 'smtp.bizmail.yahoo.com', smtp_port: 465, smtp_tls: 'SSL',
};
export const TURBIFY_ACCOUNT_URL = 'https://mail.turbify.com/accountinfo';

const COLORS = ['#3b82f6', '#f97316', '#22c55e', '#a855f7', '#eab308', '#06b6d4', '#ec4899'];

export function rememberSetupGuide(userId, open) {
  if (userId) localStorage.setItem(KEY, `${userId}:${open ? 'open' : 'closed'}`);
}

export function setupGuideLeftOpen(userId) {
  return localStorage.getItem(KEY) === `${userId}:open`;
}

// Shown to someone with no inboxes until they close it, and again after a reload if it was open.
export function shouldOpenSetupGuide(userId, accounts) {
  return accounts.length ? setupGuideLeftOpen(userId) : localStorage.getItem(KEY) !== `${userId}:closed`;
}

export function turbifyAccount({ name, email, password }, accounts) {
  const address = email.trim();
  return {
    ...TURBIFY_SERVERS,
    name: name.trim() || address,
    email_address: address,
    auth_user: address,
    // Shown in groups on some pages; the spaces are not part of it.
    auth_pass: password.replace(/\s+/g, ''),
    color: COLORS[accounts.length % COLORS.length],
  };
}

export function turbifyError(err) {
  if (err.code === 'auth_failed') {
    return 'Turbify didn’t accept that sign-in. Check the email address, and use the app password, not your usual password.';
  }
  if (err.code === 'connection') return 'Couldn’t connect to Turbify. Wait a minute, then try again.';
  return err.message;
}
