import { envelopeFromHeaders } from '../messageParser.js';

export const decimalId = (hex) => BigInt(`0x${hex}`).toString();
export const hexId = (decimal) => BigInt(decimal).toString(16);

const ADDRESS_HEADERS = new Set(['from', 'sender', 'reply-to', 'to', 'cc', 'bcc']);

const SINGLE = new Set(['from', 'sender']);

// `a@x, Sales <b@y>` is two people, or one whose name is "a@x, Sales". Decoded, it cannot be told.
// For who wrote and who gets the reply (in mail we sent, that is To and Cc) any second address is
// enough to doubt. In To and Cc of mail we received a misleading name gains its sender nothing over
// writing the address there, and lists of people are too common to download each message for it.
export const isAmbiguous = (headers = [], { ours = false } = {}) => headers.some(({ name, value }) => {
  const field = String(name).toLowerCase();
  const text = String(value).slice(0, 20_000);
  const list = field === 'to' || field === 'cc';
  if (['from', 'sender', 'reply-to'].includes(field) || (ours && list)) return text.split('<').length > 2 || /@[^<]*,[^<]*</.test(text);
  return list && /(^|,)[^<>"]*@[^<>",]*,[^<>"@]*[^<>"@\s][^<>"@]*</.test(text);
});

// The API gives header values already decoded, so a name written as =?utf-8?q?Doe=2C_Jane?= arrives
// as `Doe, Jane <j@x>` with nothing marking that comma as part of the name. A piece without an
// address belongs to the name after it; each name is then written back quoted.
export function requoteAddresses(value, { single = false } = {}) {
  const pieces = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '\\' && quoted) { current += char + (value[++i] ?? ''); continue; }
    if (char === '"') quoted = !quoted;
    if (char === ',' && !quoted && !single && current.includes('@')) { pieces.push(current); current = ''; continue; }
    current += char;
  }
  if (current.trim()) pieces.push(current);
  return pieces.map((piece) => {
    const open = piece.lastIndexOf('<');
    const close = piece.indexOf('>', open);
    if (open < 0 || close < 0) return piece.trim();
    const name = piece.slice(0, open).trim().replace(/^"([\s\S]*)"$/, '$1').replace(/\\(.)/g, '$1').replace(/["\\]/g, '').trim();
    const address = piece.slice(open + 1, close).trim();
    return name ? `"${name}" <${address}>` : `<${address}>`;
  }).join(', ');
}

export function headerBlock(headers = []) {
  const lines = headers.map(({ name, value }) => {
    const flat = String(value ?? '').replace(/[\r\n]+[ \t]*/g, ' ');
    return `${name}: ${ADDRESS_HEADERS.has(String(name).toLowerCase()) ? requoteAddresses(flat, { single: SINGLE.has(String(name).toLowerCase()) && flat.split('<').length === 2 }) : flat}`;
  });
  return Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'utf8');
}

export const headerValue = (headers, name) =>
  headers?.find((header) => header.name?.toLowerCase() === name)?.value;

// `type/sub; name="x"` to its parts. Values arrive decoded, so only quoting is left to undo.
function contentHeader(value) {
  const [head, ...rest] = String(value || '').match(/(?:"(?:\\.|[^"\\])*"|[^;"])+/g) || [''];
  const params = {};
  for (const piece of rest) {
    const at = piece.indexOf('=');
    if (at < 1) continue;
    params[piece.slice(0, at).trim().toLowerCase()] = piece.slice(at + 1).trim().replace(/^"([\s\S]*)"$/, '$1').replace(/\\(.)/g, '$1');
  }
  return { value: head.trim().toLowerCase(), params };
}

// An imapflow bodyStructure from the part tree of format=full, numbered as IMAP numbers parts.
// The tree of an attached message is not entered: the app treats it as one file.
export function structureFromPayload(payload, part = '') {
  if (!payload) return undefined;
  const type = (payload.mimeType || 'text/plain').toLowerCase();
  if (type.startsWith('multipart/')) {
    const node = { type, parameters: contentHeader(headerValue(payload.headers, 'content-type')).params, childNodes: [] };
    if (part) node.part = part;
    node.childNodes = (payload.parts || []).map((child, index) => structureFromPayload(child, `${part ? `${part}.` : ''}${index + 1}`));
    return node;
  }
  const encoding = String(headerValue(payload.headers, 'content-transfer-encoding') || '7bit').trim().toLowerCase();
  const { params } = contentHeader(headerValue(payload.headers, 'content-type'));
  const disposition = contentHeader(headerValue(payload.headers, 'content-disposition'));
  const id = headerValue(payload.headers, 'content-id');
  const bytes = payload.body?.size || 0;
  const node = {
    part: part || '1', type, parameters: params, encoding,
    size: encoding === 'base64' ? Math.ceil(bytes / 57) * 78 : bytes,
  };
  if (id) node.id = id.trim();
  if (disposition.value) {
    node.disposition = disposition.value;
    node.dispositionParameters = disposition.params;
  }
  if (payload.filename) {
    if (!params.name) node.parameters = { ...params, name: payload.filename };
    if (disposition.value) node.dispositionParameters = { ...disposition.params, filename: payload.filename };
  }
  return node;
}

// What an IMAP FETCH of these fields would have given, from an API message resource.
export function fromApiMessage(message) {
  const headers = headerBlock(message.payload?.headers);
  const out = {
    headers,
    envelope: envelopeFromHeaders(headers),
    size: message.sizeEstimate,
    snippet: message.snippet || '',
  };
  if (message.internalDate) out.internalDate = new Date(Number(message.internalDate));
  if (message.payload?.parts || message.payload?.body) out.bodyStructure = structureFromPayload(message.payload);
  return out;
}
