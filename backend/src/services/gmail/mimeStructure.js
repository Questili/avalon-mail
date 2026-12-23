const MAX_DEPTH = 100;
const MAX_PARTS = 2000;

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const MIME_HEADERS = new Set([
  'content-type',
  'content-transfer-encoding',
  'content-disposition',
  'content-id',
  'content-description',
  'content-md5',
  'content-language',
  'content-location',
]);

const ENVELOPE_HEADERS = new Set([
  'date',
  'subject',
  'from',
  'sender',
  'reply-to',
  'to',
  'cc',
  'bcc',
  'in-reply-to',
  'message-id',
]);

const JOIN_DUPLICATES = new Set(['content-language', 'to', 'cc', 'bcc']);

const UTF8_DECODER = new TextDecoder('utf-8');
const WINDOWS_1252_DECODER = (() => {
  try {
    return new TextDecoder('windows-1252');
  } catch {
    return null;
  }
})();

const DECODER_CACHE = new Map();

function decodeBytesPreferUtf8(bytes) {
  const utf8 = UTF8_DECODER.decode(bytes);
  if (!utf8.includes('\uFFFD') || !WINDOWS_1252_DECODER) return utf8;
  return WINDOWS_1252_DECODER.decode(bytes);
}

function getTextDecoder(charset) {
  const raw = String(charset || '').split('*')[0].trim().toLowerCase();
  if (!raw) return null;
  if (DECODER_CACHE.has(raw)) return DECODER_CACHE.get(raw);

  let label = raw;
  if (label === 'us-ascii' || label === 'ascii') label = 'utf-8';
  else if (label.startsWith('win-') || label.startsWith('win_')) label = `windows-${label.slice(4)}`;
  else if (label.startsWith('cp') && /^\d+$/.test(label.slice(2))) label = `windows-${label.slice(2)}`;

  let decoder = null;
  try {
    decoder = new TextDecoder(label);
  } catch {
    const compact = label.replace(/[_-\s]/g, '');
    if (compact.startsWith('iso8859') && /^\d+$/.test(compact.slice(7))) {
      try {
        decoder = new TextDecoder(`iso-8859-${compact.slice(7)}`);
      } catch {
        decoder = null;
      }
    }
  }

  if (DECODER_CACHE.size < 64) DECODER_CACHE.set(raw, decoder);
  return decoder;
}

function decodeWithCharset(bytes, charset) {
  const decoder = getTextDecoder(charset);
  if (decoder) return decoder.decode(bytes);
  return decodeBytesPreferUtf8(bytes);
}

function hexVal(code) {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function decodeQBytes(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x5F) {
      out.push(0x20);
    } else if (code === 0x3D && i + 2 < text.length) {
      const hi = hexVal(text.charCodeAt(i + 1));
      const lo = hexVal(text.charCodeAt(i + 2));
      if (hi >= 0 && lo >= 0) {
        out.push((hi << 4) | lo);
        i += 2;
        continue;
      }
      out.push(code);
    } else {
      out.push(code & 0xFF);
    }
  }
  return Buffer.from(out);
}

function decodePercentBytes(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x25 && i + 2 < text.length) {
      const hi = hexVal(text.charCodeAt(i + 1));
      const lo = hexVal(text.charCodeAt(i + 2));
      if (hi >= 0 && lo >= 0) {
        out.push((hi << 4) | lo);
        i += 2;
        continue;
      }
    }
    if (code < 0x80) {
      out.push(code);
    } else {
      const encoded = Buffer.from(text[i], 'utf8');
      for (let j = 0; j < encoded.length; j++) out.push(encoded[j]);
    }
  }
  return Buffer.from(out);
}

function isLinearWsOnly(str, start, end) {
  for (let i = start; i < end; i++) {
    const c = str.charCodeAt(i);
    if (c !== 0x20 && c !== 0x09 && c !== 0x0D && c !== 0x0A) return false;
  }
  return true;
}

function hasWhitespaceOrControl(str, start, end) {
  for (let i = start; i < end; i++) {
    const c = str.charCodeAt(i);
    if (c <= 0x20 || c === 0x7F) return true;
  }
  return false;
}

// Linear-time RFC 2047 decoder; merges consecutive encoded-words sharing a charset
// before decoding so split multi-byte UTF-8 sequences reconstruct cleanly.
function decodeMimeWords(str) {
  if (!str || !str.includes('=?')) return str || '';
  const n = str.length;
  const out = [];
  let i = 0;
  let pendingCharset = null;
  let pendingChunks = null;

  const flushPending = () => {
    if (!pendingChunks) return;
    const joined = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks);
    out.push(decodeWithCharset(joined, pendingCharset));
    pendingCharset = null;
    pendingChunks = null;
  };

  while (i < n) {
    const pos = str.indexOf('=?', i);
    if (pos === -1) {
      flushPending();
      out.push(str.slice(i));
      break;
    }

    const q1 = str.indexOf('?', pos + 2);
    const enc = q1 > pos + 2 && q1 + 2 < n && str[q1 + 2] === '?' ? str[q1 + 1] : '';
    const validEnc = enc === 'B' || enc === 'b' || enc === 'Q' || enc === 'q';
    const q2 = validEnc ? str.indexOf('?=', q1 + 3) : -1;

    if (
      q2 === -1
      || hasWhitespaceOrControl(str, pos + 2, q1)
      || hasWhitespaceOrControl(str, q1 + 3, q2)
    ) {
      flushPending();
      out.push(str.slice(i, pos + 2));
      i = pos + 2;
      continue;
    }

    const charset = str.slice(pos + 2, q1).split('*')[0].trim().toLowerCase() || 'utf-8';
    const payload = str.slice(q1 + 3, q2);
    const bytes = (enc === 'Q' || enc === 'q') ? decodeQBytes(payload) : Buffer.from(payload, 'base64');

    if (pendingChunks && isLinearWsOnly(str, i, pos)) {
      if (charset === pendingCharset) {
        pendingChunks.push(bytes);
      } else {
        flushPending();
        pendingCharset = charset;
        pendingChunks = [bytes];
      }
    } else {
      flushPending();
      if (pos > i) out.push(str.slice(i, pos));
      pendingCharset = charset;
      pendingChunks = [bytes];
    }

    i = q2 + 2;
  }

  flushPending();
  return out.join('');
}

function isFieldNameByte(b) {
  return b >= 0x21 && b <= 0x7E && b !== 0x3A;
}

function findHeaderColon(raw, start, end) {
  for (let i = start; i < end; i++) {
    const b = raw[i];
    if (b === 0x3A) return i > start ? i : -1;
    if (!isFieldNameByte(b)) return -1;
  }
  return -1;
}

function splitHeaderBody(raw, start, end) {
  let pos = start;
  let sawHeader = false;

  while (pos < end) {
    const lf = raw.indexOf(0x0A, pos);
    const hasLf = lf !== -1 && lf < end;
    const lineEnd = hasLf ? (lf > pos && raw[lf - 1] === 0x0D ? lf - 1 : lf) : end;
    const nextPos = hasLf ? lf + 1 : end;

    if (lineEnd === pos) {
      return { headerEnd: nextPos, bodyStart: nextPos };
    }

    const b0 = raw[pos];
    if (b0 !== 0x20 && b0 !== 0x09) {
      if (findHeaderColon(raw, pos, lineEnd) !== -1) sawHeader = true;
    }

    pos = nextPos;
  }

  // No blank line found: treat header-only blocks as headers with empty body,
  // and headerless slices as body with empty headers.
  return sawHeader
    ? { headerEnd: end, bodyStart: end }
    : { headerEnd: start, bodyStart: start };
}

function parseHeaders(raw, start, headerEnd, includeEnvelope) {
  const map = new Map();
  let pos = start;
  let currentName = null;
  let currentParts = [];

  const flush = () => {
    if (!currentName) return;
    const val = currentParts.join('').trim();
    if (val) {
      if (!map.has(currentName)) {
        map.set(currentName, val);
      } else if (JOIN_DUPLICATES.has(currentName)) {
        map.set(currentName, `${map.get(currentName)}, ${val}`);
      }
    }
    currentName = null;
    currentParts = [];
  };

  while (pos < headerEnd) {
    const lf = raw.indexOf(0x0A, pos);
    const hasLf = lf !== -1 && lf < headerEnd;
    const lineEnd = hasLf ? (lf > pos && raw[lf - 1] === 0x0D ? lf - 1 : lf) : headerEnd;
    const nextPos = hasLf ? lf + 1 : headerEnd;

    if (lineEnd === pos) break;

    const b0 = raw[pos];
    if (b0 === 0x20 || b0 === 0x09) {
      if (currentName) {
        currentParts.push(decodeBytesPreferUtf8(raw.subarray(pos, lineEnd)));
      }
    } else {
      flush();
      const colon = findHeaderColon(raw, pos, lineEnd);
      if (colon !== -1) {
        const name = raw.toString('ascii', pos, colon).toLowerCase();
        if (MIME_HEADERS.has(name) || (includeEnvelope && ENVELOPE_HEADERS.has(name))) {
          let valStart = colon + 1;
          while (valStart < lineEnd && (raw[valStart] === 0x20 || raw[valStart] === 0x09)) valStart++;
          currentName = name;
          currentParts = [decodeBytesPreferUtf8(raw.subarray(valStart, lineEnd))];
        }
      }
    }

    pos = nextPos;
  }

  flush();
  return map;
}

function skipComment(str, pos) {
  let depth = 0;
  const n = str.length;
  while (pos < n) {
    const c = str[pos];
    if (c === '\\' && pos + 1 < n) {
      pos += 2;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return pos + 1;
    }
    pos++;
  }
  return n;
}

function skipWsAndComments(str, pos) {
  const n = str.length;
  while (pos < n) {
    const c = str[pos];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      pos++;
    } else if (c === '(') {
      pos = skipComment(str, pos);
    } else {
      break;
    }
  }
  return pos;
}

function stripComments(str) {
  if (!str || !str.includes('(')) return str || '';
  const n = str.length;
  let out = '';
  let inQuote = false;
  let i = 0;
  while (i < n) {
    const c = str[i];
    if (inQuote) {
      if (c === '\\' && i + 1 < n) {
        out += str.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (c === '"') inQuote = false;
      out += c;
      i++;
      continue;
    }
    if (c === '"') {
      inQuote = true;
      out += c;
      i++;
    } else if (c === '(') {
      i = skipComment(str, i);
      out += ' ';
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

function looksLikeInlineRfc2231(value) {
  const q1 = value.indexOf("'");
  if (q1 <= 0) return null;
  const q2 = value.indexOf("'", q1 + 1);
  if (q2 === -1 || q2 + 1 >= value.length) return null;

  const charset = value.slice(0, q1);
  for (let i = 0; i < charset.length; i++) {
    const c = charset.charCodeAt(i);
    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95;
    if (!ok) return null;
  }

  for (let i = q1 + 1; i < q2; i++) {
    const c = value.charCodeAt(i);
    const ok = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45;
    if (!ok) return null;
  }

  for (let i = q2 + 1; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 39 || c < 0x20 || c >= 0x80) return null;
  }

  if (!getTextDecoder(charset)) return null;
  return { charset, encoded: value.slice(q2 + 1) };
}

function resolveStructuredParams(pairs) {
  if (!pairs.length) return undefined;
  const rawParams = {};

  for (const [key, rawVal] of pairs) {
    if (!UNSAFE_KEYS.has(key)) {
      rawParams[key] = rawVal;
    }
  }

  // Match imapflow's fallback for RFC 2231 values placed in plain `filename`.
  if (rawParams.filename && !rawParams['filename*']) {
    const decodedFilename = decodeMimeWords(rawParams.filename);
    const inline = looksLikeInlineRfc2231(decodedFilename);
    if (inline) {
      rawParams['filename*'] = `${inline.charset}''${inline.encoded}`;
    }
  }

  const params = {};
  const continuations = new Map();
  for (const key of Object.keys(rawParams)) {
    const val = rawParams[key];
    const match = /\*(?:(\d+)\*?)?$/.exec(key);
    if (!match) {
      params[key] = decodeMimeWords(val);
      continue;
    }

    const actualKey = key.slice(0, match.index).toLowerCase();
    if (!actualKey || UNSAFE_KEYS.has(actualKey)) continue;

    const nr = match[1] !== undefined ? Number(match[1]) : 0;
    const isEncoded = key.endsWith('*');
    let entry = continuations.get(actualKey);
    if (!entry) {
      entry = { charset: false, values: [] };
      continuations.set(actualKey, entry);
    }

    let segVal = val;
    if (nr === 0 && isEncoded) {
      const q1 = val.indexOf("'");
      const q2 = q1 >= 0 ? val.indexOf("'", q1 + 1) : -1;
      if (q2 >= 0) {
        entry.charset = val.slice(0, q1) || 'utf-8';
        segVal = val.slice(q2 + 1);
      }
    }

    entry.values.push({ nr, value: segVal, isEncoded });
  }

  for (const [actualKey, entry] of continuations) {
    entry.values.sort((a, b) => a.nr - b.nr);
    if (entry.charset) {
      const bufs = entry.values.map(seg => (
        seg.isEncoded ? decodePercentBytes(seg.value) : Buffer.from(seg.value, 'utf8')
      ));
      const joined = bufs.length === 1 ? bufs[0] : Buffer.concat(bufs);
      params[actualKey] = decodeWithCharset(joined, entry.charset);
    } else {
      params[actualKey] = decodeMimeWords(entry.values.map(seg => seg.value).join(''));
    }
  }

  return Object.keys(params).length ? params : undefined;
}

function parseStructuredHeader(rawVal) {
  const str = String(rawVal || '');
  const n = str.length;
  let pos = skipWsAndComments(str, 0);

  let main = '';
  while (pos < n && str[pos] !== ';') {
    if (str[pos] === '(') {
      pos = skipComment(str, pos);
      main += ' ';
    } else {
      main += str[pos];
      pos++;
    }
  }
  if (pos < n && str[pos] === ';') pos++;

  const pairs = [];
  while (pos < n) {
    pos = skipWsAndComments(str, pos);
    if (pos >= n) break;
    if (str[pos] === ';') {
      pos++;
      continue;
    }

    const keyStart = pos;
    while (pos < n && str[pos] !== '=' && str[pos] !== ';' && str[pos] !== '(' && str[pos] !== ' ' && str[pos] !== '\t') {
      pos++;
    }
    const key = str.slice(keyStart, pos).trim().toLowerCase();
    pos = skipWsAndComments(str, pos);

    if (pos >= n || str[pos] !== '=') {
      while (pos < n && str[pos] !== ';') {
        pos = str[pos] === '(' ? skipComment(str, pos) : pos + 1;
      }
      if (pos < n && str[pos] === ';') pos++;
      continue;
    }

    pos++;
    pos = skipWsAndComments(str, pos);

    let val = '';
    if (pos < n && str[pos] === '"') {
      pos++;
      while (pos < n) {
        const c = str[pos];
        if (c === '\\' && pos + 1 < n) {
          val += str[pos + 1];
          pos += 2;
          continue;
        }
        if (c === '"') {
          pos++;
          break;
        }
        val += c;
        pos++;
      }
      while (pos < n && str[pos] !== ';') {
        pos = str[pos] === '(' ? skipComment(str, pos) : pos + 1;
      }
    } else {
      while (pos < n && str[pos] !== ';') {
        if (str[pos] === '(') {
          pos = skipComment(str, pos);
          val += ' ';
        } else {
          val += str[pos];
          pos++;
        }
      }
      val = val.trim();
    }

    if (pos < n && str[pos] === ';') pos++;
    if (key) pairs.push([key, val]);
  }

  return {
    value: main.trim().toLowerCase(),
    params: resolveStructuredParams(pairs),
  };
}

function parseContentType(rawVal, defaultType) {
  if (!rawVal) {
    const slash = defaultType.indexOf('/');
    return {
      type: defaultType.slice(0, slash),
      subtype: defaultType.slice(slash + 1),
      fullType: defaultType,
      params: undefined,
    };
  }

  const parsed = parseStructuredHeader(rawVal);
  const slash = parsed.value.indexOf('/');
  const main = slash > 0 ? parsed.value.slice(0, slash).trim() : '';
  const sub = slash > 0 ? parsed.value.slice(slash + 1).trim() : '';

  if (!main || !sub || sub.includes('/') || /\s/.test(main) || /\s/.test(sub)) {
    const defSlash = defaultType.indexOf('/');
    return {
      type: defaultType.slice(0, defSlash),
      subtype: defaultType.slice(defSlash + 1),
      fullType: defaultType,
      params: parsed.params,
    };
  }

  return {
    type: main,
    subtype: sub,
    fullType: `${main}/${sub}`,
    params: parsed.params,
  };
}

function parseContentLanguage(rawVal) {
  if (!rawVal) return undefined;
  const cleaned = stripComments(rawVal);
  const tags = cleaned
    .split(',')
    .map(t => t.trim().toLowerCase())
    .filter(Boolean);
  return tags.length ? tags : undefined;
}

function unquoteDisplayName(raw) {
  let name = decodeMimeWords(raw.trim()).trim();
  if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) {
    name = name.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return name;
}

function parseSingleAddress(raw) {
  const n = raw.length;
  let inQuote = false;
  let lt = -1;
  let gt = -1;

  for (let i = 0; i < n; i++) {
    const c = raw[i];
    if (inQuote) {
      if (c === '\\' && i + 1 < n) { i++; continue; }
      if (c === '"') inQuote = false;
      continue;
    }
    if (c === '"') { inQuote = true; continue; }
    if (c === '(') { i = skipComment(raw, i) - 1; continue; }
    if (c === '<') lt = i;
    else if (c === '>' && lt >= 0) { gt = i; break; }
  }

  if (lt >= 0 && gt > lt) {
    let addr = stripComments(raw.slice(lt + 1, gt)).trim();
    const routeColon = addr.lastIndexOf(':');
    if (routeColon >= 0 && addr.startsWith('@')) addr = addr.slice(routeColon + 1).trim();
    const namePart = stripComments(raw.slice(0, lt)).trim();
    const name = namePart ? unquoteDisplayName(namePart) : '';
    if (!addr && !name) return null;
    return { name, address: addr };
  }

  let commentName = '';
  const openParen = raw.indexOf('(');
  if (openParen >= 0) {
    const closeParen = skipComment(raw, openParen);
    if (closeParen > openParen + 2) {
      commentName = decodeMimeWords(raw.slice(openParen + 1, closeParen - 1).trim());
    }
  }
  const bare = stripComments(raw).trim();
  if (bare.includes('@')) {
    return { name: commentName, address: bare };
  }
  return null;
}

function parseAddressList(rawVal) {
  if (!rawVal) return [];
  const n = rawVal.length;
  const results = [];
  let inQuote = false;
  let inAngle = false;
  let start = 0;

  const pushEntry = (segment) => {
    const trimmed = segment.trim();
    if (!trimmed) return;
    const addr = parseSingleAddress(trimmed);
    if (addr && (addr.name || addr.address)) results.push(addr);
  };

  for (let i = 0; i < n; i++) {
    const c = rawVal[i];
    if (inQuote) {
      if (c === '\\' && i + 1 < n) { i++; continue; }
      if (c === '"') inQuote = false;
      continue;
    }
    if (c === '"') { inQuote = true; continue; }
    if (c === '(') { i = skipComment(rawVal, i) - 1; continue; }
    if (c === '<') { inAngle = true; continue; }
    if (c === '>') { inAngle = false; continue; }

    if (!inAngle && c === ':') {
      const groupName = unquoteDisplayName(stripComments(rawVal.slice(start, i)));
      let endGroup = i + 1;
      let q = false;
      while (endGroup < n) {
        const gc = rawVal[endGroup];
        if (q) {
          if (gc === '\\' && endGroup + 1 < n) { endGroup += 2; continue; }
          if (gc === '"') q = false;
          endGroup++;
          continue;
        }
        if (gc === '"') { q = true; endGroup++; continue; }
        if (gc === '(') { endGroup = skipComment(rawVal, endGroup); continue; }
        if (gc === ';') break;
        endGroup++;
      }
      const members = parseAddressList(rawVal.slice(i + 1, endGroup));
      if (groupName) results.push({ name: groupName, address: '' });
      for (const m of members) results.push(m);
      i = endGroup;
      start = endGroup + 1;
      continue;
    }

    if (!inAngle && c === ',') {
      pushEntry(rawVal.slice(start, i));
      start = i + 1;
    }
  }

  pushEntry(rawVal.slice(start));
  return results;
}

function parseEnvelopeFromHeaders(hdrs) {
  const envelope = {};

  const rawDate = hdrs.get('date');
  if (rawDate) {
    const parsed = new Date(rawDate);
    envelope.date = Number.isNaN(parsed.getTime()) ? rawDate : parsed;
  }

  const rawSubject = hdrs.get('subject');
  if (rawSubject) {
    envelope.subject = decodeMimeWords(rawSubject);
  }

  const from = parseAddressList(hdrs.get('from'));
  if (from.length) envelope.from = from;

  const sender = parseAddressList(hdrs.get('sender'));
  if (sender.length) envelope.sender = sender;
  else if (from.length) envelope.sender = from.map(a => ({ ...a }));

  const replyTo = parseAddressList(hdrs.get('reply-to'));
  if (replyTo.length) envelope.replyTo = replyTo;
  else if (from.length) envelope.replyTo = from.map(a => ({ ...a }));

  const to = parseAddressList(hdrs.get('to'));
  if (to.length) envelope.to = to;

  const cc = parseAddressList(hdrs.get('cc'));
  if (cc.length) envelope.cc = cc;

  const bcc = parseAddressList(hdrs.get('bcc'));
  if (bcc.length) envelope.bcc = bcc;

  const inReplyTo = hdrs.get('in-reply-to');
  if (inReplyTo) envelope.inReplyTo = inReplyTo.trim();

  const messageId = hdrs.get('message-id');
  if (messageId) envelope.messageId = messageId.trim();

  return envelope;
}

function countLines(raw, start, end) {
  let count = 0;
  let pos = start;
  while (pos < end) {
    const lf = raw.indexOf(0x0A, pos);
    if (lf === -1 || lf >= end) break;
    count++;
    pos = lf + 1;
  }
  return count;
}

function splitMultipart(raw, bodyStart, bodyEnd, boundary, maxParts) {
  const delim = Buffer.from(`--${boundary}`, 'utf8');
  const delimLen = delim.length;
  const parts = [];
  let inPart = false;
  let curStart = 0;
  let searchPos = bodyStart;

  while (searchPos + delimLen <= bodyEnd) {
    const idx = raw.indexOf(delim, searchPos);
    if (idx === -1 || idx + delimLen > bodyEnd) break;

    if (idx > bodyStart && raw[idx - 1] !== 0x0A) {
      const nextLf = raw.indexOf(0x0A, idx + 1);
      if (nextLf === -1 || nextLf >= bodyEnd) break;
      searchPos = nextLf + 1;
      continue;
    }

    const after = idx + delimLen;
    const isClose = after + 1 < bodyEnd && raw[after] === 0x2D && raw[after + 1] === 0x2D;
    let tail = isClose ? after + 2 : after;
    while (tail < bodyEnd && (raw[tail] === 0x20 || raw[tail] === 0x09)) tail++;

    let nextStart = -1;
    if (tail === bodyEnd) {
      nextStart = bodyEnd;
    } else if (raw[tail] === 0x0A) {
      nextStart = tail + 1;
    } else if (raw[tail] === 0x0D) {
      if (tail + 1 < bodyEnd && raw[tail + 1] === 0x0A) nextStart = tail + 2;
      else if (tail + 1 === bodyEnd) nextStart = bodyEnd;
    }

    if (nextStart === -1) {
      const nextLf = raw.indexOf(0x0A, tail);
      if (nextLf === -1 || nextLf >= bodyEnd) break;
      searchPos = nextLf + 1;
      continue;
    }

    if (inPart) {
      let partEnd = idx;
      // The CRLF/LF immediately preceding a boundary belongs to the boundary.
      if (partEnd > curStart && raw[partEnd - 1] === 0x0A) {
        partEnd--;
        if (partEnd > curStart && raw[partEnd - 1] === 0x0D) partEnd--;
      }
      parts.push({ start: curStart, end: partEnd });
      if (parts.length >= maxParts) {
        inPart = false;
        break;
      }
    }

    if (isClose || nextStart >= bodyEnd) {
      inPart = false;
      break;
    }

    inPart = true;
    curStart = nextStart;
    searchPos = nextStart;
  }

  if (inPart && parts.length < maxParts) {
    parts.push({ start: curStart, end: bodyEnd });
  }

  return parts;
}

function attachSharedExtensions(node, hdrs) {
  const rawDisp = hdrs.get('content-disposition');
  if (rawDisp) {
    const disp = parseStructuredHeader(rawDisp);
    if (disp.value) {
      node.disposition = disp.value;
      if (disp.params) node.dispositionParameters = disp.params;
    }
  }

  const language = parseContentLanguage(hdrs.get('content-language'));
  if (language) node.language = language;

  const rawLoc = hdrs.get('content-location');
  if (rawLoc) {
    const loc = rawLoc.trim();
    if (loc) node.location = loc;
  }
}

function attachSinglePartBasicFields(node, type, params, hdrs, bodySize) {
  node.type = type;
  if (params) node.parameters = params;

  const rawId = hdrs.get('content-id');
  if (rawId) {
    const id = stripComments(rawId).trim();
    if (id) node.id = id;
  }

  const rawDesc = hdrs.get('content-description');
  if (rawDesc) {
    node.description = rawDesc;
  }

  const rawEnc = hdrs.get('content-transfer-encoding');
  const enc = rawEnc ? stripComments(rawEnc).trim().toLowerCase() : '';
  node.encoding = enc || '7bit';
  node.size = bodySize;
}

function attachMd5(node, hdrs) {
  const rawMd5 = hdrs.get('content-md5');
  if (rawMd5) {
    const md5 = stripComments(rawMd5).trim().toLowerCase();
    if (md5) node.md5 = md5;
  }
}

function parseEntity(raw, start, end, path, defaultType, depth, ctx, partsMap, isRoot, isEmbeddedRoot) {
  ctx.partCount++;

  const { headerEnd, bodyStart } = splitHeaderBody(raw, start, end);
  const headerSlice = raw.subarray(start, headerEnd);
  const bodySlice = raw.subarray(bodyStart, end);
  const hdrs = parseHeaders(raw, start, headerEnd, false);
  const ct = parseContentType(hdrs.get('content-type'), defaultType);

  const partKey = path.length ? path.join('.') : '';
  if (isRoot) {
    partsMap.set('header', headerSlice);
    partsMap.set('text', bodySlice);
  } else if (partKey && !isEmbeddedRoot) {
    partsMap.set(partKey, bodySlice);
    partsMap.set(`${partKey}.mime`, headerSlice);
  }

  if (ct.type === 'multipart' && depth < MAX_DEPTH) {
    const rawBoundary = ct.params?.boundary;
    const matchBoundary = typeof rawBoundary === 'string' ? rawBoundary.replace(/[ \t]+$/, '') : '';
    if (matchBoundary) {
      const remaining = Math.max(0, MAX_PARTS - ctx.partCount);
      const ranges = remaining > 0 ? splitMultipart(raw, bodyStart, end, matchBoundary, remaining) : [];
      if (ranges.length > 0) {
        const node = {};
        if (partKey) node.part = partKey;
        node.childNodes = [];
        const childDefault = ct.subtype === 'digest' ? 'message/rfc822' : 'text/plain';
        for (let i = 0; i < ranges.length; i++) {
          if (ctx.partCount >= MAX_PARTS) break;
          node.childNodes.push(
            parseEntity(
              raw,
              ranges[i].start,
              ranges[i].end,
              path.concat(i + 1),
              childDefault,
              depth + 1,
              ctx,
              partsMap,
              false,
              false,
            ),
          );
        }
        node.type = ct.fullType;
        if (ct.params) node.parameters = ct.params;
        attachSharedExtensions(node, hdrs);
        return node;
      }
    }
  }

  if (ct.fullType === 'message/rfc822') {
    const node = {};
    if (partKey) node.part = partKey;
    attachSinglePartBasicFields(node, 'message/rfc822', ct.params, hdrs, bodySlice.length);

    if (depth < MAX_DEPTH && ctx.partCount < MAX_PARTS) {
      const { headerEnd: innerHeaderEnd, bodyStart: innerBodyStart } = splitHeaderBody(raw, bodyStart, end);
      const innerHeaderSlice = raw.subarray(bodyStart, innerHeaderEnd);
      const innerBodySlice = raw.subarray(innerBodyStart, end);
      const innerHdrs = parseHeaders(raw, bodyStart, innerHeaderEnd, true);

      node.envelope = parseEnvelopeFromHeaders(innerHdrs);

      if (partKey && !isEmbeddedRoot) {
        partsMap.set(`${partKey}.header`, innerHeaderSlice);
        partsMap.set(`${partKey}.text`, innerBodySlice);
      }

      // imapflow reuses the wrapper's path for the embedded message's structure.
      const innerNode = parseEntity(
        raw,
        bodyStart,
        end,
        path,
        'text/plain',
        depth + 1,
        ctx,
        partsMap,
        false,
        true,
      );
      node.childNodes = [innerNode];

      if (isRoot && !innerNode.childNodes) {
        partsMap.set('1', bodySlice);
        partsMap.set('1.mime', headerSlice);
        partsMap.set('1.header', innerHeaderSlice);
        partsMap.set('1.text', innerBodySlice);
        partsMap.set('1.1', innerBodySlice);
      } else if (partKey && !isEmbeddedRoot && !innerNode.childNodes && !partsMap.has(`${partKey}.1`)) {
        partsMap.set(`${partKey}.1`, innerBodySlice);
        partsMap.set(`${partKey}.1.mime`, innerHeaderSlice);
      }
    }

    node.lineCount = countLines(raw, bodyStart, end);
    attachMd5(node, hdrs);
    attachSharedExtensions(node, hdrs);
    return node;
  }

  if (isRoot) {
    partsMap.set('1', bodySlice);
    partsMap.set('1.mime', headerSlice);
  }

  const node = {};
  if (partKey) node.part = partKey;
  const leafType = ct.type === 'multipart' && depth < MAX_DEPTH && ctx.partCount < MAX_PARTS
    ? 'text/plain'
    : ct.fullType;
  attachSinglePartBasicFields(node, leafType, ct.params, hdrs, bodySlice.length);
  if (leafType.startsWith('text/')) {
    node.lineCount = countLines(raw, bodyStart, end);
  }
  attachMd5(node, hdrs);
  attachSharedExtensions(node, hdrs);
  return node;
}

export function parseMime(raw) {
  const buf = Buffer.isBuffer(raw)
    ? raw
    : raw instanceof Uint8Array
      ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
      : Buffer.from(String(raw ?? ''), 'utf8');

  const partsMap = new Map();
  const ctx = { partCount: 0 };
  const structure = parseEntity(buf, 0, buf.length, [], 'text/plain', 0, ctx, partsMap, true, false);
  const headers = partsMap.get('header') || buf.subarray(0, 0);

  return {
    headers,
    structure,
    part(key) {
      if (typeof key !== 'string' || !key) return undefined;
      return partsMap.get(key.toLowerCase());
    },
  };
}
