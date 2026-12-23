import http from 'node:http'

const SYSTEM_LABELS = [
  { id: 'INBOX', name: 'INBOX', messageListVisibility: 'show', labelListVisibility: 'labelShow' },
  { id: 'SENT', name: 'SENT', messageListVisibility: 'show', labelListVisibility: 'labelShow' },
  { id: 'DRAFT', name: 'DRAFT', messageListVisibility: 'show', labelListVisibility: 'labelShow' },
  { id: 'TRASH', name: 'TRASH', messageListVisibility: 'hide', labelListVisibility: 'labelHide' },
  { id: 'SPAM', name: 'SPAM', messageListVisibility: 'hide', labelListVisibility: 'labelHide' },
  { id: 'STARRED', name: 'STARRED', messageListVisibility: 'show', labelListVisibility: 'labelShow' },
  { id: 'UNREAD', name: 'UNREAD', messageListVisibility: 'show', labelListVisibility: 'labelShow' },
  { id: 'IMPORTANT', name: 'IMPORTANT', messageListVisibility: 'show', labelListVisibility: 'labelShow' },
  { id: 'CHAT', name: 'CHAT', messageListVisibility: 'hide', labelListVisibility: 'labelHide' },
  { id: 'CATEGORY_PERSONAL', name: 'CATEGORY_PERSONAL', messageListVisibility: 'show', labelListVisibility: 'labelHide' },
  { id: 'CATEGORY_SOCIAL', name: 'CATEGORY_SOCIAL', messageListVisibility: 'show', labelListVisibility: 'labelHide' },
  { id: 'CATEGORY_UPDATES', name: 'CATEGORY_UPDATES', messageListVisibility: 'show', labelListVisibility: 'labelHide' },
  { id: 'CATEGORY_FORUMS', name: 'CATEGORY_FORUMS', messageListVisibility: 'show', labelListVisibility: 'labelHide' },
  { id: 'CATEGORY_PROMOTIONS', name: 'CATEGORY_PROMOTIONS', messageListVisibility: 'show', labelListVisibility: 'labelHide' },
]

const RESERVED_SYSTEM_NAMES = new Set([
  ...SYSTEM_LABELS.map((l) => l.name.toLowerCase()),
  'drafts',
  'all',
  'all mail',
  'archive',
  'scheduled',
  'snoozed',
  'chats',
  'muted',
  'notes',
  'personal',
  'social',
  'updates',
  'forums',
  'promotions',
  'priority',
])

const IMMUTABLE_MODIFY_LABELS = new Set(['SENT', 'DRAFT'])

const HISTORY_TYPE_MAP = {
  messageAdded: 'messagesAdded',
  messagesAdded: 'messagesAdded',
  messageDeleted: 'messagesDeleted',
  messagesDeleted: 'messagesDeleted',
  labelAdded: 'labelsAdded',
  labelsAdded: 'labelsAdded',
  labelRemoved: 'labelsRemoved',
  labelsRemoved: 'labelsRemoved',
}

const DEFAULT_ERROR_META = {
  400: { status: 'INVALID_ARGUMENT', reason: 'invalidArgument', message: 'Invalid argument.' },
  401: { status: 'UNAUTHENTICATED', reason: 'authError', message: 'Invalid Credentials' },
  403: { status: 'PERMISSION_DENIED', reason: 'forbidden', message: 'Forbidden' },
  404: { status: 'NOT_FOUND', reason: 'notFound', message: 'Requested entity was not found.' },
  409: { status: 'ALREADY_EXISTS', reason: 'conflict', message: 'Already exists.' },
  429: { status: 'RESOURCE_EXHAUSTED', reason: 'rateLimitExceeded', message: 'User-rate limit exceeded.' },
  500: { status: 'INTERNAL', reason: 'backendError', message: 'Backend Error' },
  503: { status: 'UNAVAILABLE', reason: 'backendError', message: 'Service Unavailable' },
}

function googleError(code, message, status, reason) {
  const meta = DEFAULT_ERROR_META[code] || { status: 'UNKNOWN', reason: 'unknown', message: 'Error' }
  const msg = message || meta.message
  const st = status || meta.status
  const rsn = reason || meta.reason
  return {
    error: {
      code,
      message: msg,
      status: st,
      errors: [{ reason: rsn, message: msg }],
    },
  }
}

function decodeBase64Flexible(str) {
  if (typeof str !== 'string') return Buffer.alloc(0)
  let clean = str.replace(/[\r\n\s]/g, '').replace(/-/g, '+').replace(/_/g, '/')
  while (clean.length % 4 !== 0) clean += '='
  return Buffer.from(clean, 'base64')
}

function decodeTextBytes(buf, charset) {
  const normalized = (charset || 'utf-8').replace(/\*.*$/, '').trim().toLowerCase()
  if (!normalized || normalized === 'utf-8' || normalized === 'utf8' || normalized === 'us-ascii' || normalized === 'ascii') {
    return buf.toString('utf8')
  }
  try {
    return new TextDecoder(normalized, { fatal: false }).decode(buf)
  } catch {
    return buf.toString('latin1')
  }
}

function decodeQuotedPrintableBytes(str, isHeader) {
  const source = isHeader ? str : str.replace(/=\r?\n/g, '')
  const out = []
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (isHeader && ch === '_') {
      out.push(0x20)
    } else if (ch === '=' && i + 2 < source.length) {
      const hex = source.slice(i + 1, i + 3)
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out.push(parseInt(hex, 16))
        i += 2
        continue
      }
      out.push(ch.charCodeAt(0) & 0xff)
    } else {
      out.push(ch.charCodeAt(0) & 0xff)
    }
  }
  return Buffer.from(out)
}

const RFC2047_WORD_RE = /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g

function decodeRfc2047(raw) {
  if (!raw) return ''
  const unfolded = String(raw).replace(/\r?\n[ \t]+/g, ' ').trim()
  if (!unfolded.includes('=?')) return unfolded

  // Collect tokens; whitespace strictly between two encoded words is dropped (RFC 2047 §6.2).
  const tokens = []
  let lastIdx = 0
  RFC2047_WORD_RE.lastIndex = 0
  let match
  while ((match = RFC2047_WORD_RE.exec(unfolded)) !== null) {
    if (match.index > lastIdx) {
      tokens.push({ kind: 'text', value: unfolded.slice(lastIdx, match.index) })
    }
    const charset = match[1].replace(/\*.*$/, '').trim().toLowerCase()
    const encoding = match[2].toUpperCase()
    const payload = match[3]
    const bytes = encoding === 'B'
      ? decodeBase64Flexible(payload)
      : decodeQuotedPrintableBytes(payload, true)
    tokens.push({ kind: 'word', charset, bytes })
    lastIdx = match.index + match[0].length
  }
  if (lastIdx < unfolded.length) {
    tokens.push({ kind: 'text', value: unfolded.slice(lastIdx) })
  }

  // Drop whitespace-only text tokens sandwiched between two encoded words.
  const filtered = []
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (
      tok.kind === 'text' &&
      /^[ \t]+$/.test(tok.value) &&
      i > 0 &&
      i < tokens.length - 1 &&
      tokens[i - 1].kind === 'word' &&
      tokens[i + 1].kind === 'word'
    ) {
      continue
    }
    filtered.push(tok)
  }

  // Merge adjacent encoded words sharing a charset so split multi-byte UTF-8 sequences decode intact.
  let result = ''
  let i = 0
  while (i < filtered.length) {
    const tok = filtered[i]
    if (tok.kind === 'text') {
      result += tok.value
      i++
      continue
    }
    const charset = tok.charset
    const chunks = [tok.bytes]
    i++
    while (i < filtered.length && filtered[i].kind === 'word' && filtered[i].charset === charset) {
      chunks.push(filtered[i].bytes)
      i++
    }
    result += decodeTextBytes(Buffer.concat(chunks), charset)
  }
  return result
}

function encodeRfc2047Word(str) {
  const bytes = Buffer.from(str, 'utf8')
  const words = []
  // Split on UTF-8 character boundaries so each encoded-word stays short and exercises folding.
  let chunk = ''
  for (const ch of str) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > 36 && chunk.length > 0) {
      words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`)
      chunk = ch
    } else {
      chunk += ch
    }
  }
  if (chunk.length > 0) {
    words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`)
  }
  if (words.length === 0) return `=?UTF-8?B?${bytes.toString('base64')}?=`
  return words.join('\r\n ')
}

function hasNonAscii(str) {
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 127) return true
  }
  return false
}

function encodeHeaderValue(str) {
  if (!str) return ''
  return hasNonAscii(str) ? encodeRfc2047Word(str) : str
}

function encodeAddressHeader(str) {
  if (!str || !hasNonAscii(str)) return str || ''
  return splitAddressList(str)
    .map((entry) => {
      const m = entry.match(/^(.*?)<([^>]+)>$/)
      if (!m) return entry
      const display = m[1].trim().replace(/^"(.*)"$/, '$1')
      const addr = m[2].trim()
      if (!display) return `<${addr}>`
      return hasNonAscii(display) ? `${encodeRfc2047Word(display)} <${addr}>` : `${display} <${addr}>`
    })
    .join(', ')
}

function splitAddressList(value) {
  if (!value) return []
  const items = []
  let cur = ''
  let inQuotes = false
  let inAngle = false
  let escaped = false
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]
    if (escaped) {
      cur += ch
      escaped = false
      continue
    }
    if (ch === '\\' && inQuotes) {
      cur += ch
      escaped = true
      continue
    }
    if (ch === '"') {
      inQuotes = !inQuotes
      cur += ch
      continue
    }
    if (!inQuotes) {
      if (ch === '<') inAngle = true
      else if (ch === '>') inAngle = false
      else if (ch === ',' && !inAngle) {
        if (cur.trim()) items.push(cur.trim())
        cur = ''
        continue
      }
    }
    cur += ch
  }
  if (cur.trim()) items.push(cur.trim())
  return items
}

function extractEmailAddresses(value) {
  const out = []
  for (const entry of splitAddressList(value)) {
    const decoded = decodeRfc2047(entry)
    const angle = decoded.match(/<([^>\s]+@[^>\s]+)>/)
    if (angle) {
      out.push(angle[1].trim())
      continue
    }
    const bare = decoded.match(/([^\s<>",;]+@[^\s<>",;]+)/)
    if (bare) {
      out.push(bare[1].trim())
    }
  }
  return out
}

function splitHeaderAndBody(buf) {
  const latin1 = buf.toString('latin1')
  const crlfIdx = latin1.indexOf('\r\n\r\n')
  const lfIdx = latin1.indexOf('\n\n')
  let sepIdx = -1
  let sepLen = 0
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    sepIdx = crlfIdx
    sepLen = 4
  } else if (lfIdx !== -1) {
    sepIdx = lfIdx
    sepLen = 2
  }
  if (sepIdx === -1) {
    return { headerText: buf.toString('utf8'), bodyBuf: Buffer.alloc(0), sepIdx: -1, sepLen: 0 }
  }
  return {
    headerText: buf.subarray(0, sepIdx).toString('utf8'),
    bodyBuf: buf.subarray(sepIdx + sepLen),
    sepIdx,
    sepLen,
  }
}

function parseRawHeaders(headerText) {
  const rawLines = headerText.split(/\r?\n/)
  const unfoldedLines = []
  for (const line of rawLines) {
    if (!line) continue
    if ((line[0] === ' ' || line[0] === '\t') && unfoldedLines.length > 0) {
      unfoldedLines[unfoldedLines.length - 1] += '\r\n' + line
    } else {
      unfoldedLines.push(line)
    }
  }
  const headers = []
  for (const entry of unfoldedLines) {
    const colon = entry.indexOf(':')
    if (colon <= 0) continue
    const name = entry.slice(0, colon).trim()
    const rawValue = entry.slice(colon + 1)
    headers.push({
      name,
      rawValue: rawValue.trim(),
      value: decodeRfc2047(rawValue),
    })
  }
  return headers
}

function decodeRfc2231Value(val) {
  const parts = val.split("'")
  if (parts.length >= 3) {
    const charset = parts[0] || 'utf-8'
    const encoded = parts.slice(2).join("'")
    const bytes = []
    for (let i = 0; i < encoded.length; i++) {
      if (encoded[i] === '%' && i + 2 < encoded.length && /^[0-9a-fA-F]{2}$/.test(encoded.slice(i + 1, i + 3))) {
        bytes.push(parseInt(encoded.slice(i + 1, i + 3), 16))
        i += 2
      } else {
        bytes.push(encoded.charCodeAt(i) & 0xff)
      }
    }
    return decodeTextBytes(Buffer.from(bytes), charset)
  }
  return val
}

function parseHeaderParams(headerValue) {
  if (!headerValue) return { main: '', params: {} }
  const segments = []
  let cur = ''
  let inQuotes = false
  let escaped = false
  for (let i = 0; i < headerValue.length; i++) {
    const ch = headerValue[i]
    if (escaped) {
      cur += ch
      escaped = false
      continue
    }
    if (ch === '\\' && inQuotes) {
      escaped = true
      continue
    }
    if (ch === '"') {
      inQuotes = !inQuotes
      cur += ch
      continue
    }
    if (ch === ';' && !inQuotes) {
      segments.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  segments.push(cur)

  const main = (segments[0] || '').trim().toLowerCase()
  const params = {}
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i].trim()
    if (!seg) continue
    const eq = seg.indexOf('=')
    if (eq <= 0) continue
    const key = seg.slice(0, eq).trim().toLowerCase()
    let val = seg.slice(eq + 1).trim()
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1)
    }
    params[key] = val
  }
  return { main, params }
}

function getHeader(headers, name) {
  const lower = name.toLowerCase()
  return headers.find((h) => h.name.toLowerCase() === lower)
}

function getAllHeaders(headers, name) {
  const lower = name.toLowerCase()
  return headers.filter((h) => h.name.toLowerCase() === lower)
}

function splitMultipartBody(bodyBuf, boundary) {
  const latin1 = bodyBuf.toString('latin1')
  const marker = '--' + boundary
  const parts = []
  let pos = 0

  while (pos < latin1.length) {
    const idx = latin1.indexOf(marker, pos)
    if (idx === -1) break
    // Ensure marker is at start of buffer or immediately after a newline.
    if (idx > 0 && latin1[idx - 1] !== '\n' && latin1[idx - 1] !== '\r') {
      pos = idx + marker.length
      continue
    }
    const afterMarker = idx + marker.length
    if (latin1.slice(afterMarker, afterMarker + 2) === '--') {
      break
    }
    let partStart = afterMarker
    if (latin1[partStart] === '\r' && latin1[partStart + 1] === '\n') partStart += 2
    else if (latin1[partStart] === '\n') partStart += 1
    else {
      // Skip any trailing linear whitespace on boundary line before newline.
      const nl = latin1.indexOf('\n', partStart)
      if (nl === -1) break
      partStart = nl + 1
    }

    // Find next boundary occurrence at start of a line.
    let searchFrom = partStart
    let nextIdx = -1
    while (searchFrom < latin1.length) {
      const cand = latin1.indexOf(marker, searchFrom)
      if (cand === -1) break
      if (cand === partStart || latin1[cand - 1] === '\n' || latin1[cand - 1] === '\r') {
        nextIdx = cand
        break
      }
      searchFrom = cand + marker.length
    }
    if (nextIdx === -1) {
      parts.push(bodyBuf.subarray(partStart))
      break
    }
    let partEnd = nextIdx
    if (partEnd >= 2 && latin1[partEnd - 2] === '\r' && latin1[partEnd - 1] === '\n') {
      partEnd -= 2
    } else if (partEnd >= 1 && latin1[partEnd - 1] === '\n') {
      partEnd -= 1
    }
    parts.push(bodyBuf.subarray(partStart, Math.max(partStart, partEnd)))
    pos = nextIdx
  }
  return parts
}

function decodeCte(bodyBuf, cte) {
  const enc = (cte || '').trim().toLowerCase()
  if (enc === 'base64') {
    return decodeBase64Flexible(bodyBuf.toString('latin1'))
  }
  if (enc === 'quoted-printable') {
    return decodeQuotedPrintableBytes(bodyBuf.toString('latin1'), false)
  }
  return bodyBuf
}

function stripHtml(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function parseMimeTree(rawBuf, msgId) {
  const attachments = new Map()
  let attSeq = 0
  const textBodies = []
  const htmlBodies = []

  function walk(partBuf, partId) {
    const { headerText, bodyBuf } = splitHeaderAndBody(partBuf)
    const parsedHeaders = parseRawHeaders(headerText)
    const headers = parsedHeaders.map((h) => ({ name: h.name, value: h.value }))

    const ctHeader = getHeader(parsedHeaders, 'content-type')
    const ctParsed = parseHeaderParams(ctHeader ? ctHeader.rawValue : '')
    const mimeType = ctParsed.main || 'text/plain'
    const charset = ctParsed.params.charset || 'utf-8'

    const cdHeader = getHeader(parsedHeaders, 'content-disposition')
    const cdParsed = parseHeaderParams(cdHeader ? cdHeader.rawValue : '')
    const disposition = cdParsed.main || ''

    let filename = ''
    if (cdParsed.params['filename*']) {
      filename = decodeRfc2231Value(cdParsed.params['filename*'])
    } else if (cdParsed.params.filename) {
      filename = decodeRfc2047(cdParsed.params.filename)
    } else if (ctParsed.params['name*']) {
      filename = decodeRfc2231Value(ctParsed.params['name*'])
    } else if (ctParsed.params.name) {
      filename = decodeRfc2047(ctParsed.params.name)
    }

    if (mimeType.startsWith('multipart/') && ctParsed.params.boundary) {
      const childBufs = splitMultipartBody(bodyBuf, ctParsed.params.boundary)
      const parts = childBufs.map((cb, idx) => {
        const childPartId = partId === '' ? String(idx) : `${partId}.${idx}`
        return walk(cb, childPartId)
      })
      return {
        partId,
        mimeType,
        filename,
        headers,
        body: { size: 0 },
        parts,
      }
    }

    const cteHeader = getHeader(parsedHeaders, 'content-transfer-encoding')
    const decodedBytes = decodeCte(bodyBuf, cteHeader ? cteHeader.value : '')
    const cidHeader = getHeader(parsedHeaders, 'content-id')

    const isInlineText =
      (mimeType === 'text/plain' || mimeType === 'text/html') &&
      disposition !== 'attachment' &&
      !filename &&
      !cidHeader

    if (isInlineText) {
      const text = decodeTextBytes(decodedBytes, charset)
      if (mimeType === 'text/plain') textBodies.push(text)
      else htmlBodies.push(text)
      const utf8Buf = Buffer.from(text, 'utf8')
      return {
        partId,
        mimeType,
        filename: '',
        headers,
        body: {
          size: utf8Buf.length,
          data: utf8Buf.toString('base64url'),
        },
      }
    }

    const attachmentId = `ANGjdJ${msgId}_${++attSeq}`
    attachments.set(attachmentId, decodedBytes)
    return {
      partId,
      mimeType,
      filename,
      headers,
      body: {
        attachmentId,
        size: decodedBytes.length,
      },
    }
  }

  const payload = walk(rawBuf, '')
  const plainJoined = textBodies.join('\n').trim()
  const htmlJoined = htmlBodies.map(stripHtml).join('\n').trim()
  const searchableBody = [plainJoined, htmlJoined].filter(Boolean).join('\n')
  const snippetSource = (plainJoined || htmlJoined).replace(/\s+/g, ' ').trim()
  const snippet = snippetSource.length > 200 ? snippetSource.slice(0, 200) : snippetSource

  return {
    payload,
    attachments,
    searchableBody,
    snippet,
    hasAttachment: attachments.size > 0,
  }
}

function rewriteRawHeaders(rawBuf, { replaceMessageId, stripBcc, defaultDate } = {}) {
  const { headerText, bodyBuf, sepIdx } = splitHeaderAndBody(rawBuf)
  const eol = headerText.includes('\r\n') ? '\r\n' : '\n'
  const rawLines = headerText.length > 0 ? headerText.split(/\r?\n/) : []

  // Group lines into logical headers (header line + any folded continuation lines).
  const entries = []
  for (const line of rawLines) {
    if ((line[0] === ' ' || line[0] === '\t') && entries.length > 0) {
      entries[entries.length - 1].lines.push(line)
    } else {
      const colon = line.indexOf(':')
      const name = colon > 0 ? line.slice(0, colon).trim().toLowerCase() : ''
      entries.push({ name, lines: [line] })
    }
  }

  let sawMessageId = false
  let sawDate = false
  const kept = []
  for (const entry of entries) {
    if (stripBcc && entry.name === 'bcc') {
      continue
    }
    if (replaceMessageId && entry.name === 'message-id') {
      if (!sawMessageId) {
        kept.push(`Message-ID: ${replaceMessageId}`)
        sawMessageId = true
      }
      continue
    }
    if (entry.name === 'date') sawDate = true
    kept.push(entry.lines.join(eol))
  }

  if (replaceMessageId && !sawMessageId) {
    kept.push(`Message-ID: ${replaceMessageId}`)
  }
  if (defaultDate && !sawDate) {
    kept.push(`Date: ${new Date(defaultDate).toUTCString()}`)
  }

  const newHeaderBuf = Buffer.from(kept.join(eol), 'utf8')
  if (sepIdx === -1) {
    return Buffer.concat([newHeaderBuf, Buffer.from(eol + eol, 'ascii')])
  }
  return Buffer.concat([newHeaderBuf, Buffer.from(eol + eol, 'ascii'), bodyBuf])
}

function buildSynthesizedRaw(spec, defaultEmail, msgId, internalDateMs) {
  const headers = []
  headers.push(`From: ${encodeAddressHeader(spec.from || defaultEmail)}`)
  if (spec.to !== undefined && spec.to !== null && spec.to !== '') {
    headers.push(`To: ${encodeAddressHeader(spec.to)}`)
  } else if (spec.to === undefined) {
    headers.push(`To: ${encodeAddressHeader(defaultEmail)}`)
  }
  if (spec.cc) headers.push(`Cc: ${encodeAddressHeader(spec.cc)}`)
  if (spec.bcc) headers.push(`Bcc: ${encodeAddressHeader(spec.bcc)}`)
  headers.push(`Subject: ${encodeHeaderValue(spec.subject ?? '(no subject)')}`)
  headers.push(`Date: ${new Date(internalDateMs).toUTCString()}`)

  let messageId = spec.messageId || `<msg-${msgId}@fake.gmail.test>`
  if (!messageId.startsWith('<')) messageId = `<${messageId}>`
  headers.push(`Message-ID: ${messageId}`)
  if (spec.inReplyTo) headers.push(`In-Reply-To: ${spec.inReplyTo}`)
  if (spec.references) headers.push(`References: ${spec.references}`)
  headers.push('MIME-Version: 1.0')

  const allAttachments = Array.isArray(spec.attachments) ? spec.attachments : []
  const inlineParts = allAttachments.filter((a) => a && (a.cid || a.contentId || a.inline))
  const regularParts = allAttachments.filter((a) => a && !(a.cid || a.contentId || a.inline))

  const hasText = spec.text !== undefined && spec.text !== null
  const hasHtml = spec.html !== undefined && spec.html !== null
  const textContent = hasText ? String(spec.text) : (!hasHtml ? '' : null)
  const htmlContent = hasHtml ? String(spec.html) : null

  function makeLeafPart(contentType, bodyStrOrBuf, extraHeaders = [], encoding = 'base64') {
    const buf = Buffer.isBuffer(bodyStrOrBuf) ? bodyStrOrBuf : Buffer.from(String(bodyStrOrBuf), 'utf8')
    const h = [`Content-Type: ${contentType}`, ...extraHeaders, `Content-Transfer-Encoding: ${encoding}`]
    const encoded = encoding === 'base64' ? buf.toString('base64') : buf.toString('utf8')
    return `${h.join('\r\n')}\r\n\r\n${encoded}`
  }

  function makeAttachmentPart(att, isInline) {
    const ct = att.contentType || 'application/octet-stream'
    const rawName = att.filename || (isInline ? 'inline.bin' : 'attachment.bin')
    const encName = encodeHeaderValue(rawName)
    const extra = []
    if (isInline) {
      const cid = String(att.cid || att.contentId || `cid-${msgId}`).replace(/^<|>$/g, '')
      extra.push(`Content-ID: <${cid}>`)
      extra.push(`Content-Disposition: inline; filename="${encName}"`)
    } else {
      extra.push(`Content-Disposition: attachment; filename="${encName}"`)
    }
    const contentBuf = Buffer.isBuffer(att.content)
      ? att.content
      : Buffer.from(String(att.content ?? ''), 'utf8')
    return makeLeafPart(`${ct}; name="${encName}"`, contentBuf, extra, 'base64')
  }

  // Build innermost content part.
  let contentHeader
  let contentBody

  if (textContent !== null && htmlContent !== null) {
    const altBoundary = `alt_${msgId}`
    contentHeader = `Content-Type: multipart/alternative; boundary="${altBoundary}"`
    contentBody =
      `--${altBoundary}\r\n` +
      makeLeafPart('text/plain; charset="UTF-8"', textContent, [], 'base64') +
      `\r\n--${altBoundary}\r\n` +
      makeLeafPart('text/html; charset="UTF-8"', htmlContent, [], 'base64') +
      `\r\n--${altBoundary}--`
  } else if (htmlContent !== null) {
    contentHeader = 'Content-Type: text/html; charset="UTF-8"\r\nContent-Transfer-Encoding: base64'
    contentBody = Buffer.from(htmlContent, 'utf8').toString('base64')
  } else {
    contentHeader = 'Content-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64'
    contentBody = Buffer.from(textContent ?? '', 'utf8').toString('base64')
  }

  // Wrap in multipart/related if inline cid parts exist.
  if (inlineParts.length > 0) {
    const relBoundary = `rel_${msgId}`
    const innerPart = `${contentHeader}\r\n\r\n${contentBody}`
    const relChunks = [innerPart, ...inlineParts.map((a) => makeAttachmentPart(a, true))]
    contentHeader = `Content-Type: multipart/related; boundary="${relBoundary}"`
    contentBody = relChunks.map((p) => `--${relBoundary}\r\n${p}`).join('\r\n') + `\r\n--${relBoundary}--`
  }

  // Wrap in multipart/mixed if regular attachments exist.
  if (regularParts.length > 0) {
    const mixBoundary = `mix_${msgId}`
    const innerPart = `${contentHeader}\r\n\r\n${contentBody}`
    const mixChunks = [innerPart, ...regularParts.map((a) => makeAttachmentPart(a, false))]
    contentHeader = `Content-Type: multipart/mixed; boundary="${mixBoundary}"`
    contentBody = mixChunks.map((p) => `--${mixBoundary}\r\n${p}`).join('\r\n') + `\r\n--${mixBoundary}--`
  }

  return Buffer.from(`${headers.join('\r\n')}\r\n${contentHeader}\r\n\r\n${contentBody}\r\n`, 'utf8')
}

function parseSearchDate(val) {
  if (/^\d+$/.test(val)) {
    return Number(val) * 1000
  }
  const m = val.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/)
  if (m) {
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  }
  const parsed = Date.parse(val)
  return Number.isNaN(parsed) ? null : parsed
}

function tokenizeQuery(q) {
  const tokens = []
  let i = 0
  while (i < q.length) {
    while (i < q.length && /\s/.test(q[i])) i++
    if (i >= q.length) break
    let neg = false
    if (q[i] === '-' && i + 1 < q.length && !/\s/.test(q[i + 1])) {
      neg = true
      i++
    }
    if (q[i] === '"') {
      i++
      let phrase = ''
      while (i < q.length && q[i] !== '"') {
        if (q[i] === '\\' && i + 1 < q.length) {
          i++
        }
        phrase += q[i++]
      }
      if (q[i] === '"') i++
      tokens.push({ type: 'phrase', value: phrase, neg })
      continue
    }
    let word = ''
    while (i < q.length && !/\s/.test(q[i])) {
      if (q[i] === '"') {
        i++
        while (i < q.length && q[i] !== '"') {
          word += q[i++]
        }
        if (q[i] === '"') i++
      } else {
        word += q[i++]
      }
    }
    const colon = word.indexOf(':')
    if (colon > 0) {
      const op = word.slice(0, colon).toLowerCase()
      const val = word.slice(colon + 1)
      if (['rfc822msgid', 'has', 'is', 'after', 'before', 'in', 'label'].includes(op)) {
        tokens.push({ type: 'op', op, value: val, neg })
        continue
      }
    }
    tokens.push({ type: 'word', value: word, neg })
  }
  return tokens
}

function resolveInLabel(val, labelsMap) {
  const lower = val.toLowerCase()
  if (lower === 'anywhere') return { anywhere: true }
  const aliasMap = {
    inbox: 'INBOX',
    sent: 'SENT',
    draft: 'DRAFT',
    drafts: 'DRAFT',
    trash: 'TRASH',
    spam: 'SPAM',
    starred: 'STARRED',
    unread: 'UNREAD',
    important: 'IMPORTANT',
    chat: 'CHAT',
  }
  if (aliasMap[lower]) return { labelId: aliasMap[lower] }
  for (const label of labelsMap.values()) {
    if (label.id.toLowerCase() === lower || label.name.toLowerCase() === lower) {
      return { labelId: label.id }
    }
    // Gmail's search replaces '/' and spaces with '-' in label queries.
    const slug = label.name.toLowerCase().replace(/[\s/]+/g, '-')
    if (slug === lower) return { labelId: label.id }
  }
  return { labelId: val }
}

function searchParamsToObject(searchParams) {
  const out = {}
  for (const [k, v] of searchParams.entries()) {
    if (Object.prototype.hasOwnProperty.call(out, k)) {
      if (Array.isArray(out[k])) out[k].push(v)
      else out[k] = [out[k], v]
    } else {
      out[k] = v
    }
  }
  return out
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function parseUploadOrJson(contentTypeHeader, uploadType, bodyBuf) {
  const ctParsed = parseHeaderParams(contentTypeHeader || '')
  const isMultipart =
    uploadType === 'multipart' || ctParsed.main === 'multipart/related'

  if (isMultipart) {
    const boundary = ctParsed.params.boundary
    if (!boundary) {
      return { error: 'Missing multipart boundary' }
    }
    const parts = splitMultipartBody(bodyBuf, boundary)
    let metadata = {}
    let rawBuf = null
    for (const part of parts) {
      const { headerText, bodyBuf: partBody } = splitHeaderAndBody(part)
      const partHeaders = parseRawHeaders(headerText)
      const partCt = parseHeaderParams(getHeader(partHeaders, 'content-type')?.rawValue || '')
      if (partCt.main === 'application/json') {
        try {
          metadata = JSON.parse(partBody.toString('utf8'))
        } catch {
          return { error: 'Invalid JSON metadata part' }
        }
      } else if (partCt.main === 'message/rfc822' || rawBuf === null) {
        const cte = getHeader(partHeaders, 'content-transfer-encoding')?.value
        rawBuf = cte && cte.trim().toLowerCase() === 'base64'
          ? decodeBase64Flexible(partBody.toString('latin1'))
          : partBody
      }
    }
    return { metadata, rawBuf }
  }

  if (uploadType === 'media' || ctParsed.main === 'message/rfc822') {
    return { metadata: {}, rawBuf: bodyBuf }
  }

  if (bodyBuf.length === 0) {
    return { metadata: {}, rawBuf: null }
  }

  try {
    const json = JSON.parse(bodyBuf.toString('utf8'))
    const rawStr = json.raw ?? json.message?.raw ?? null
    return {
      metadata: json,
      rawBuf: typeof rawStr === 'string' ? decodeBase64Flexible(rawStr) : null,
    }
  } catch {
    return { error: 'Invalid JSON body' }
  }
}

export function createFakeGmail(opts = {}) {
  const email = opts.email || 'user@gmail.com'
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const quotaPerMinute =
    opts.quota && typeof opts.quota === 'object' && Number(opts.quota.perMinute) > 0
      ? Number(opts.quota.perMinute)
      : 0

  const tokens = new Set()
  const requests = []
  const messages = new Map()
  const sent = []

  const labels = new Map()
  for (const sl of SYSTEM_LABELS) {
    labels.set(sl.id, { ...sl, type: 'system' })
  }
  const drafts = new Map() // draftId -> { id, messageId }

  let msgSeq = 0
  let draftSeq = 0
  let labelSeq = 0
  let tokenSeq = 0
  let currentHistoryId = 1000
  let minValidHistoryId = 1000
  const historyLog = [] // [{ id: number, events: [{ type, messageId, threadId, labelIds?, deletedLabelIds? }] }]

  let totalUnits = 0
  const quotaWindow = [] // [{ ts, units }]
  const failQueue = [] // [{ status, body, remaining, matchRegex }]

  let server = null

  function nextHexId() {
    msgSeq += 1
    return (0x1900000000000000n + BigInt(msgSeq)).toString(16)
  }

  function nextDraftId() {
    draftSeq += 1
    return `r${(1000000000000000n + BigInt(draftSeq)).toString(10)}`
  }

  function recordHistory(events) {
    if (!events || events.length === 0) return currentHistoryId
    currentHistoryId += 1
    historyLog.push({ id: currentHistoryId, events })
    return currentHistoryId
  }

  function createStoredMessage(rawBuf, labelList, threadId, internalDateMs) {
    const id = nextHexId()
    const effectiveThreadId = threadId || id
    const parsed = parseMimeTree(rawBuf, id)

    let effectiveInternalDate = internalDateMs
    if (effectiveInternalDate === undefined || effectiveInternalDate === null) {
      const dateHdr = getHeader(parsed.payload.headers, 'date')
      const parsedDate = dateHdr ? Date.parse(dateHdr.value) : NaN
      effectiveInternalDate = Number.isNaN(parsedDate) ? now() : parsedDate
    }

    const labelSet = new Set(labelList)
    const msgIdHdr = getHeader(parsed.payload.headers, 'message-id')?.value || ''
    const normalizedMessageId = msgIdHdr.trim().replace(/^<|>$/g, '').toLowerCase()
    const subject = getHeader(parsed.payload.headers, 'subject')?.value || ''
    const from = getHeader(parsed.payload.headers, 'from')?.value || ''

    const hId = recordHistory([{ type: 'messagesAdded', messageId: id, threadId: effectiveThreadId }])
    const record = {
      id,
      threadId: effectiveThreadId,
      labelIds: labelSet,
      raw: Buffer.from(rawBuf),
      sizeEstimate: rawBuf.length,
      internalDate: String(Math.floor(effectiveInternalDate)),
      internalDateNum: Math.floor(effectiveInternalDate),
      historyId: String(hId),
      snippet: parsed.snippet,
      payload: parsed.payload,
      attachments: parsed.attachments,
      searchableBody: parsed.searchableBody,
      hasAttachment: parsed.hasAttachment,
      normalizedMessageId,
      subject,
      from,
    }
    messages.set(id, record)
    return record
  }

  function deleteStoredMessage(msgId) {
    const msg = messages.get(msgId)
    if (!msg) return false
    const deletedLabelIds = Array.from(msg.labelIds)
    messages.delete(msgId)
    for (const [dId, d] of drafts.entries()) {
      if (d.messageId === msgId) drafts.delete(dId)
    }
    recordHistory([{
      type: 'messagesDeleted',
      messageId: msg.id,
      threadId: msg.threadId,
      deletedLabelIds,
    }])
    return true
  }

  function applyLabelChanges(msgIds, addLabelIds = [], removeLabelIds = []) {
    const events = []
    const touched = []
    for (const id of msgIds) {
      const msg = messages.get(id)
      if (!msg) continue
      const added = []
      const removed = []
      for (const lbl of addLabelIds) {
        if (!msg.labelIds.has(lbl)) {
          msg.labelIds.add(lbl)
          added.push(lbl)
        }
      }
      for (const lbl of removeLabelIds) {
        if (msg.labelIds.has(lbl)) {
          msg.labelIds.delete(lbl)
          removed.push(lbl)
        }
      }
      if (added.length > 0) {
        events.push({ type: 'labelsAdded', messageId: msg.id, threadId: msg.threadId, labelIds: added })
      }
      if (removed.length > 0) {
        events.push({ type: 'labelsRemoved', messageId: msg.id, threadId: msg.threadId, labelIds: removed })
      }
      if (added.length > 0 || removed.length > 0) {
        touched.push(msg)
      }
    }
    if (events.length > 0) {
      const hId = recordHistory(events)
      for (const msg of touched) {
        msg.historyId = String(hId)
      }
    }
  }

  function formatMessageResource(msg, format, metadataHeaders) {
    const fmt = (format || 'full').toLowerCase()
    const base = {
      id: msg.id,
      threadId: msg.threadId,
      labelIds: Array.from(msg.labelIds),
      snippet: msg.snippet,
      historyId: msg.historyId,
      internalDate: msg.internalDate,
      sizeEstimate: msg.sizeEstimate,
    }
    if (fmt === 'minimal') {
      return base
    }
    if (fmt === 'raw') {
      return {
        ...base,
        raw: msg.raw.toString('base64url'),
      }
    }
    if (fmt === 'metadata') {
      let headers = msg.payload.headers
      if (metadataHeaders && metadataHeaders.length > 0) {
        const wanted = new Set(metadataHeaders.map((h) => h.toLowerCase()))
        headers = headers.filter((h) => wanted.has(h.name.toLowerCase()))
      }
      return {
        ...base,
        payload: {
          mimeType: msg.payload.mimeType,
          headers: headers.map((h) => ({ name: h.name, value: h.value })),
        },
      }
    }
    // full
    return {
      ...base,
      payload: structuredClone(msg.payload),
    }
  }

  function matchesQuery(msg, tokensList) {
    for (const tok of tokensList) {
      let matched = false
      if (tok.type === 'op') {
        if (tok.op === 'rfc822msgid') {
          const target = tok.value.trim().replace(/^<|>$/g, '').toLowerCase()
          matched = msg.normalizedMessageId === target
        } else if (tok.op === 'has') {
          if (tok.value.toLowerCase() === 'attachment') {
            matched = msg.hasAttachment
          }
        } else if (tok.op === 'is') {
          const v = tok.value.toLowerCase()
          if (v === 'unread') matched = msg.labelIds.has('UNREAD')
          else if (v === 'read') matched = !msg.labelIds.has('UNREAD')
          else if (v === 'starred') matched = msg.labelIds.has('STARRED')
          else if (v === 'important') matched = msg.labelIds.has('IMPORTANT')
        } else if (tok.op === 'after') {
          const ts = parseSearchDate(tok.value)
          matched = ts !== null ? msg.internalDateNum >= ts : true
        } else if (tok.op === 'before') {
          const ts = parseSearchDate(tok.value)
          matched = ts !== null ? msg.internalDateNum < ts : true
        } else if (tok.op === 'in' || tok.op === 'label') {
          const resolved = resolveInLabel(tok.value, labels)
          matched = resolved.anywhere ? true : msg.labelIds.has(resolved.labelId)
        }
      } else {
        const needle = tok.value.toLowerCase()
        matched =
          msg.subject.toLowerCase().includes(needle) ||
          msg.from.toLowerCase().includes(needle) ||
          msg.searchableBody.toLowerCase().includes(needle)
      }
      if (tok.neg ? matched : !matched) return false
    }
    return true
  }

  function executeSend(receivedRaw, threadId) {
    const { headerText } = splitHeaderAndBody(receivedRaw)
    const parsedHeaders = parseRawHeaders(headerText)
    const recipients = []
    for (const field of ['to', 'cc', 'bcc']) {
      for (const hdr of getAllHeaders(parsedHeaders, field)) {
        recipients.push(...extractEmailAddresses(hdr.rawValue))
      }
    }
    if (recipients.length === 0) {
      return { error: googleError(400, 'Recipient address required', 'INVALID_ARGUMENT', 'invalidArgument') }
    }

    const previewNextId = (0x1900000000000000n + BigInt(msgSeq + 1)).toString(16)
    const fakeMessageId = `<CAfake${previewNextId}@mail.gmail.com>`
    const sendTs = now()

    const sentCopyRaw = rewriteRawHeaders(receivedRaw, {
      replaceMessageId: fakeMessageId,
      stripBcc: false,
      defaultDate: sendTs,
    })
    const deliveredRaw = rewriteRawHeaders(receivedRaw, {
      replaceMessageId: fakeMessageId,
      stripBcc: true,
      defaultDate: sendTs,
    })

    const msg = createStoredMessage(sentCopyRaw, ['SENT'], threadId, sendTs)
    sent.push({
      id: msg.id,
      raw: Buffer.from(receivedRaw),
      deliveredRaw,
      recipients,
    })
    return {
      result: {
        id: msg.id,
        threadId: msg.threadId,
        labelIds: Array.from(msg.labelIds),
      },
    }
  }

  function createDraftMessage(receivedRaw, threadId) {
    const previewNextId = (0x1900000000000000n + BigInt(msgSeq + 1)).toString(16)
    const fakeMessageId = `<CAfake${previewNextId}@mail.gmail.com>`
    const draftTs = now()
    const storedRaw = rewriteRawHeaders(receivedRaw, {
      replaceMessageId: fakeMessageId,
      stripBcc: false,
      defaultDate: draftTs,
    })
    return createStoredMessage(storedRaw, ['DRAFT'], threadId, draftTs)
  }

  function sendJson(res, statusCode, payload) {
    if (statusCode === 204) {
      res.writeHead(204)
      res.end()
      return
    }
    const body = JSON.stringify(payload)
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
    })
    res.end(body)
  }

  function checkFailNext(method, path, search) {
    const fullTarget = path + search
    const withMethod = `${method} ${fullTarget}`
    for (let i = 0; i < failQueue.length; i++) {
      const rule = failQueue[i]
      if (rule.matchRegex && !rule.matchRegex.test(fullTarget) && !rule.matchRegex.test(withMethod)) {
        continue
      }
      rule.remaining -= 1
      if (rule.remaining <= 0) {
        failQueue.splice(i, 1)
      }
      return rule
    }
    return null
  }

  function consumeQuota(method, path, queryObj, units) {
    const t = now()
    if (quotaPerMinute > 0 && units > 0) {
      while (quotaWindow.length > 0 && t - quotaWindow[0].ts >= 60_000) {
        quotaWindow.shift()
      }
      let used = 0
      for (const entry of quotaWindow) used += entry.units
      if (used + units > quotaPerMinute) {
        requests.push({ method, path, query: queryObj, units: 0 })
        return false
      }
      quotaWindow.push({ ts: t, units })
    }
    totalUnits += units
    requests.push({ method, path, query: queryObj, units })
    return true
  }

  function computeQuotaUnits(method, apiPath, searchParams) {
    if (apiPath === '/profile' && method === 'GET') return 1
    if (apiPath === '/labels' && method === 'GET') return 1
    if (/^\/labels\/[^/]+$/.test(apiPath) && method === 'GET') return 1
    if (apiPath === '/labels' && method === 'POST') return 5
    if (/^\/labels\/[^/]+$/.test(apiPath) && (method === 'PATCH' || method === 'PUT' || method === 'DELETE')) return 5
    if (apiPath === '/history' && method === 'GET') return 2
    if (apiPath === '/messages' && method === 'GET') return 5
    if (apiPath === '/messages' && method === 'POST') return 25
    if (apiPath === '/messages/send' && method === 'POST') return 100
    if (apiPath === '/messages/batchModify' && method === 'POST') return 50
    if (apiPath === '/messages/batchDelete' && method === 'POST') return 0
    if (/^\/messages\/[^/]+\/modify$/.test(apiPath) && method === 'POST') return 5
    if (/^\/messages\/[^/]+\/trash$/.test(apiPath) && method === 'POST') return 20
    if (/^\/messages\/[^/]+\/untrash$/.test(apiPath) && method === 'POST') return 5
    if (/^\/messages\/[^/]+\/attachments\/[^/]+$/.test(apiPath) && method === 'GET') return 20
    if (/^\/messages\/[^/]+$/.test(apiPath) && method === 'GET') {
      const fmt = (searchParams.get('format') || 'full').toLowerCase()
      return fmt === 'metadata' || fmt === 'minimal' ? 20 : 60
    }
    if (/^\/messages\/[^/]+$/.test(apiPath) && method === 'DELETE') return 0
    if (apiPath === '/drafts' && method === 'GET') return 5
    if (apiPath === '/drafts' && method === 'POST') return 10
    if (apiPath === '/drafts/send' && method === 'POST') return 100
    if (/^\/drafts\/[^/]+$/.test(apiPath) && method === 'GET') {
      const fmt = (searchParams.get('format') || 'full').toLowerCase()
      return fmt === 'metadata' || fmt === 'minimal' ? 20 : 60
    }
    if (/^\/drafts\/[^/]+$/.test(apiPath) && (method === 'PUT' || method === 'DELETE')) return 10
    return 1
  }

  async function handleRequest(req, res) {
    const method = (req.method || 'GET').toUpperCase()
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = url.pathname
    const queryObj = searchParamsToObject(url.searchParams)

    const bodyBuf = await readBody(req)

    const forcedFail = checkFailNext(method, pathname, url.search)
    if (forcedFail) {
      requests.push({ method, path: pathname, query: queryObj, units: 0 })
      if (forcedFail.body === undefined) {
        sendJson(res, forcedFail.status, googleError(forcedFail.status))
      } else if (typeof forcedFail.body === 'string') {
        res.writeHead(forcedFail.status, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(forcedFail.body)
      } else {
        sendJson(res, forcedFail.status, forcedFail.body)
      }
      return
    }

    // OAuth token refresh endpoint: POST /token (or any path ending in /token)
    if (method === 'POST' && (pathname === '/token' || pathname.endsWith('/token'))) {
      requests.push({ method, path: pathname, query: queryObj, units: 0 })
      tokenSeq += 1
      const accessToken = `ya29.fake-token-${tokenSeq}`
      if (tokens.size > 0) tokens.add(accessToken)
      sendJson(res, 200, {
        access_token: accessToken,
        expires_in: 3600,
        token_type: 'Bearer',
        scope: 'openid email profile https://www.googleapis.com/auth/gmail.modify',
      })
      return
    }

    // Bearer auth check for Gmail API paths
    const authHeader = req.headers.authorization || ''
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i)
    const token = bearerMatch ? bearerMatch[1].trim() : ''
    if (!token || (tokens.size > 0 && !tokens.has(token))) {
      requests.push({ method, path: pathname, query: queryObj, units: 0 })
      sendJson(res, 401, googleError(401, 'Invalid Credentials', 'UNAUTHENTICATED', 'authError'))
      return
    }

    // Match /gmail/v1/users/{userId}/... or /upload/gmail/v1/users/{userId}/...
    const prefixMatch = pathname.match(/^(?:\/upload)?\/gmail\/v1\/users\/([^/]+)(\/.*)?$/)
    if (!prefixMatch) {
      requests.push({ method, path: pathname, query: queryObj, units: 0 })
      sendJson(res, 404, googleError(404))
      return
    }
    const userId = decodeURIComponent(prefixMatch[1])
    if (userId !== 'me' && userId.toLowerCase() !== email.toLowerCase()) {
      requests.push({ method, path: pathname, query: queryObj, units: 0 })
      sendJson(res, 403, googleError(403, 'Delegation denied', 'PERMISSION_DENIED', 'forbidden'))
      return
    }
    const apiPath = prefixMatch[2] || '/'

    // Always forbid permanent deletes (gmail.modify scope lacks full delete permission).
    if (
      (method === 'POST' && apiPath === '/messages/batchDelete') ||
      (method === 'DELETE' && /^\/messages\/[^/]+$/.test(apiPath))
    ) {
      requests.push({ method, path: pathname, query: queryObj, units: 0 })
      sendJson(
        res,
        403,
        googleError(403, 'Request had insufficient authentication scopes.', 'PERMISSION_DENIED', 'insufficientPermissions'),
      )
      return
    }

    const units = computeQuotaUnits(method, apiPath, url.searchParams)
    if (!consumeQuota(method, pathname, queryObj, units)) {
      sendJson(res, 429, googleError(429, 'User-rate limit exceeded.', 'RESOURCE_EXHAUSTED', 'rateLimitExceeded'))
      return
    }

    // --- Profile ---
    if (method === 'GET' && apiPath === '/profile') {
      const threads = new Set()
      for (const m of messages.values()) threads.add(m.threadId)
      sendJson(res, 200, {
        emailAddress: email,
        messagesTotal: messages.size,
        threadsTotal: threads.size,
        historyId: String(currentHistoryId),
      })
      return
    }

    // --- Labels ---
    if (method === 'GET' && apiPath === '/labels') {
      const list = Array.from(labels.values()).map((l) => ({
        id: l.id,
        name: l.name,
        type: l.type,
        messageListVisibility: l.messageListVisibility,
        labelListVisibility: l.labelListVisibility,
      }))
      sendJson(res, 200, { labels: list })
      return
    }

    if (method === 'POST' && apiPath === '/labels') {
      let body
      try {
        body = JSON.parse(bodyBuf.toString('utf8') || '{}')
      } catch {
        sendJson(res, 400, googleError(400, 'Invalid JSON body'))
        return
      }
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      if (!name) {
        sendJson(res, 400, googleError(400, 'Label name is required'))
        return
      }
      if (RESERVED_SYSTEM_NAMES.has(name.toLowerCase())) {
        sendJson(res, 400, googleError(400, `Invalid label name: ${name}`))
        return
      }
      for (const existing of labels.values()) {
        if (existing.name.toLowerCase() === name.toLowerCase()) {
          sendJson(res, 409, googleError(409, 'Label name exists or conflicts'))
          return
        }
      }
      labelSeq += 1
      const label = {
        id: `Label_${labelSeq}`,
        name,
        type: 'user',
        messageListVisibility: body.messageListVisibility || 'show',
        labelListVisibility: body.labelListVisibility || 'labelShow',
      }
      labels.set(label.id, label)
      sendJson(res, 200, { ...label })
      return
    }

    const labelIdMatch = apiPath.match(/^\/labels\/([^/]+)$/)
    if (labelIdMatch) {
      const labelId = decodeURIComponent(labelIdMatch[1])
      const label = labels.get(labelId)
      if (!label) {
        sendJson(res, 404, googleError(404))
        return
      }
      if (method === 'GET') {
        let messagesTotal = 0
        let messagesUnread = 0
        const threadsAll = new Set()
        const threadsUnread = new Set()
        for (const m of messages.values()) {
          if (!m.labelIds.has(label.id)) continue
          messagesTotal += 1
          threadsAll.add(m.threadId)
          if (m.labelIds.has('UNREAD')) {
            messagesUnread += 1
            threadsUnread.add(m.threadId)
          }
        }
        sendJson(res, 200, {
          id: label.id,
          name: label.name,
          type: label.type,
          messageListVisibility: label.messageListVisibility,
          labelListVisibility: label.labelListVisibility,
          messagesTotal,
          messagesUnread,
          threadsTotal: threadsAll.size,
          threadsUnread: threadsUnread.size,
        })
        return
      }
      if (method === 'PATCH' || method === 'PUT') {
        if (label.type === 'system') {
          sendJson(res, 400, googleError(400, 'Cannot modify system label'))
          return
        }
        let body
        try {
          body = JSON.parse(bodyBuf.toString('utf8') || '{}')
        } catch {
          sendJson(res, 400, googleError(400, 'Invalid JSON body'))
          return
        }
        if (body.name !== undefined) {
          const name = typeof body.name === 'string' ? body.name.trim() : ''
          if (!name || RESERVED_SYSTEM_NAMES.has(name.toLowerCase())) {
            sendJson(res, 400, googleError(400, 'Invalid label name'))
            return
          }
          for (const existing of labels.values()) {
            if (existing.id !== label.id && existing.name.toLowerCase() === name.toLowerCase()) {
              sendJson(res, 409, googleError(409, 'Label name exists or conflicts'))
              return
            }
          }
          label.name = name
        }
        if (body.messageListVisibility) label.messageListVisibility = body.messageListVisibility
        if (body.labelListVisibility) label.labelListVisibility = body.labelListVisibility
        sendJson(res, 200, { ...label })
        return
      }
      if (method === 'DELETE') {
        if (label.type === 'system') {
          sendJson(res, 400, googleError(400, 'Cannot delete system label'))
          return
        }
        labels.delete(label.id)
        const affectedIds = []
        for (const m of messages.values()) {
          if (m.labelIds.has(label.id)) affectedIds.push(m.id)
        }
        if (affectedIds.length > 0) {
          applyLabelChanges(affectedIds, [], [label.id])
        }
        sendJson(res, 204)
        return
      }
    }

    // --- Messages List ---
    if (method === 'GET' && apiPath === '/messages') {
      const filterLabels = url.searchParams.getAll('labelIds')
      const q = url.searchParams.get('q') || ''
      const qTokens = q ? tokenizeQuery(q) : []
      const includeSpamTrash = (url.searchParams.get('includeSpamTrash') || '').toLowerCase() === 'true'
      const rawMax = Number(url.searchParams.get('maxResults'))
      const maxResults = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(Math.floor(rawMax), 500) : 100
      const pageToken = url.searchParams.get('pageToken')
      const offset = pageToken && /^\d+$/.test(pageToken) ? Number(pageToken) : 0

      let allowTrash = includeSpamTrash || filterLabels.includes('TRASH')
      let allowSpam = includeSpamTrash || filterLabels.includes('SPAM')
      for (const tok of qTokens) {
        if (tok.type === 'op' && (tok.op === 'in' || tok.op === 'label') && !tok.neg) {
          const resolved = resolveInLabel(tok.value, labels)
          if (resolved.anywhere) {
            allowTrash = true
            allowSpam = true
          } else if (resolved.labelId === 'TRASH') {
            allowTrash = true
          } else if (resolved.labelId === 'SPAM') {
            allowSpam = true
          }
        }
      }

      const matched = []
      for (const msg of messages.values()) {
        if (!allowTrash && msg.labelIds.has('TRASH')) continue
        if (!allowSpam && msg.labelIds.has('SPAM')) continue
        let hasAllLabels = true
        for (const lbl of filterLabels) {
          if (!msg.labelIds.has(lbl)) {
            hasAllLabels = false
            break
          }
        }
        if (!hasAllLabels) continue
        if (qTokens.length > 0 && !matchesQuery(msg, qTokens)) continue
        matched.push(msg)
      }

      matched.sort((a, b) => {
        if (b.internalDateNum !== a.internalDateNum) return b.internalDateNum - a.internalDateNum
        return b.id > a.id ? 1 : b.id < a.id ? -1 : 0
      })

      const slice = matched.slice(offset, offset + maxResults)
      const response = { resultSizeEstimate: matched.length }
      if (slice.length > 0) {
        response.messages = slice.map((m) => ({ id: m.id, threadId: m.threadId }))
      }
      if (offset + slice.length < matched.length) {
        response.nextPageToken = String(offset + slice.length)
      }
      sendJson(res, 200, response)
      return
    }

    // --- Messages Send ---
    if (method === 'POST' && apiPath === '/messages/send') {
      const uploadType = url.searchParams.get('uploadType') || ''
      const parsed = parseUploadOrJson(req.headers['content-type'], uploadType, bodyBuf)
      if (parsed.error || !parsed.rawBuf) {
        sendJson(res, 400, googleError(400, parsed.error || 'Missing raw message'))
        return
      }
      const { result, error } = executeSend(parsed.rawBuf, parsed.metadata?.threadId)
      if (error) {
        sendJson(res, error.error.code, error)
        return
      }
      sendJson(res, 200, result)
      return
    }

    // --- Messages Insert ---
    if (method === 'POST' && apiPath === '/messages') {
      const uploadType = url.searchParams.get('uploadType') || ''
      const parsed = parseUploadOrJson(req.headers['content-type'], uploadType, bodyBuf)
      if (parsed.error || !parsed.rawBuf) {
        sendJson(res, 400, googleError(400, parsed.error || 'Missing raw message'))
        return
      }
      const meta = parsed.metadata || {}
      const labelList = Array.isArray(meta.labelIds) ? meta.labelIds : []
      const msg = createStoredMessage(parsed.rawBuf, labelList, meta.threadId)
      sendJson(res, 200, {
        id: msg.id,
        threadId: msg.threadId,
        labelIds: Array.from(msg.labelIds),
      })
      return
    }

    // --- Messages batchModify ---
    if (method === 'POST' && apiPath === '/messages/batchModify') {
      let body
      try {
        body = JSON.parse(bodyBuf.toString('utf8') || '{}')
      } catch {
        sendJson(res, 400, googleError(400, 'Invalid JSON body'))
        return
      }
      const ids = body.ids
      if (!Array.isArray(ids) || ids.length === 0) {
        sendJson(res, 400, googleError(400, 'No ids specified'))
        return
      }
      if (ids.length > 1000) {
        sendJson(res, 400, googleError(400, 'Too many ids (max 1000)'))
        return
      }
      const addLabelIds = Array.isArray(body.addLabelIds) ? body.addLabelIds : []
      const removeLabelIds = Array.isArray(body.removeLabelIds) ? body.removeLabelIds : []
      for (const lbl of [...addLabelIds, ...removeLabelIds]) {
        if (IMMUTABLE_MODIFY_LABELS.has(lbl)) {
          sendJson(res, 400, googleError(400, `Invalid label: ${lbl}`))
          return
        }
      }
      for (const lbl of addLabelIds) {
        if (!labels.has(lbl)) {
          sendJson(res, 400, googleError(400, `Invalid label: ${lbl}`))
          return
        }
      }
      applyLabelChanges(ids, addLabelIds, removeLabelIds)
      sendJson(res, 204)
      return
    }

    // --- Attachments Get ---
    const attMatch = apiPath.match(/^\/messages\/([^/]+)\/attachments\/([^/]+)$/)
    if (method === 'GET' && attMatch) {
      const msgId = decodeURIComponent(attMatch[1])
      const attId = decodeURIComponent(attMatch[2])
      const msg = messages.get(msgId)
      if (!msg || !msg.attachments.has(attId)) {
        sendJson(res, 404, googleError(404))
        return
      }
      const bytes = msg.attachments.get(attId)
      sendJson(res, 200, {
        size: bytes.length,
        data: bytes.toString('base64url'),
      })
      return
    }

    // --- Message Modify / Trash / Untrash ---
    const msgActionMatch = apiPath.match(/^\/messages\/([^/]+)\/(modify|trash|untrash)$/)
    if (method === 'POST' && msgActionMatch) {
      const msgId = decodeURIComponent(msgActionMatch[1])
      const action = msgActionMatch[2]
      const msg = messages.get(msgId)
      if (!msg) {
        sendJson(res, 404, googleError(404))
        return
      }
      if (action === 'modify') {
        let body
        try {
          body = JSON.parse(bodyBuf.toString('utf8') || '{}')
        } catch {
          sendJson(res, 400, googleError(400, 'Invalid JSON body'))
          return
        }
        const addLabelIds = Array.isArray(body.addLabelIds) ? body.addLabelIds : []
        const removeLabelIds = Array.isArray(body.removeLabelIds) ? body.removeLabelIds : []
        for (const lbl of [...addLabelIds, ...removeLabelIds]) {
          if (IMMUTABLE_MODIFY_LABELS.has(lbl)) {
            sendJson(res, 400, googleError(400, `Invalid label: ${lbl}`))
            return
          }
        }
        for (const lbl of addLabelIds) {
          if (!labels.has(lbl)) {
            sendJson(res, 400, googleError(400, `Invalid label: ${lbl}`))
            return
          }
        }
        applyLabelChanges([msg.id], addLabelIds, removeLabelIds)
      } else if (action === 'trash') {
        applyLabelChanges([msg.id], ['TRASH'], ['INBOX'])
      } else if (action === 'untrash') {
        applyLabelChanges([msg.id], [], ['TRASH'])
      }
      sendJson(res, 200, {
        id: msg.id,
        threadId: msg.threadId,
        labelIds: Array.from(msg.labelIds),
      })
      return
    }

    // --- Message Get ---
    const msgGetMatch = apiPath.match(/^\/messages\/([^/]+)$/)
    if (method === 'GET' && msgGetMatch) {
      const msgId = decodeURIComponent(msgGetMatch[1])
      const msg = messages.get(msgId)
      if (!msg) {
        sendJson(res, 404, googleError(404))
        return
      }
      const format = url.searchParams.get('format') || 'full'
      const metadataHeaders = url.searchParams.getAll('metadataHeaders')
      sendJson(res, 200, formatMessageResource(msg, format, metadataHeaders))
      return
    }

    // --- Drafts List ---
    if (method === 'GET' && apiPath === '/drafts') {
      const q = url.searchParams.get('q') || ''
      const qTokens = q ? tokenizeQuery(q) : []
      const rawMax = Number(url.searchParams.get('maxResults'))
      const maxResults = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(Math.floor(rawMax), 500) : 100
      const pageToken = url.searchParams.get('pageToken')
      const offset = pageToken && /^\d+$/.test(pageToken) ? Number(pageToken) : 0

      const matched = []
      for (const draft of drafts.values()) {
        const msg = messages.get(draft.messageId)
        if (!msg) continue
        if (qTokens.length > 0 && !matchesQuery(msg, qTokens)) continue
        matched.push({ draft, msg })
      }
      matched.sort((a, b) => {
        if (b.msg.internalDateNum !== a.msg.internalDateNum) return b.msg.internalDateNum - a.msg.internalDateNum
        return b.msg.id > a.msg.id ? 1 : b.msg.id < a.msg.id ? -1 : 0
      })

      const slice = matched.slice(offset, offset + maxResults)
      const response = { resultSizeEstimate: matched.length }
      if (slice.length > 0) {
        response.drafts = slice.map(({ draft, msg }) => ({
          id: draft.id,
          message: { id: msg.id, threadId: msg.threadId },
        }))
      }
      if (offset + slice.length < matched.length) {
        response.nextPageToken = String(offset + slice.length)
      }
      sendJson(res, 200, response)
      return
    }

    // --- Drafts Send ---
    if (method === 'POST' && apiPath === '/drafts/send') {
      const uploadType = url.searchParams.get('uploadType') || ''
      const parsed = parseUploadOrJson(req.headers['content-type'], uploadType, bodyBuf)
      if (parsed.error) {
        sendJson(res, 400, googleError(400, parsed.error))
        return
      }
      const meta = parsed.metadata || {}
      let draft = null
      let draftMsg = null
      if (meta.id) {
        draft = drafts.get(meta.id)
        if (!draft) {
          sendJson(res, 404, googleError(404))
          return
        }
        draftMsg = messages.get(draft.messageId) || null
      }
      const rawToSend = parsed.rawBuf || draftMsg?.raw
      if (!rawToSend) {
        sendJson(res, 400, googleError(400, 'Missing draft message content'))
        return
      }
      const threadId = meta.message?.threadId || meta.threadId || draftMsg?.threadId
      const { result, error } = executeSend(rawToSend, threadId)
      if (error) {
        sendJson(res, error.error.code, error)
        return
      }
      if (draft) {
        drafts.delete(draft.id)
        if (draftMsg) deleteStoredMessage(draftMsg.id)
      }
      sendJson(res, 200, result)
      return
    }

    // --- Drafts Create ---
    if (method === 'POST' && apiPath === '/drafts') {
      const uploadType = url.searchParams.get('uploadType') || ''
      const parsed = parseUploadOrJson(req.headers['content-type'], uploadType, bodyBuf)
      if (parsed.error || !parsed.rawBuf) {
        sendJson(res, 400, googleError(400, parsed.error || 'Missing draft raw message'))
        return
      }
      const meta = parsed.metadata || {}
      const threadId = meta.message?.threadId || meta.threadId
      const msg = createDraftMessage(parsed.rawBuf, threadId)
      const draftId = nextDraftId()
      drafts.set(draftId, { id: draftId, messageId: msg.id })
      sendJson(res, 200, {
        id: draftId,
        message: {
          id: msg.id,
          threadId: msg.threadId,
          labelIds: Array.from(msg.labelIds),
        },
      })
      return
    }

    // --- Drafts Get / Update / Delete ---
    const draftIdMatch = apiPath.match(/^\/drafts\/([^/]+)$/)
    if (draftIdMatch) {
      const draftId = decodeURIComponent(draftIdMatch[1])
      const draft = drafts.get(draftId)
      if (!draft) {
        sendJson(res, 404, googleError(404))
        return
      }
      if (method === 'GET') {
        const msg = messages.get(draft.messageId)
        if (!msg) {
          sendJson(res, 404, googleError(404))
          return
        }
        const format = url.searchParams.get('format') || 'full'
        const metadataHeaders = url.searchParams.getAll('metadataHeaders')
        sendJson(res, 200, {
          id: draft.id,
          message: formatMessageResource(msg, format, metadataHeaders),
        })
        return
      }
      if (method === 'PUT') {
        const uploadType = url.searchParams.get('uploadType') || ''
        const parsed = parseUploadOrJson(req.headers['content-type'], uploadType, bodyBuf)
        if (parsed.error || !parsed.rawBuf) {
          sendJson(res, 400, googleError(400, parsed.error || 'Missing draft raw message'))
          return
        }
        const oldMsg = messages.get(draft.messageId)
        const meta = parsed.metadata || {}
        const threadId = meta.message?.threadId || meta.threadId || oldMsg?.threadId
        if (oldMsg) {
          messages.delete(oldMsg.id)
          recordHistory([{
            type: 'messagesDeleted',
            messageId: oldMsg.id,
            threadId: oldMsg.threadId,
            deletedLabelIds: Array.from(oldMsg.labelIds),
          }])
        }
        const newMsg = createDraftMessage(parsed.rawBuf, threadId)
        draft.messageId = newMsg.id
        sendJson(res, 200, {
          id: draft.id,
          message: {
            id: newMsg.id,
            threadId: newMsg.threadId,
            labelIds: Array.from(newMsg.labelIds),
          },
        })
        return
      }
      if (method === 'DELETE') {
        drafts.delete(draft.id)
        deleteStoredMessage(draft.messageId)
        sendJson(res, 204)
        return
      }
    }

    // --- History List ---
    if (method === 'GET' && apiPath === '/history') {
      const startParam = url.searchParams.get('startHistoryId')
      if (!startParam || !/^\d+$/.test(startParam)) {
        sendJson(res, 400, googleError(400, 'Invalid startHistoryId'))
        return
      }
      const startId = Number(startParam)
      if (startId < minValidHistoryId) {
        sendJson(res, 404, googleError(404))
        return
      }

      const filterLabelId = url.searchParams.get('labelId') || null
      const rawHistoryTypes = url.searchParams.getAll('historyTypes')
      let allowedTypes = null
      if (rawHistoryTypes.length > 0) {
        allowedTypes = new Set()
        for (const ht of rawHistoryTypes) {
          for (const piece of ht.split(',')) {
            const mapped = HISTORY_TYPE_MAP[piece.trim()]
            if (mapped) allowedTypes.add(mapped)
          }
        }
      }

      const rawMax = Number(url.searchParams.get('maxResults'))
      const maxResults = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(Math.floor(rawMax), 500) : 100
      const pageToken = url.searchParams.get('pageToken')
      const offset = pageToken && /^\d+$/.test(pageToken) ? Number(pageToken) : 0

      const records = []
      for (const entry of historyLog) {
        if (entry.id <= startId) continue
        const grouped = {
          messagesAdded: [],
          messagesDeleted: [],
          labelsAdded: [],
          labelsRemoved: [],
        }
        const msgRefs = new Map()

        for (const ev of entry.events) {
          if (allowedTypes && !allowedTypes.has(ev.type)) continue
          const liveMsg = messages.get(ev.messageId)

          if (filterLabelId) {
            const matchesLive = liveMsg ? liveMsg.labelIds.has(filterLabelId) : false
            const matchesEvent = Array.isArray(ev.labelIds) && ev.labelIds.includes(filterLabelId)
            const matchesDeleted = Array.isArray(ev.deletedLabelIds) && ev.deletedLabelIds.includes(filterLabelId)
            if (!matchesLive && !matchesEvent && !matchesDeleted) continue
          }

          const messageObj = liveMsg
            ? { id: liveMsg.id, threadId: liveMsg.threadId, labelIds: Array.from(liveMsg.labelIds) }
            : { id: ev.messageId, threadId: ev.threadId }

          msgRefs.set(ev.messageId, { id: ev.messageId, threadId: ev.threadId })

          if (ev.type === 'messagesAdded' || ev.type === 'messagesDeleted') {
            grouped[ev.type].push({ message: messageObj })
          } else {
            grouped[ev.type].push({ message: messageObj, labelIds: [...ev.labelIds] })
          }
        }

        if (msgRefs.size === 0) continue

        const rec = {
          id: String(entry.id),
          messages: Array.from(msgRefs.values()),
        }
        if (grouped.messagesAdded.length > 0) rec.messagesAdded = grouped.messagesAdded
        if (grouped.messagesDeleted.length > 0) rec.messagesDeleted = grouped.messagesDeleted
        if (grouped.labelsAdded.length > 0) rec.labelsAdded = grouped.labelsAdded
        if (grouped.labelsRemoved.length > 0) rec.labelsRemoved = grouped.labelsRemoved
        records.push(rec)
      }

      const slice = records.slice(offset, offset + maxResults)
      const response = { historyId: String(currentHistoryId) }
      if (slice.length > 0) {
        response.history = slice
      }
      if (offset + slice.length < records.length) {
        response.nextPageToken = String(offset + slice.length)
      }
      sendJson(res, 200, response)
      return
    }

    sendJson(res, 404, googleError(404))
  }

  return {
    tokens,
    requests,
    messages,
    sent,

    async listen(port = 0, host = '127.0.0.1') {
      if (server) {
        const addr = server.address()
        const h = host.includes(':') ? `[${host}]` : host
        return { url: `http://${h}:${addr.port}` }
      }
      server = http.createServer((req, res) => {
        handleRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            sendJson(res, 500, googleError(500, err?.message || 'Internal Server Error'))
          }
        })
      })
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.removeListener('error', reject)
          resolve()
        })
      })
      const addr = server.address()
      const displayHost = host.includes(':') ? `[${host}]` : host
      return { url: `http://${displayHost}:${addr.port}` }
    },

    async close() {
      if (!server) return
      const s = server
      server = null
      if (typeof s.closeAllConnections === 'function') {
        s.closeAllConnections()
      }
      await new Promise((resolve) => s.close(() => resolve()))
    },

    addMessage(spec = {}) {
      let internalDateMs
      if (spec.date instanceof Date) {
        internalDateMs = spec.date.getTime()
      } else if (typeof spec.date === 'number') {
        internalDateMs = spec.date
      } else if (typeof spec.date === 'string') {
        const parsed = Date.parse(spec.date)
        if (!Number.isNaN(parsed)) internalDateMs = parsed
      }

      let rawBuf
      if (spec.raw !== undefined && spec.raw !== null) {
        rawBuf = Buffer.isBuffer(spec.raw) ? spec.raw : Buffer.from(String(spec.raw), 'utf8')
      } else {
        const previewId = (0x1900000000000000n + BigInt(msgSeq + 1)).toString(16)
        rawBuf = buildSynthesizedRaw(spec, email, previewId, internalDateMs ?? now())
      }

      const labelList = spec.labelIds !== undefined ? spec.labelIds : ['INBOX', 'UNREAD']
      const msg = createStoredMessage(rawBuf, labelList, spec.threadId, internalDateMs)
      if (msg.labelIds.has('DRAFT')) {
        const draftId = nextDraftId()
        drafts.set(draftId, { id: draftId, messageId: msg.id })
      }
      return msg.id
    },

    modify(ids, { add = [], remove = [] } = {}) {
      const idList = Array.isArray(ids) ? ids : [ids]
      applyLabelChanges(idList, add, remove)
    },

    trash(id) {
      applyLabelChanges([id], ['TRASH'], ['INBOX'])
    },

    remove(id) {
      deleteStoredMessage(id)
    },

    addLabel(name) {
      const trimmed = String(name || '').trim()
      if (!trimmed || RESERVED_SYSTEM_NAMES.has(trimmed.toLowerCase())) {
        throw new Error(`Invalid label name: ${name}`)
      }
      for (const existing of labels.values()) {
        if (existing.name.toLowerCase() === trimmed.toLowerCase()) {
          throw new Error(`Label already exists: ${trimmed}`)
        }
      }
      labelSeq += 1
      const id = `Label_${labelSeq}`
      labels.set(id, {
        id,
        name: trimmed,
        type: 'user',
        messageListVisibility: 'show',
        labelListVisibility: 'labelShow',
      })
      return id
    },

    expireHistory() {
      currentHistoryId += 1
      minValidHistoryId = currentHistoryId
      historyLog.length = 0
    },

    failNext(status, body = undefined, count = 1, matchRegex = undefined) {
      let re = null
      if (matchRegex instanceof RegExp) re = matchRegex
      else if (typeof matchRegex === 'string') re = new RegExp(matchRegex)
      failQueue.push({
        status,
        body,
        remaining: Math.max(1, Number(count) || 1),
        matchRegex: re,
      })
    },

    units() {
      return totalUnits
    },

    reset() {
      requests.length = 0
      totalUnits = 0
      quotaWindow.length = 0
      failQueue.length = 0
    },
  }
}
