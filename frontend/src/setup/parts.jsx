export const primaryButton = {
  padding: '10px 18px', background: 'var(--accent)', border: '1px solid var(--accent)', borderRadius: 8,
  color: 'var(--accent-text)', cursor: 'pointer', fontSize: 14, fontWeight: 500,
};
export const secondaryButton = {
  ...primaryButton, background: 'transparent', border: '1px solid var(--border)', color: 'var(--text-primary)', textDecoration: 'none',
};

export function Steps({ children }) {
  return (
    <ol style={{
      margin: '0 0 18px', paddingLeft: 20, listStyle: 'decimal', display: 'flex', flexDirection: 'column', gap: 8,
      fontSize: 14, lineHeight: 1.5, color: 'var(--text-secondary)',
    }}>{children}</ol>
  );
}
