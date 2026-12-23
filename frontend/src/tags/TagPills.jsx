import { useStore } from '../store/index.js';
import { labelFromQuery } from './labelQuery.js';
import { useMessageTags } from './tagStore.js';

export function Pill({ tag, small }) {
  return (
    <span
      style={{
        display: 'inline-flex', alignItems: 'center', flexShrink: 0,
        fontSize: small ? 10 : 11, fontWeight: 600, lineHeight: 1,
        padding: small ? '2px 6px' : '3px 8px', borderRadius: 999,
        color: tag.color, background: `${tag.color}1f`, border: `1px solid ${tag.color}55`,
        maxWidth: small ? 110 : 220, boxSizing: 'border-box',
      }}
    >
      <span title={tag.name} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', lineHeight: 1.25 }}>{tag.name}</span>
    </span>
  );
}

const ROW_MAX = 2;

// Compact pills for a message-list row. The label whose folder is open goes without saying.
export function RowTagPills({ message }) {
  const openFolder = useStore((s) => (s.selectedAccountId ? s.selectedFolder : null));
  const openLabel = useStore((s) => labelFromQuery(s.searchQuery));
  const tags = useMessageTags(message.id).filter((tag) => tag.name !== openFolder && tag.name.toLowerCase() !== openLabel?.toLowerCase());
  if (!tags.length) return null;
  const more = tags.slice(ROW_MAX);
  return (
    <span style={{ display: 'inline-flex', gap: 4, flexShrink: 0, alignItems: 'center' }}>
      {tags.slice(0, ROW_MAX).map((tag) => <Pill key={tag.tagId} tag={tag} small />)}
      {more.length > 0 && (
        <span title={more.map((tag) => tag.name).join(', ')} style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--text-tertiary)' }}>+{more.length}</span>
      )}
    </span>
  );
}

// Pills in the reading-pane header; each opens its label. Fragment: lives in a flex row.
export function HeaderTags({ message }) {
  const openLabel = useStore((s) => s.openLabel);
  return useMessageTags(message.id).map((tag) => (
    <button key={tag.tagId} type="button" onClick={() => openLabel(tag.name)} title={`Show everything labeled ${tag.name}`}
      style={{ display: 'inline-flex', padding: 0, border: 'none', background: 'none', cursor: 'pointer' }}>
      <Pill tag={tag} />
    </button>
  ));
}
