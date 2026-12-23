import { createContext, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '../store/index.js';
import LogoMark from './LogoMark.jsx';

// The search field belongs to the message list and the account menu to the sidebar, which hold
// their state. Each renders its own into the top bar through one of these elements.
export const TopBarSlots = createContext({ search: null, account: null });

export function useTopBarSlots() {
  const [search, setSearch] = useState(null);
  const [account, setAccount] = useState(null);
  const slots = useMemo(() => ({ search, account }), [search, account]);
  return { slots, setSearch, setAccount };
}

const svg = {
  width: 17, height: 17, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
};

export default function TopBar({ searchRef, accountRef, onOpenCommands }) {
  const { t } = useTranslation();
  const toggleSidebar = useStore(s => s.toggleSidebar);
  const showContacts = useStore(s => s.showContacts);
  const setShowContacts = useStore(s => s.setShowContacts);
  const setShowAdmin = useStore(s => s.setShowAdmin);
  const setAdminTab = useStore(s => s.setAdminTab);

  return (
    <header style={{
      display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0,
      height: 'calc(52px + var(--sat))', padding: 'var(--sat) 14px 0 16px', boxSizing: 'border-box',
      background: 'var(--bg-secondary)', borderBottom: '1px solid var(--border-subtle)',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 9, flexShrink: 0 }}>
        <LogoMark size={32} />
        <span style={{ fontSize: 19, fontWeight: 600, letterSpacing: '-0.025em', color: 'var(--text-primary)', whiteSpace: 'nowrap' }}>
          MailFlow
        </span>
      </div>
      <button type="button" className="icon-btn icon-btn-outlined" onClick={toggleSidebar}
        title={t('sidebar.toggleSidebar')} aria-label={t('sidebar.toggleSidebar')}>
        <svg {...svg} width={15} height={15}><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18M16 9l-3 3 3 3"/></svg>
      </button>
      <div ref={searchRef} style={{ flex: '0 1 600px', minWidth: 140 }} />
      <div style={{ flex: 1 }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
        <button type="button" className="icon-btn" onClick={onOpenCommands} title="Commands" aria-label="Commands">
          <svg {...svg}><path d="M18 3a3 3 0 00-3 3v12a3 3 0 103-3H6a3 3 0 103 3V6a3 3 0 10-3 3h12a3 3 0 000-6z"/></svg>
        </button>
        <button type="button" className="icon-btn" onClick={() => setShowContacts(!showContacts)} aria-pressed={showContacts}
          title={t('contacts.title')} aria-label={t('contacts.title')}>
          <svg {...svg}><path d="M16 21v-2a4 4 0 00-4-4H6a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75"/></svg>
        </button>
        <button type="button" className="icon-btn" onClick={() => { setAdminTab('accounts'); setShowAdmin(true); }}
          title={t('sidebar.settings')} aria-label={t('sidebar.settings')}>
          <svg {...svg}><path d="M12.22 2h-.44a2 2 0 00-2 2v.18a2 2 0 01-1 1.73l-.43.25a2 2 0 01-2 0l-.15-.08a2 2 0 00-2.73.73l-.22.38a2 2 0 00.73 2.73l.15.1a2 2 0 011 1.72v.51a2 2 0 01-1 1.74l-.15.09a2 2 0 00-.73 2.73l.22.38a2 2 0 002.73.73l.15-.08a2 2 0 012 0l.43.25a2 2 0 011 1.73V20a2 2 0 002 2h.44a2 2 0 002-2v-.18a2 2 0 011-1.73l.43-.25a2 2 0 012 0l.15.08a2 2 0 002.73-.73l.22-.39a2 2 0 00-.73-2.73l-.15-.08a2 2 0 01-1-1.74v-.5a2 2 0 011-1.74l.15-.09a2 2 0 00.73-2.73l-.22-.38a2 2 0 00-2.73-.73l-.15.08a2 2 0 01-2 0l-.43-.25a2 2 0 01-1-1.73V4a2 2 0 00-2-2z"/><circle cx="12" cy="12" r="3"/></svg>
        </button>
        <div ref={accountRef} style={{ marginLeft: 8, display: 'flex' }} />
      </div>
    </header>
  );
}
