// A label is opened as a search for it across every inbox: label:"Invoices".
export const labelQuery = (name) => `label:"${String(name).replace(/[\\"]/g, '\\$&')}"`;

// The label a search shows, when the search is that label and nothing else.
export function labelFromQuery(query) {
  const match = /^label:"((?:\\.|[^"\\])+)"$/.exec(String(query || '').trim());
  return match ? match[1].replace(/\\(["\\])/g, '$1') : null;
}

const PALETTE = ['#d65a14', '#2563eb', '#16a34a', '#9333ea', '#0891b2', '#ca8a04', '#db2777', '#64748b'];
// The color a new label starts with; the server gives the same one (services/tags/labels.js).
export const labelColor = (name) => PALETTE[[...name.toLowerCase()].reduce((sum, ch) => (sum * 31 + ch.codePointAt(0)) >>> 0, 7) % PALETTE.length];
