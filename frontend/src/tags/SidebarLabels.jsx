import { useEffect, useState } from 'react';
import { api } from '../utils/api.js';
import { useStore } from '../store/index.js';
import { bumpTagDefinitions, useTagDefinitionsRevision } from './tagStore.js';
import { labelColor, labelFromQuery } from './labelQuery.js';

const SHOWN = 8;

// Every label in every inbox. Opening one lists its mail from all of them.
export default function SidebarLabels({ headingStyle }) {
  const { searchQuery, openLabel, setAdminTab, setShowAdmin, folders } = useStore();
  const revision = useTagDefinitionsRevision();
  const [labels, setLabels] = useState([]);
  const [showAll, setShowAll] = useState(false);
  const [draft, setDraft] = useState(null);
  const [error, setError] = useState(null);
  const open = labelFromQuery(searchQuery)?.toLowerCase();

  // `folders`: a Gmail label is a folder, so a folder change can add, rename or remove one.
  useEffect(() => {
    let active = true;
    api.labels().then(list => { if (active && Array.isArray(list)) setLabels(list); }).catch(() => {});
    return () => { active = false; };
  }, [revision, folders]);

  const create = async (e) => {
    e.preventDefault();
    const name = draft.trim();
    if (!name) { setDraft(null); return; }
    try {
      await api.tagCreate({ name, color: labelColor(name) });
      setDraft(null);
      setError(null);
      bumpTagDefinitions();
    } catch (err) {
      setError(err.message);
    }
  };

  const listed = showAll ? labels : labels.filter((label, i) => i < SHOWN || label.name.toLowerCase() === open);
  return (
    <section aria-label="Labels">
      <div style={{ ...headingStyle, display: 'flex', alignItems: 'center', gap: 2, paddingRight: 4 }}>
        <span style={{ flex: 1 }}>Labels</span>
        <button type="button" className="icon-btn" title="Manage labels" aria-label="Manage labels" style={{ width: 24, height: 24, color: 'inherit' }}
          onClick={() => { setAdminTab('categories'); setShowAdmin(true); }}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 013 3L7 19l-4 1 1-4z"/></svg>
        </button>
        <button type="button" className="icon-btn" title="New label" aria-label="New label" style={{ width: 24, height: 24, color: 'inherit' }}
          onClick={() => { setDraft(''); setError(null); }}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
        </button>
      </div>
      {draft !== null && (
        <form onSubmit={create} style={{ padding: '2px 8px 6px 12px' }}>
          <input
            autoFocus value={draft} maxLength={80} placeholder="Label name" aria-label="Label name"
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setDraft(null); setError(null); } }}
            onBlur={() => { if (!draft.trim()) setDraft(null); }}
            style={{
              width: '100%', boxSizing: 'border-box', padding: '6px 9px', font: 'inherit', fontSize: 13, outline: 'none',
              background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-primary)',
            }}
          />
          {error && <div role="alert" style={{ marginTop: 4, fontSize: 11.5, color: 'var(--red)' }}>{error}</div>}
        </form>
      )}
      {!labels.length && draft === null && (
        <div style={{ padding: '2px 12px 6px', fontSize: 12.5, color: 'var(--text-tertiary)' }}>No labels yet</div>
      )}
      {listed.map(label => {
        const active = label.name.toLowerCase() === open;
        return (
          <button
            key={label.name}
            type="button"
            data-mailbox-row=""
            className={active ? 'nav-label nav-label-active' : 'nav-label'}
            aria-current={active ? 'page' : undefined}
            title={label.name}
            onClick={() => openLabel(label.name)}
          >
            <span style={{ width: 9, height: 9, borderRadius: 3, flexShrink: 0, background: label.color }} />
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label.name}</span>
          </button>
        );
      })}
      {labels.length > SHOWN && (
        <button type="button" className="nav-label" style={{ fontSize: 12.5, color: 'var(--text-tertiary)' }} onClick={() => setShowAll(!showAll)}>
          {showAll ? 'Show fewer' : `Show all ${labels.length}`}
        </button>
      )}
    </section>
  );
}
