import { useId, useState } from 'react';
import PasswordInput from '../components/PasswordInput.jsx';
import { useStore } from '../store/index.js';
import { api } from '../utils/api.js';
import { emailDomain } from '../utils/providerDetect.js';
import { primaryButton, secondaryButton, Steps } from './parts.jsx';
import { turbifyAccount, turbifyError, TURBIFY_ACCOUNT_URL, TURBIFY_SERVERS } from './setupGuide.js';

const label = { display: 'block', fontSize: 13, color: 'var(--text-secondary)', marginBottom: 6 };
const input = {
  width: '100%', padding: '10px 14px', background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
  borderRadius: 8, color: 'var(--text-primary)', fontSize: 14, boxSizing: 'border-box',
};
const strong = { color: 'var(--text-primary)', fontWeight: 600 };

// Turbify business mail: how to make an app password there, and the form that uses it.
export default function TurbifySignIn({ email: initialEmail = '', name: initialName = '', onDone, onCancel }) {
  const id = useId();
  const accounts = useStore(s => s.accounts);
  const anotherTurbify = accounts.some(a => a.smtp_host === TURBIFY_SERVERS.smtp_host);
  const [name, setName] = useState(initialName);
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    const address = email.trim().toLowerCase();
    if (!emailDomain(address)) { setError('Enter the full email address, like you@yourbusiness.com.'); return; }
    if (accounts.some(a => a.email_address?.toLowerCase() === address)) { setError('That inbox is already added.'); return; }
    if (!password.trim()) { setError('Paste the app password from Turbify.'); return; }
    setBusy(true);
    setError('');
    try {
      onDone(await api.addAccount(turbifyAccount({ name, email, password }, accounts), { wait: true }));
    } catch (err) {
      setError(turbifyError(err));
      setBusy(false);
      // The refused inbox existed while the server tried it, so a list loaded meanwhile has it.
      api.getAccounts().then(useStore.getState().setAccounts).catch(() => {});
    }
  };

  return (
    <div data-turbify-sign-in>
      <Steps>
        <li>
          <a href={TURBIFY_ACCOUNT_URL} target="_blank" rel="noreferrer" style={{ color: 'var(--accent)' }}>
            Open your Turbify account page
          </a>
          {' '}and sign in with the inbox you want to add.
          {anotherTurbify && ' Sign out of the last one there first.'}
        </li>
        <li>
          Under <span style={strong}>Security &amp; Privacy</span>, choose
          {' '}<span style={strong}>Manage App Passwords</span>.
        </li>
        <li>
          Pick <span style={strong}>Other</span>, type MailFlow, then choose
          {' '}<span style={strong}>Generate</span>.
        </li>
        <li>
          Copy the password and paste it below.
        </li>
      </Steps>
      <form onSubmit={submit} noValidate style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div>
          <label htmlFor={`${id}-email`} style={label}>Turbify email address</label>
          <input id={`${id}-email`} type="email" autoComplete="off" value={email} onChange={e => setEmail(e.target.value)} style={input} />
        </div>
        <div>
          <label htmlFor={`${id}-pass`} style={label}>App password</label>
          <PasswordInput id={`${id}-pass`} autoComplete="off" value={password} onChange={e => setPassword(e.target.value)} style={input} />
        </div>
        <div>
          <label htmlFor={`${id}-name`} style={label}>Your name, as people see it on your emails</label>
          <input id={`${id}-name`} type="text" autoComplete="name" value={name} onChange={e => setName(e.target.value)} style={input} />
        </div>
        {error && (
          <div role="alert" style={{
            padding: '10px 14px', background: 'rgba(248,113,113,0.1)', border: '1px solid rgba(248,113,113,0.3)',
            borderRadius: 8, color: 'var(--red)', fontSize: 13, lineHeight: 1.5, overflowWrap: 'anywhere',
          }}>{error}</div>
        )}
        <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
          <button type="submit" disabled={busy} style={{ ...primaryButton, opacity: busy ? 0.6 : 1, cursor: busy ? 'default' : 'pointer' }}>
            {busy ? 'Connecting…' : 'Connect inbox'}
          </button>
          <button type="button" onClick={onCancel} disabled={busy} style={{ ...secondaryButton, opacity: busy ? 0.6 : 1 }}>Cancel</button>
        </div>
      </form>
    </div>
  );
}
