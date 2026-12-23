import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../utils/api.js';
import { labelsFor, labelTargets } from '../utils/labelPicker.js';
import { invalidateTags, requestTags, useTagDefinitionsRevision, useTagStore } from './tagStore.js';

const MAX_IDS = 200;
const note = { padding: '10px 12px', fontSize: 12.5, color: 'var(--text-tertiary)' };

const TagIcon = ({ size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
    <path d="M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/>
  </svg>
);
export { TagIcon as LabelIcon };

// Every label that can go on `messages`, as checkboxes, with a box to find one or make a new one.
export default function LabelPicker({ messages }) {
  const { t } = useTranslation();
  const [labels, setLabels] = useState(null);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const byMessage = useTagStore(s => s.byMessage);
  const revision = useTagDefinitionsRevision();
  const messageKey = messages.map(message => message.id).join();

  useEffect(() => {
    let active = true;
    api.labels().then(list => { if (active) setLabels(list); }).catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [revision]);
  useEffect(() => { messageKey.split(',').forEach(requestTags); }, [messageKey]);

  const typed = query.trim();
  const same = name => name.toLowerCase() === typed.toLowerCase();
  const usable = useMemo(() => labelsFor(labels || [], messages), [labels, messages]);
  const shown = usable.filter(label => label.name.toLowerCase().includes(typed.toLowerCase()));
  const canCreate = labels && typed && !usable.some(label => same(label.name));

  const having = name => messages.filter(message => byMessage[message.id]?.some(tag => tag.name.toLowerCase() === name.toLowerCase())).length;

  const change = async (name, applied) => {
    if (busy) return;
    setBusy(name);
    setError(null);
    try {
      const ids = await labelTargets(messages, api.getThread);
      for (let i = 0; i < ids.length; i += MAX_IDS) await api.labelSet(ids.slice(i, i + MAX_IDS), name, applied);
      if (same(name)) setQuery('');
      setLabels(await api.labels());
    } catch (e) {
      setError(e.message);
    } finally {
      invalidateTags(messageKey.split(','));
      setBusy(null);
    }
  };

  const row = {
    display: 'flex', alignItems: 'center', gap: 10, width: '100%', boxSizing: 'border-box', padding: '7px 12px',
    background: 'none', border: 'none', cursor: 'pointer', font: 'inherit', fontSize: 13, textAlign: 'left', color: 'var(--text-primary)',
  };
  const hover = {
    onMouseEnter: e => { e.currentTarget.style.background = 'var(--bg-tertiary)'; },
    onMouseLeave: e => { e.currentTarget.style.background = 'none'; },
  };

  return (
    <div>
      <div style={{ padding: 8, borderBottom: '1px solid var(--border-subtle)' }}>
        <input
          autoFocus
          value={query}
          maxLength={80}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => {
            if (e.key !== 'Enter' || !typed) return;
            e.preventDefault();
            const match = shown.find(label => same(label.name)) || (shown.length === 1 && !canCreate ? shown[0] : null);
            if (match) change(match.name, having(match.name) < messages.length);
            // Typed before the list arrived: the server uses the label of that name if there is one.
            else if (canCreate || !labels) change(typed, true);
          }}
          placeholder="Find or create a label"
          aria-label="Find or create a label"
          style={{
            width: '100%', boxSizing: 'border-box', padding: '6px 9px', font: 'inherit', fontSize: 13,
            background: 'var(--bg-tertiary)', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-primary)', outline: 'none',
          }}
        />
      </div>
      <div style={{ maxHeight: 285, overflowY: 'auto', padding: '4px 0' }}>
        {!labels && !error && <div style={note}>{t('common.loading')}</div>}
        {labels && !shown.length && !canCreate && <div style={note}>No labels yet. Type a name to create one.</div>}
        {shown.map(label => {
          const count = having(label.name);
          const all = count === messages.length;
          return (
            <label key={label.name} style={{ ...row, opacity: busy === label.name ? 0.55 : 1 }} {...hover}>
              <input
                type="checkbox"
                className="row-check"
                checked={all}
                ref={el => { if (el) el.indeterminate = count > 0 && !all; }}
                aria-disabled={Boolean(busy)}
                onChange={() => change(label.name, !all)}
              />
              <span style={{ width: 9, height: 9, borderRadius: 3, flexShrink: 0, background: label.color }} />
              <span title={label.name} style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label.name}</span>
            </label>
          );
        })}
        {canCreate && (
          <button type="button" style={{ ...row, opacity: busy ? 0.55 : 1 }} disabled={Boolean(busy)} onClick={() => change(typed, true)} {...hover}>
            <TagIcon />
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>Create “{typed}”</span>
          </button>
        )}
      </div>
      {error && <div role="alert" style={{ ...note, color: 'var(--red)', borderTop: '1px solid var(--border-subtle)' }}>{error}</div>}
    </div>
  );
}

// The picker as a popover under `anchor`, or near the top of the window when opened from the keyboard.
export function LabelPopover({ messages, anchor = null, onClose }) {
  const ref = useRef(null);
  const [pos, setPos] = useState(null);

  useLayoutEffect(() => {
    const rect = anchor?.getBoundingClientRect();
    const { offsetWidth, offsetHeight } = ref.current;
    setPos(rect ? {
      left: Math.max(8, Math.min(rect.left, window.innerWidth - offsetWidth - 8)),
      top: Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - Math.max(offsetHeight, 340) - 8)),
    } : { left: (window.innerWidth - offsetWidth) / 2, top: window.innerHeight * 0.15 });
  }, [anchor]);

  // Escape closes this alone, wherever the focus is, not the message behind it.
  useEffect(() => {
    const onKey = e => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
      anchor?.focus();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [anchor, onClose]);

  return createPortal(
    <>
      <div onClick={onClose} aria-hidden style={{ position: 'fixed', inset: 0, zIndex: 9400 }} />
      <div
        ref={ref}
        role="dialog"
        aria-label="Labels"
        onKeyDown={e => e.stopPropagation()}
        style={{
          position: 'fixed', left: pos?.left ?? 0, top: pos?.top ?? 0, opacity: pos ? 1 : 0,
          width: 264, zIndex: 9401, overflow: 'hidden', fontFamily: 'var(--font-sans)',
          background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 10, boxShadow: 'var(--shadow-popover)',
        }}
      >
        <LabelPicker messages={messages} />
      </div>
    </>,
    document.body,
  );
}
