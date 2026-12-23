import { afterEach, describe, expect, it } from 'vitest'
import { createFakeGmail } from './fakeGmail.js'

const servers = []

async function startFake(opts = {}) {
  const g = createFakeGmail(opts)
  const { url } = await g.listen(0, '127.0.0.1')
  servers.push(g)
  return { g, url }
}

async function api(url, path, { method = 'GET', token = 'tok', headers = {}, body } = {}) {
  const reqHeaders = { ...headers }
  if (token !== null) reqHeaders.Authorization = `Bearer ${token}`
  let reqBody = body
  if (body && typeof body === 'object' && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
    reqHeaders['Content-Type'] = reqHeaders['Content-Type'] || 'application/json'
    reqBody = JSON.stringify(body)
  }
  const res = await fetch(`${url}${path}`, { method, headers: reqHeaders, body: reqBody })
  const text = await res.text()
  let json = null
  if (text) {
    try {
      json = JSON.parse(text)
    } catch {
      json = text
    }
  }
  return { status: res.status, json, text }
}

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop().close()
  }
})

describe('fakeGmail faithful behaviours', () => {
  it('enforces bearer auth and issues working tokens via POST /token', async () => {
    const { g, url } = await startFake()
    g.tokens.add('known-token')

    const noAuth = await api(url, '/gmail/v1/users/me/profile', { token: null })
    expect(noAuth.status).toBe(401)
    expect(noAuth.json.error.status).toBe('UNAUTHENTICATED')

    const badAuth = await api(url, '/gmail/v1/users/me/profile', { token: 'wrong' })
    expect(badAuth.status).toBe(401)

    const refreshed = await api(url, '/token', {
      method: 'POST',
      token: null,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=refresh_token&refresh_token=r1',
    })
    expect(refreshed.status).toBe(200)
    expect(refreshed.json.scope).toContain('https://www.googleapis.com/auth/gmail.modify')

    const ok = await api(url, '/gmail/v1/users/me/profile', { token: refreshed.json.access_token })
    expect(ok.status).toBe(200)
    expect(ok.json.emailAddress).toBe('user@gmail.com')
  })

  it('decodes RFC 2047 folded headers and enforces format=metadata/minimal/raw/full shapes', async () => {
    const { g, url } = await startFake()
    const raw = [
      'From: =?UTF-8?B?Q2Fmw6k=?= =?UTF-8?Q?_M=C3=BCller?= <muller@example.de>',
      'To: user@gmail.com',
      'Subject: =?UTF-8?B?5pel5pys6Kqe?=\r\n =?UTF-8?B?44OG44K544OI?= — Q4',
      'Message-ID: <folded-1@example.de>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="mix1"',
      '',
      '--mix1',
      'Content-Type: text/plain; charset="UTF-8"',
      '',
      'Hello body',
      '--mix1',
      'Content-Type: application/pdf; name="report.pdf"',
      'Content-Disposition: attachment; filename="report.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('%PDF-1.4 test').toString('base64'),
      '--mix1--',
    ].join('\r\n')

    const id = g.addMessage({ raw })

    const meta = await api(
      url,
      `/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&fields=id,payload`,
    )
    expect(meta.status).toBe(200)
    expect(Object.keys(meta.json.payload).sort()).toEqual(['headers', 'mimeType'])
    expect(meta.json.payload.headers).toEqual([
      { name: 'From', value: 'Café Müller <muller@example.de>' },
      { name: 'Subject', value: '日本語テスト — Q4' },
    ])

    const min = await api(url, `/gmail/v1/users/me/messages/${id}?format=minimal`)
    expect(min.json.payload).toBeUndefined()
    expect(min.json.raw).toBeUndefined()

    const rawRes = await api(url, `/gmail/v1/users/me/messages/${id}?format=raw`)
    expect(rawRes.json.payload).toBeUndefined()
    expect(Buffer.from(rawRes.json.raw, 'base64url').toString('utf8')).toContain('report.pdf')

    const full = await api(url, `/gmail/v1/users/me/messages/${id}?format=full`)
    expect(full.json.payload.partId).toBe('')
    expect(full.json.payload.parts).toHaveLength(2)
    expect(Buffer.from(full.json.payload.parts[0].body.data, 'base64url').toString('utf8')).toBe('Hello body')
    const attId = full.json.payload.parts[1].body.attachmentId
    expect(attId).toBeTruthy()

    const att = await api(url, `/gmail/v1/users/me/messages/${id}/attachments/${attId}`)
    expect(att.status).toBe(200)
    expect(Buffer.from(att.json.data, 'base64url').toString('utf8')).toBe('%PDF-1.4 test')
  })

  it('lists messages newest-first, omits messages key when empty, filters spam/trash and q operators', async () => {
    const { g, url } = await startFake()
    const workId = g.addLabel('Work')

    const mOld = g.addMessage({
      from: 'Alice <alice@example.com>',
      subject: 'Budget Draft',
      text: 'Quarterly numbers attached',
      messageId: '<msg-old@example.com>',
      date: Date.UTC(2026, 0, 10),
      labelIds: ['INBOX', 'UNREAD', workId],
      attachments: [{ filename: 'q1.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF') }],
    })
    const mNew = g.addMessage({
      from: 'Bob <bob@example.com>',
      subject: 'Hello world',
      text: 'Plain update',
      date: Date.UTC(2026, 1, 5),
      labelIds: ['INBOX', 'STARRED'],
    })
    const mTrash = g.addMessage({
      subject: 'Deleted note',
      text: 'In bin',
      date: Date.UTC(2026, 2, 1),
      labelIds: ['TRASH'],
    })

    const defList = await api(url, '/gmail/v1/users/me/messages')
    expect(defList.json.messages.map((m) => m.id)).toEqual([mNew, mOld])

    const trashList = await api(url, '/gmail/v1/users/me/messages?labelIds=TRASH')
    expect(trashList.json.messages.map((m) => m.id)).toEqual([mTrash])

    const allList = await api(url, '/gmail/v1/users/me/messages?includeSpamTrash=true')
    expect(allList.json.messages.map((m) => m.id)).toEqual([mTrash, mNew, mOld])

    const empty = await api(url, '/gmail/v1/users/me/messages?q=nonexistentwordxyz')
    expect(empty.status).toBe(200)
    expect('messages' in empty.json).toBe(false)
    expect(empty.json.resultSizeEstimate).toBe(0)

    const byMsgId = await api(url, '/gmail/v1/users/me/messages?q=rfc822msgid:msg-old@example.com')
    expect(byMsgId.json.messages.map((m) => m.id)).toEqual([mOld])

    const combined = await api(
      url,
      '/gmail/v1/users/me/messages?q=' + encodeURIComponent('has:attachment is:unread in:Work before:2026/01/15 "quarterly numbers"'),
    )
    expect(combined.json.messages.map((m) => m.id)).toEqual([mOld])
  })

  it('returns current live labelIds in history, handles expiration, and rejects forbidden deletes/immutable labels', async () => {
    const { g, url } = await startFake()
    const lblId = g.addLabel('Clients')
    const startH = (await api(url, '/gmail/v1/users/me/profile')).json.historyId

    const m1 = g.addMessage({ subject: 'Track me', labelIds: ['INBOX', 'UNREAD'] })
    g.modify(m1, { add: [lblId, 'STARRED'], remove: ['UNREAD'] })

    const hist = await api(url, `/gmail/v1/users/me/history?startHistoryId=${startH}`)
    expect(hist.status).toBe(200)
    const addedRec = hist.json.history.find((h) => h.messagesAdded)
    // Must reflect CURRENT label set at request time, not the historical ['INBOX','UNREAD'].
    expect(new Set(addedRec.messagesAdded[0].message.labelIds)).toEqual(new Set(['INBOX', lblId, 'STARRED']))

    // Label delete removes it from messages and records labelsRemoved.
    const delLbl = await api(url, `/gmail/v1/users/me/labels/${lblId}`, { method: 'DELETE' })
    expect(delLbl.status).toBe(204)
    expect(g.messages.get(m1).labelIds.has(lblId)).toBe(false)

    // Nothing changed from latest historyId -> no `history` key.
    const latestH = (await api(url, '/gmail/v1/users/me/profile')).json.historyId
    const noChange = await api(url, `/gmail/v1/users/me/history?startHistoryId=${latestH}`)
    expect('history' in noChange.json).toBe(false)

    // Expired history returns 404.
    g.expireHistory()
    const expired = await api(url, `/gmail/v1/users/me/history?startHistoryId=${latestH}`)
    expect(expired.status).toBe(404)

    // SENT/DRAFT immutable in modify and batchModify; permanent delete always 403.
    const badMod = await api(url, `/gmail/v1/users/me/messages/${m1}/modify`, {
      method: 'POST',
      body: { addLabelIds: ['SENT'] },
    })
    expect(badMod.status).toBe(400)
    expect(badMod.json.error.message).toBe('Invalid label: SENT')

    const delMsg = await api(url, `/gmail/v1/users/me/messages/${m1}`, { method: 'DELETE' })
    expect(delMsg.status).toBe(403)
    expect(delMsg.json.error.errors[0].reason).toBe('insufficientPermissions')

    const batchDel = await api(url, '/gmail/v1/users/me/messages/batchDelete', {
      method: 'POST',
      body: { ids: [m1] },
    })
    expect(batchDel.status).toBe(403)
    expect(batchDel.json.error.errors[0].reason).toBe('insufficientPermissions')
  })

  it('replaces Message-ID and splits Bcc on multipart send, keeps Message-ID on insert, replaces on draft', async () => {
    const { g, url } = await startFake()
    const rawEmail = Buffer.from(
      [
        'From: user@gmail.com',
        'To: alice@example.com',
        'Bcc: secret@example.com',
        'Subject: Multipart send',
        'Message-ID: <client-orig-1@local>',
        '',
        'Body line',
      ].join('\r\n'),
      'utf8',
    )

    const boundary = 'upload_bnd_1'
    const multipartBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{"threadId":"190000000000aaaa"}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`),
      rawEmail,
      Buffer.from(`\r\n--${boundary}--`),
    ])

    const sentRes = await api(url, '/upload/gmail/v1/users/me/messages/send?uploadType=multipart', {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: multipartBody,
    })
    expect(sentRes.status).toBe(200)
    expect(sentRes.json.threadId).toBe('190000000000aaaa')
    expect(sentRes.json.labelIds).toEqual(['SENT'])

    expect(g.sent).toHaveLength(1)
    expect(g.sent[0].raw.equals(rawEmail)).toBe(true)
    expect(g.sent[0].recipients).toEqual(['alice@example.com', 'secret@example.com'])
    expect(g.sent[0].deliveredRaw.toString('utf8')).not.toMatch(/^Bcc:/im)
    expect(g.sent[0].deliveredRaw.toString('utf8')).toMatch(/Message-ID: <CAfake.+@mail\.gmail\.com>/)

    // Sent copy keeps Bcc and has replaced Message-ID.
    const sentStored = await api(url, `/gmail/v1/users/me/messages/${sentRes.json.id}?format=metadata`)
    const hdrMap = Object.fromEntries(sentStored.json.payload.headers.map((h) => [h.name.toLowerCase(), h.value]))
    expect(hdrMap['message-id']).toMatch(/^<CAfake.+@mail\.gmail\.com>$/)
    expect(hdrMap.bcc).toBe('secret@example.com')

    // Missing recipient -> 400.
    const noRcpt = await api(url, '/gmail/v1/users/me/messages/send', {
      method: 'POST',
      body: { raw: Buffer.from('From: user@gmail.com\r\nSubject: No to\r\n\r\nhi').toString('base64url') },
    })
    expect(noRcpt.status).toBe(400)
    expect(noRcpt.json.error.message).toBe('Recipient address required')

    // Insert keeps original Message-ID.
    const ins = await api(url, '/gmail/v1/users/me/messages', {
      method: 'POST',
      body: { raw: rawEmail.toString('base64url'), labelIds: ['INBOX'] },
    })
    const insMeta = await api(url, `/gmail/v1/users/me/messages/${ins.json.id}?format=metadata&metadataHeaders=Message-ID`)
    expect(insMeta.json.payload.headers[0].value).toBe('<client-orig-1@local>')

    // Draft replaces Message-ID and DELETE /drafts/{id} permanently removes with history messagesDeleted.
    const draft = await api(url, '/gmail/v1/users/me/drafts', {
      method: 'POST',
      body: { message: { raw: rawEmail.toString('base64url') } },
    })
    const draftMsgId = draft.json.message.id
    const draftMeta = await api(url, `/gmail/v1/users/me/messages/${draftMsgId}?format=metadata&metadataHeaders=Message-ID`)
    expect(draftMeta.json.payload.headers[0].value).toMatch(/^<CAfake.+@mail\.gmail\.com>$/)

    const beforeDelH = (await api(url, '/gmail/v1/users/me/profile')).json.historyId
    const delDraft = await api(url, `/gmail/v1/users/me/drafts/${draft.json.id}`, { method: 'DELETE' })
    expect(delDraft.status).toBe(204)
    expect(g.messages.has(draftMsgId)).toBe(false)
    const delHist = await api(url, `/gmail/v1/users/me/history?startHistoryId=${beforeDelH}`)
    expect(delHist.json.history[0].messagesDeleted[0].message.id).toBe(draftMsgId)
  })

  it('enforces sliding 60s quota window with accurate unit costs and supports failNext', async () => {
    let clock = 1_700_000_000_000
    const { g, url } = await startFake({ quota: { perMinute: 80 }, now: () => clock })
    const id = g.addMessage({ subject: 'Quota test' })

    // metadata = 20, full = 60 -> total 80 (fits exactly)
    expect((await api(url, `/gmail/v1/users/me/messages/${id}?format=metadata`)).status).toBe(200)
    expect((await api(url, `/gmail/v1/users/me/messages/${id}?format=full`)).status).toBe(200)
    expect(g.units()).toBe(80)

    // Next profile (1 unit) exceeds 80 -> 429 rateLimitExceeded
    const over = await api(url, '/gmail/v1/users/me/profile')
    expect(over.status).toBe(429)
    expect(over.json.error.status).toBe('RESOURCE_EXHAUSTED')
    expect(over.json.error.errors[0].reason).toBe('rateLimitExceeded')

    // Advance 60s -> window clears
    clock += 60_000
    expect((await api(url, '/gmail/v1/users/me/profile')).status).toBe(200)
    expect(g.units()).toBe(81)

    // failNext with regex only fails matching endpoint
    g.failNext(503, undefined, 1, /\/labels$/)
    expect((await api(url, '/gmail/v1/users/me/profile')).status).toBe(200)
    expect((await api(url, '/gmail/v1/users/me/labels')).status).toBe(503)
    expect((await api(url, '/gmail/v1/users/me/labels')).status).toBe(200)
  })
})
