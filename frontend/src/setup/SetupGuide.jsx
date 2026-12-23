import { useEffect, useRef, useState } from 'react';
import GoogleSignIn from '../components/GoogleSignIn.jsx';
import LogoMark from '../components/LogoMark.jsx';
import { useStore } from '../store/index.js';
import { api } from '../utils/api.js';
import { primaryButton } from './parts.jsx';
import TurbifySignIn from './TurbifySignIn.jsx';

const link = { background: 'none', border: 'none', padding: 0, color: 'var(--accent)', fontSize: 13, cursor: 'pointer', textDecoration: 'none' };

// Saved, but its mail server has not answered yet, either way.
const isConnecting = (account) => !account.sync_error && !account.last_sync;

function InboxRow({ account, onFix }) {
  const broken = !!account.sync_error;
  const connecting = isConnecting(account);
  return (
    <li style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '11px 14px', borderTop: '1px solid var(--border-subtle)' }}>
      <span aria-hidden="true" style={{ width: 10, height: 10, borderRadius: '50%', background: account.color, flexShrink: 0 }} />
      <span style={{ flex: 1, minWidth: 0, fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {account.email_address}
      </span>
      {broken && <button type="button" onClick={onFix} style={link}>Fix</button>}
      <span style={{ fontSize: 13, color: broken ? 'var(--red)' : connecting ? 'var(--text-tertiary)' : 'var(--green)' }}>
        {broken ? 'Not connected' : connecting ? 'Connecting…' : 'Added'}
      </span>
    </li>
  );
}

function Provider({ name, detail, onClick }) {
  return (
    <button type="button" className="setup-provider" onClick={onClick} style={{
      display: 'flex', alignItems: 'center', gap: 12, width: '100%', padding: '13px 14px', textAlign: 'left',
      background: 'transparent', border: 'none', borderTop: '1px solid var(--border-subtle)', color: 'var(--text-primary)', cursor: 'pointer',
    }}>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: 'block', fontSize: 14, fontWeight: 500 }}>{name}</span>
        <span style={{ display: 'block', fontSize: 13, color: 'var(--text-tertiary)', marginTop: 2 }}>{detail}</span>
      </span>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="2" aria-hidden="true">
        <polyline points="9 18 15 12 9 6"/>
      </svg>
    </button>
  );
}

const list = {
  margin: 0, padding: 0, listStyle: 'none', border: '1px solid var(--border)', borderTop: 'none', borderRadius: 10,
  background: 'var(--bg-secondary)', overflow: 'hidden', boxShadow: 'inset 0 1px 0 var(--border)',
};

// What a new user sees after signing up: add each inbox, then open the mail app.
export default function SetupGuide() {
  const { accounts, setAccounts, setSetupGuideOpen, setAccountsIntent, setAdminTab, setShowAdmin } = useStore();
  const [step, setStep] = useState('list'); // 'list' | 'gmail' | 'turbify'
  const [googleReady, setGoogleReady] = useState(true);
  const headingRef = useRef(null);

  const reload = () => api.getAccounts().then(setAccounts).catch(console.error);

  useEffect(() => {
    api.getIntegrationsStatus().then(d => setGoogleReady(!!d?.google?.signIn)).catch(() => {});
  }, []);
  // Google's tab normally reports back by itself; when the browser has cut the two apart, coming
  // back to this one still shows the new inbox. An inbox that failed is left to GoogleSignIn.
  useEffect(() => {
    if (step !== 'gmail') return undefined;
    const before = new Set(accounts.map(a => a.id));
    const onFocus = () => api.getAccounts().then((next) => {
      setAccounts(next);
      if (next.some(a => !before.has(a.id) && !a.sync_error)) setStep('list');
    }).catch(console.error);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [step]); // eslint-disable-line react-hooks/exhaustive-deps -- compared with the inboxes there when the step began
  const waiting = step === 'list' && accounts.some(isConnecting);
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setInterval(reload, 3000);
    return () => clearInterval(timer);
  }, [waiting]); // eslint-disable-line react-hooks/exhaustive-deps -- reload only uses the store
  useEffect(() => { headingRef.current?.focus(); }, [step]);

  const openSettings = (intent) => {
    setAccountsIntent(intent);
    setAdminTab('accounts');
    setShowAdmin(true);
    setSetupGuideOpen(false);
  };
  const added = () => { reload(); setStep('list'); };

  const count = accounts.length;
  const title = step === 'gmail' ? 'Add a Gmail inbox' : step === 'turbify' ? 'Add a Turbify inbox' : count ? 'Your inboxes' : 'Add your inboxes';

  return (
    <div style={{ height: 'var(--app-height, 100svh)', overflowY: 'auto', background: 'var(--bg-primary)', color: 'var(--text-primary)' }}>
      <div style={{ maxWidth: 520, margin: '0 auto', padding: '56px 24px 64px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 36 }}>
          <LogoMark size={32} />
          <span style={{ fontSize: 18, fontWeight: 600, letterSpacing: '-0.02em' }}>MailFlow</span>
        </div>

        {step !== 'list' && (
          <button type="button" onClick={() => setStep('list')} style={{ ...link, marginBottom: 14 }}>Back</button>
        )}
        <h1 ref={headingRef} tabIndex={-1} style={{ margin: '0 0 8px', fontSize: 24, fontWeight: 600, letterSpacing: '-0.02em', outline: 'none' }}>{title}</h1>

        {step === 'gmail' && (
          <div style={{ marginTop: 18 }}>
            <GoogleSignIn embedded onSignedIn={(r) => (r.connection === 'connected' ? added() : reload())} onDone={added} onCancel={() => setStep('list')} />
          </div>
        )}
        {step === 'turbify' && (
          <div style={{ marginTop: 18 }}>
            <TurbifySignIn name={accounts.at(-1)?.name} onDone={added} onCancel={() => setStep('list')} />
          </div>
        )}
        {step === 'list' && (
          <>
            <p style={{ margin: '0 0 22px', fontSize: 14, lineHeight: 1.5, color: 'var(--text-secondary)' }}>
              {count
                ? 'Add another, or open your mail. You can add more later in Settings.'
                : 'Connect each email address once and they all open together here.'}
            </p>
            {count > 0 && (
              <>
                <ul data-setup-inboxes style={list}>
                  {accounts.map(a => <InboxRow key={a.id} account={a} onFix={() => openSettings({ accountId: a.id, action: 'focus' })} />)}
                </ul>
                <h2 style={{ margin: '28px 0 10px', fontSize: 14, fontWeight: 600 }}>Add another inbox</h2>
              </>
            )}
            <div style={list}>
              <Provider name="Gmail" detail="Sign in with Google" onClick={() => (googleReady ? setStep('gmail') : openSettings({ action: 'add' }))} />
              <Provider name="Turbify business mail" detail="Use an app password from Turbify" onClick={() => setStep('turbify')} />
              <Provider name="Another provider" detail="Outlook, Yahoo, iCloud and others" onClick={() => openSettings({ action: 'add' })} />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 20, marginTop: 24 }}>
              {count > 0
                ? <button type="button" onClick={() => setSetupGuideOpen(false)} style={primaryButton}>Open my mail</button>
                : <button type="button" onClick={() => setSetupGuideOpen(false)} style={link}>Skip for now</button>}
              <a href="/guide.html" target="_blank" rel="noreferrer" style={link}>Setup guide</a>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
