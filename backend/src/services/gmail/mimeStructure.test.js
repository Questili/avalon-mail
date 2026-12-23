import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { describe, it, expect, vi } from 'vitest';

// imapManager.js imports routes/oauth.js (which imports index.js startup checks) and db.js.
vi.mock('../../routes/oauth.js', () => ({ refreshMicrosoftToken: vi.fn(), refreshGoogleToken: vi.fn() }));
vi.mock('../db.js', () => ({ query: vi.fn() }));
vi.mock('../pushNotifications.js', () => ({ sendPushToUser: vi.fn() }));

import { parseMime } from './mimeStructure.js';
import {
  walkStructure,
  attachmentsFromStructure,
  extractBodyFromMsg,
  structureParts,
} from '../imapManager.js';
import { detectAttachments, parseMessage } from '../messageParser.js';

const require = createRequire(import.meta.url);
const MailComposer = require('nodemailer/lib/mail-composer');
const { parser: imapParser } = require('imapflow/lib/handler/imap-handler');
const imapTools = require('imapflow/lib/tools');

async function parseImapBodystructure(expr) {
  const parsed = await imapParser(Buffer.from(`* 1 FETCH (BODYSTRUCTURE ${expr})`));
  return imapTools.parseBodystructure(parsed.attributes[1][1]);
}

function buildMail(options) {
  return new MailComposer(options).compile().build();
}

function decodeBase64Part(buf) {
  return Buffer.from(buf.toString('ascii').replace(/\s+/g, ''), 'base64');
}

function decodeQpPart(buf) {
  const cleaned = buf.toString('ascii').replace(/=\r\n/g, '').replace(/=\n/g, '');
  const out = [];
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] === '=' && i + 2 < cleaned.length && /^[0-9A-Fa-f]{2}$/.test(cleaned.slice(i + 1, i + 3))) {
      out.push(parseInt(cleaned.slice(i + 1, i + 3), 16));
      i += 2;
      continue;
    }
    out.push(cleaned.charCodeAt(i) & 0xFF);
  }
  return Buffer.from(out);
}

function assertSubarrayView(view, raw) {
  expect(Buffer.isBuffer(view)).toBe(true);
  expect(view.buffer).toBe(raw.buffer);
  expect(view.byteOffset).toBeGreaterThanOrEqual(raw.byteOffset);
  expect(view.byteOffset + view.byteLength).toBeLessThanOrEqual(raw.byteOffset + raw.byteLength);
}

function collectPartBuffers(parsed) {
  const map = new Map();
  for (const key of structureParts(parsed.structure)) {
    const buf = parsed.part(key);
    if (buf) map.set(key, buf);
  }
  return map;
}

describe('parseMime vs imapflow parseBodystructure', () => {
  it('matches imapflow for a plain-text single-part message', async () => {
    const raw = await buildMail({
      from: 'Alice <alice@example.test>',
      to: 'Bob <bob@example.test>',
      subject: 'Hello plain',
      text: 'Line one\nLine two\n',
    });

    const parsed = parseMime(raw);
    const body = parsed.part('1');
    const lineCount = body.toString('ascii').split('\n').length - 1;
    const expected = await parseImapBodystructure(
      `("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "${parsed.structure.encoding.toUpperCase()}" ${body.length} ${lineCount} NIL NIL NIL NIL)`,
    );

    expect(parsed.structure).toEqual(expected);
    expect('part' in parsed.structure).toBe(false);
    expect(parsed.headers.equals(parsed.part('header'))).toBe(true);
    expect(parsed.headers.equals(parsed.part('HEADER'))).toBe(true);
    expect(parsed.headers.toString('utf8').endsWith('\r\n\r\n')).toBe(true);
    expect(parsed.part('text').equals(body)).toBe(true);
    expect(parsed.part('TEXT').equals(body)).toBe(true);
    expect(parsed.part('1.mime').equals(parsed.headers)).toBe(true);
    assertSubarrayView(parsed.headers, raw);
    assertSubarrayView(body, raw);

    const results = { textParts: [], attachments: [] };
    walkStructure(parsed.structure, results);
    expect(results.textParts).toHaveLength(1);
    expect(results.textParts[0].part).toBe('1');
    expect(results.attachments).toEqual([]);
    expect(detectAttachments(parsed.structure)).toBe(false);

    const extracted = extractBodyFromMsg({
      bodyStructure: parsed.structure,
      bodyParts: collectPartBuffers(parsed),
    });
    expect(extracted.text).toBe('Line one\nLine two\n');
    expect(extracted.html).toBeNull();
  });

  it('matches imapflow for multipart/alternative with quoted-printable', async () => {
    const raw = await buildMail({
      from: 'Alice <alice@example.test>',
      to: 'Bob <bob@example.test>',
      subject: 'Alternative test',
      text: 'Café résumé — plain',
      html: '<p>Café <b>résumé</b> — HTML</p>',
    });

    const parsed = parseMime(raw);
    const boundary = parsed.structure.parameters.boundary;
    const p1 = parsed.part('1');
    const p2 = parsed.part('2');
    const l1 = p1.toString('ascii').split('\n').length - 1;
    const l2 = p2.toString('ascii').split('\n').length - 1;
    const enc1 = parsed.structure.childNodes[0].encoding.toUpperCase();
    const enc2 = parsed.structure.childNodes[1].encoding.toUpperCase();

    const expected = await parseImapBodystructure(
      `(("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "${enc1}" ${p1.length} ${l1} NIL NIL NIL NIL)`
      + `("TEXT" "HTML" ("CHARSET" "utf-8") NIL NIL "${enc2}" ${p2.length} ${l2} NIL NIL NIL NIL)`
      + ` "ALTERNATIVE" ("BOUNDARY" "${boundary}") NIL NIL NIL)`,
    );

    expect(parsed.structure).toEqual(expected);
    assertSubarrayView(p1, raw);
    assertSubarrayView(p2, raw);
    assertSubarrayView(parsed.part('1.mime'), raw);
    assertSubarrayView(parsed.part('2.MIME'), raw);
    expect(parsed.part('1.mime').toString('utf8').endsWith('\r\n\r\n')).toBe(true);

    // Body bytes remain transfer-encoded (not decoded).
    expect(parsed.structure.childNodes[0].encoding).toBe('quoted-printable');
    expect(p1.toString('ascii')).toContain('=C3=A9');
    expect(decodeQpPart(p1).toString('utf8')).toBe('Café résumé — plain');

    const extracted = extractBodyFromMsg({
      bodyStructure: parsed.structure,
      bodyParts: collectPartBuffers(parsed),
    });
    expect(extracted.text).toBe('Café résumé — plain');
    expect(extracted.html).toBe('<p>Café <b>résumé</b> — HTML</p>');
    expect(detectAttachments(parsed.structure)).toBe(false);

    const msg = await parseMessage({
      uid: 1,
      envelope: { subject: 'Alternative test', from: [{ name: 'Alice', address: 'alice@example.test' }] },
      flags: new Set(),
      headers: parsed.headers,
      bodyStructure: parsed.structure,
      bodyParts: collectPartBuffers(parsed),
    });
    expect(msg.snippet).toBe('Café résumé — plain');
    expect(msg.hasAttachments).toBe(false);
  });

  it('matches imapflow for multipart/mixed(multipart/alternative + PDF attachment)', async () => {
    const pdfBytes = Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n1 0 obj <<>> endobj\n%%EOF\n', 'latin1');
    const raw = await buildMail({
      from: 'Alice <alice@example.test>',
      to: 'Bob <bob@example.test>',
      subject: 'Invoice attached',
      text: 'See attached PDF.',
      html: '<p>See attached PDF.</p>',
      attachments: [
        {
          filename: 'invoice-2026.pdf',
          content: pdfBytes,
          contentType: 'application/pdf',
        },
      ],
    });

    const parsed = parseMime(raw);
    const outerBoundary = parsed.structure.parameters.boundary;
    const altBoundary = parsed.structure.childNodes[0].parameters.boundary;
    const p11 = parsed.part('1.1');
    const p12 = parsed.part('1.2');
    const p2 = parsed.part('2');
    const l11 = p11.toString('ascii').split('\n').length - 1;
    const l12 = p12.toString('ascii').split('\n').length - 1;
    const enc11 = parsed.structure.childNodes[0].childNodes[0].encoding.toUpperCase();
    const enc12 = parsed.structure.childNodes[0].childNodes[1].encoding.toUpperCase();

    const expected = await parseImapBodystructure(
      `((("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "${enc11}" ${p11.length} ${l11} NIL NIL NIL NIL)`
      + `("TEXT" "HTML" ("CHARSET" "utf-8") NIL NIL "${enc12}" ${p12.length} ${l12} NIL NIL NIL NIL)`
      + ` "ALTERNATIVE" ("BOUNDARY" "${altBoundary}") NIL NIL NIL)`
      + `("APPLICATION" "PDF" ("NAME" "invoice-2026.pdf") NIL NIL "BASE64" ${p2.length} NIL ("ATTACHMENT" ("FILENAME" "invoice-2026.pdf")) NIL NIL)`
      + ` "MIXED" ("BOUNDARY" "${outerBoundary}") NIL NIL NIL)`,
    );

    expect(parsed.structure).toEqual(expected);
    assertSubarrayView(p11, raw);
    assertSubarrayView(p12, raw);
    assertSubarrayView(p2, raw);

    // Part 2 stays base64-encoded; decoding reproduces the exact PDF bytes.
    expect(p2.toString('ascii')).not.toContain('%PDF-1.4');
    expect(decodeBase64Part(p2).equals(pdfBytes)).toBe(true);

    const results = { textParts: [], attachments: [] };
    walkStructure(parsed.structure, results);
    expect(results.textParts.map(p => [p.part, p.type])).toEqual([
      ['1.1', 'text/plain'],
      ['1.2', 'text/html'],
    ]);
    expect(results.attachments).toEqual([{
      part: '2',
      filename: 'invoice-2026.pdf',
      type: 'application/pdf',
      encoding: 'base64',
      size: p2.length,
      disposition: 'attachment',
    }]);
    expect(attachmentsFromStructure({ bodyStructure: parsed.structure })).toEqual(results.attachments);
    expect(detectAttachments(parsed.structure)).toBe(true);
  });

  it('matches imapflow for multipart/related with inline cid image and extension headers', async () => {
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
      0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    ]);
    const pngB64 = pngBytes.toString('base64');
    const html = '<p>Logo: <img src="cid:logo@example.test"></p>';

    const raw = Buffer.from(
      'From: Alice <alice@example.test>\r\n'
      + 'To: Bob <bob@example.test>\r\n'
      + 'Subject: Inline logo\r\n'
      + 'MIME-Version: 1.0\r\n'
      + 'Content-Type: multipart/related; type="text/html"; boundary="rel-bound"\r\n'
      + '\r\n'
      + '--rel-bound\r\n'
      + 'Content-Type: text/html; charset=utf-8\r\n'
      + 'Content-Transfer-Encoding: 7bit\r\n'
      + '\r\n'
      + `${html}\r\n`
      + '--rel-bound\r\n'
      + 'Content-Type: image/png; name="logo.png"\r\n'
      + 'Content-Transfer-Encoding: base64\r\n'
      + 'Content-ID: <logo@example.test>\r\n'
      + 'Content-Description: Brand Logo\r\n'
      + 'Content-MD5: Q2hlY2tTdW0=\r\n'
      + 'Content-Disposition: inline; filename="logo.png"\r\n'
      + 'Content-Language: en, fr\r\n'
      + 'Content-Location: https://example.test/assets/logo_(1).png\r\n'
      + '\r\n'
      + `${pngB64}\r\n`
      + '--rel-bound--\r\n',
      'utf8',
    );

    const parsed = parseMime(raw);
    // Trailing NIL after location forces imapflow to read the final location field (its loop uses i < len - 1).
    const expected = await parseImapBodystructure(
      `(("TEXT" "HTML" ("CHARSET" "utf-8") NIL NIL "7BIT" ${html.length} 0 NIL NIL NIL NIL)`
      + `("IMAGE" "PNG" ("NAME" "logo.png") "<logo@example.test>" "Brand Logo" "BASE64" ${pngB64.length} "q2hly2ttdw0=" ("INLINE" ("FILENAME" "logo.png")) ("en" "fr") "https://example.test/assets/logo_(1).png" NIL)`
      + ' "RELATED" ("TYPE" "text/html" "BOUNDARY" "rel-bound") NIL NIL NIL)',
    );
    // imapflow lowercases md5: 'Q2hlY2tTdW0='.toLowerCase() === 'q2hly2ttdw0='? Verify exact string:
    expected.childNodes[1].md5 = 'Q2hlY2tTdW0='.toLowerCase();

    expect(parsed.structure).toEqual(expected);
    expect(decodeBase64Part(parsed.part('2')).equals(pngBytes)).toBe(true);
    assertSubarrayView(parsed.part('2'), raw);

    const results = { textParts: [], attachments: [] };
    walkStructure(parsed.structure, results);
    expect(results.textParts).toHaveLength(1);
    expect(results.inlineImages).toHaveLength(1);
    expect(results.inlineImages[0]).toMatchObject({
      part: '2',
      type: 'image/png',
      cid: 'logo@example.test',
      filename: 'logo.png',
      encoding: 'base64',
    });
    expect(results.inlineImages[0].relatedNames).toEqual([
      'https://example.test/assets/logo_(1).png',
      'logo.png',
    ]);
    expect(results.attachments).toEqual([]);
    expect(detectAttachments(parsed.structure)).toBe(false);
  });

  it('matches imapflow for an attached message/rfc822 containing a multipart', async () => {
    const innerPdf = Buffer.from('%PDF-1.7\ninner-content\n%%EOF', 'ascii');
    const innerRaw = Buffer.from(
      'From: Carol <carol@example.test>\r\n'
      + 'To: Dave <dave@example.test>\r\n'
      + 'Subject: Quarterly report\r\n'
      + 'Date: Tue, 10 Feb 2026 12:00:00 +0000\r\n'
      + 'Message-ID: <inner-1@example.test>\r\n'
      + 'MIME-Version: 1.0\r\n'
      + 'Content-Type: multipart/mixed; boundary="inner-mix"\r\n'
      + '\r\n'
      + '--inner-mix\r\n'
      + 'Content-Type: text/html; charset=utf-8\r\n'
      + 'Content-Transfer-Encoding: 7bit\r\n'
      + '\r\n'
      + '<p>Inner report</p>\r\n'
      + '--inner-mix\r\n'
      + 'Content-Type: application/pdf; name="q1.pdf"\r\n'
      + 'Content-Transfer-Encoding: base64\r\n'
      + 'Content-Disposition: attachment; filename="q1.pdf"\r\n'
      + '\r\n'
      + `${innerPdf.toString('base64')}\r\n`
      + '--inner-mix--\r\n',
      'utf8',
    );

    const outerRaw = Buffer.from(
      'From: Alice <alice@example.test>\r\n'
      + 'To: Bob <bob@example.test>\r\n'
      + 'Subject: Fwd: Quarterly report\r\n'
      + 'MIME-Version: 1.0\r\n'
      + 'Content-Type: multipart/mixed; boundary="outer-mix"\r\n'
      + '\r\n'
      + '--outer-mix\r\n'
      + 'Content-Type: text/plain; charset=utf-8\r\n'
      + 'Content-Transfer-Encoding: 7bit\r\n'
      + '\r\n'
      + 'FYI see forwarded message.\r\n'
      + '--outer-mix\r\n'
      + 'Content-Type: message/rfc822; name="Fwd.eml"\r\n'
      + 'Content-Transfer-Encoding: 7bit\r\n'
      + 'Content-Disposition: attachment; filename="Fwd.eml"\r\n'
      + '\r\n'
      + `${innerRaw.toString('utf8')}\r\n`
      + '--outer-mix--\r\n',
      'utf8',
    );

    const parsed = parseMime(outerRaw);
    const innerLines = innerRaw.toString('ascii').split('\n').length - 1;
    const innerPdfB64Len = innerPdf.toString('base64').length;

    const expected = await parseImapBodystructure(
      '(("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 26 0 NIL NIL NIL NIL)'
      + `("MESSAGE" "RFC822" ("NAME" "Fwd.eml") NIL NIL "7BIT" ${innerRaw.length} `
      + '("Tue, 10 Feb 2026 12:00:00 +0000" "Quarterly report" (("Carol" NIL "carol" "example.test")) (("Carol" NIL "carol" "example.test")) (("Carol" NIL "carol" "example.test")) (("Dave" NIL "dave" "example.test")) NIL NIL NIL "<inner-1@example.test>") '
      + `(("TEXT" "HTML" ("CHARSET" "utf-8") NIL NIL "7BIT" 19 0 NIL NIL NIL NIL)`
      + `("APPLICATION" "PDF" ("NAME" "q1.pdf") NIL NIL "BASE64" ${innerPdfB64Len} NIL ("ATTACHMENT" ("FILENAME" "q1.pdf")) NIL NIL)`
      + ' "MIXED" ("BOUNDARY" "inner-mix") NIL NIL NIL) '
      + `${innerLines} NIL ("ATTACHMENT" ("FILENAME" "Fwd.eml")) NIL NIL)`
      + ' "MIXED" ("BOUNDARY" "outer-mix") NIL NIL NIL)',
    );

    expect(parsed.structure).toEqual(expected);

    // IMAP part addressing for message/rfc822:
    expect(parsed.part('2').equals(innerRaw)).toBe(true);
    expect(parsed.part('2.mime').toString('utf8')).toBe(
      'Content-Type: message/rfc822; name="Fwd.eml"\r\n'
      + 'Content-Transfer-Encoding: 7bit\r\n'
      + 'Content-Disposition: attachment; filename="Fwd.eml"\r\n\r\n',
    );
    expect(parsed.part('2.HEADER').toString('utf8')).toContain('Subject: Quarterly report\r\n');
    expect(parsed.part('2.header').toString('utf8').endsWith('\r\n\r\n')).toBe(true);
    expect(parsed.part('2.TEXT').toString('utf8')).toContain('--inner-mix\r\n');
    expect(parsed.part('2.1').toString('utf8')).toBe('<p>Inner report</p>');
    expect(parsed.part('2.1.MIME').toString('utf8')).toContain('Content-Type: text/html');
    expect(decodeBase64Part(parsed.part('2.2')).equals(innerPdf)).toBe(true);

    for (const k of ['2', '2.mime', '2.header', '2.text', '2.1', '2.1.mime', '2.2', '2.2.mime']) {
      assertSubarrayView(parsed.part(k), outerRaw);
    }

    // Real app walkStructure + attachmentsFromStructure + detectAttachments:
    const results = { textParts: [], attachments: [] };
    walkStructure(parsed.structure, results);
    expect(results.textParts.map(p => p.part)).toEqual(['1']);
    expect(results.attachments).toEqual([{
      part: '2',
      filename: 'Fwd.eml',
      type: 'message/rfc822',
      encoding: '7bit',
      size: innerRaw.length,
      disposition: 'attachment',
      contains: [{ filename: 'q1.pdf', type: 'application/pdf' }],
    }]);
    expect(detectAttachments(parsed.structure)).toBe(true);
  });

  it('handles attached message/rfc822 containing a single-part message and derives subject filename', async () => {
    const innerRaw = Buffer.from(
      'From: Carol <carol@example.test>\r\n'
      + 'Subject: =?UTF-8?Q?Budget_Q2?=\r\n'
      + 'Content-Type: text/plain; charset=utf-8\r\n'
      + '\r\n'
      + 'All good.\r\n',
      'utf8',
    );
    const outerRaw = Buffer.from(
      'Content-Type: multipart/mixed; boundary="b"\r\n\r\n'
      + '--b\r\nContent-Type: text/plain\r\n\r\nOuter\r\n'
      + '--b\r\nContent-Type: message/rfc822\r\nContent-Disposition: attachment\r\n\r\n'
      + `${innerRaw.toString('utf8')}\r\n`
      + '--b--\r\n',
      'utf8',
    );

    const parsed = parseMime(outerRaw);
    const rfcNode = parsed.structure.childNodes[1];
    expect(rfcNode.part).toBe('2');
    expect(rfcNode.envelope.subject).toBe('Budget Q2');
    expect(rfcNode.childNodes).toHaveLength(1);
    expect(rfcNode.childNodes[0].part).toBe('2');
    expect(rfcNode.childNodes[0].type).toBe('text/plain');
    expect(parsed.part('2').equals(innerRaw)).toBe(true);
    expect(parsed.part('2.header').toString('utf8')).toContain('Subject: =?UTF-8?Q?Budget_Q2?=');
    expect(parsed.part('2.text').toString('utf8')).toBe('All good.\r\n');
    expect(parsed.part('2.1').toString('utf8')).toBe('All good.\r\n');

    const atts = attachmentsFromStructure({ bodyStructure: parsed.structure });
    expect(atts.map(a => a.filename)).toEqual(['Budget Q2.eml']);
  });

  it('matches imapflow for nodemailer multipart/related with inline cid image', async () => {
    const gifBytes = Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xFF\xFF\xFF!\xF9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;', 'latin1');
    const raw = await buildMail({
      from: 'Alice <alice@example.test>',
      to: 'Bob <bob@example.test>',
      subject: 'Nodemailer inline image',
      html: '<p><img src="cid:pixel@example.test"></p>',
      attachments: [
        {
          filename: 'pixel.gif',
          content: gifBytes,
          contentType: 'image/gif',
          cid: 'pixel@example.test',
          contentDisposition: 'inline',
        },
      ],
    });

    const parsed = parseMime(raw);
    expect(parsed.structure.type).toBe('multipart/related');
    expect(parsed.structure.childNodes).toHaveLength(2);
    expect(parsed.structure.childNodes[0].part).toBe('1');
    expect(parsed.structure.childNodes[0].type).toBe('text/html');
    expect(parsed.structure.childNodes[1].part).toBe('2');
    expect(parsed.structure.childNodes[1].type).toBe('image/gif');
    expect(parsed.structure.childNodes[1].id).toBe('<pixel@example.test>');
    expect(decodeBase64Part(parsed.part('2')).equals(gifBytes)).toBe(true);

    const results = { textParts: [], attachments: [] };
    walkStructure(parsed.structure, results);
    expect(results.inlineImages).toHaveLength(1);
    expect(results.inlineImages[0].cid).toBe('pixel@example.test');
    expect(results.attachments).toEqual([]);
    expect(detectAttachments(parsed.structure)).toBe(false);
  });

  it('parses envelope addresses with quoted commas, comments, and RFC 5322 groups in message/rfc822', () => {
    const inner = Buffer.from(
      'From: "Doe, Jane" <jane@example.test>\r\n'
      + 'To: undisclosed-recipients:;\r\n'
      + 'Cc: bob@example.test (Bob Smith)\r\n'
      + 'Subject: Group test\r\n'
      + 'In-Reply-To: <parent@example.test>\r\n\r\n'
      + 'Body\r\n',
      'utf8',
    );
    const outer = Buffer.from(
      'Content-Type: message/rfc822\r\n\r\n' + inner.toString('utf8'),
      'utf8',
    );

    const parsed = parseMime(outer);
    expect('part' in parsed.structure).toBe(false);
    expect(parsed.structure.type).toBe('message/rfc822');
    expect(parsed.structure.envelope).toEqual({
      subject: 'Group test',
      from: [{ name: 'Doe, Jane', address: 'jane@example.test' }],
      sender: [{ name: 'Doe, Jane', address: 'jane@example.test' }],
      replyTo: [{ name: 'Doe, Jane', address: 'jane@example.test' }],
      to: [{ name: 'undisclosed-recipients', address: '' }],
      cc: [{ name: 'Bob Smith', address: 'bob@example.test' }],
      inReplyTo: '<parent@example.test>',
    });
    expect(parsed.part('1').equals(inner)).toBe(true);
    expect(parsed.part('1.text').toString('utf8')).toBe('Body\r\n');
    expect(parsed.part('1.1').toString('utf8')).toBe('Body\r\n');
  });
});

describe('RFC 2047 and RFC 2231 parameter decoding', () => {
  it('decodes RFC 2231 continuations, split multi-byte UTF-8, out-of-order segments, and overrides plain filename', () => {
    const raw = Buffer.from(
      'Content-Type: multipart/mixed; boundary="b"\r\n\r\n'
      + '--b\r\n'
      + 'Content-Type: application/pdf;\r\n'
      + ' name*1*=%AC%20rates.pdf;\r\n'
      + ' name*0*=utf-8\'en\'%E2%82\r\n'
      + 'Content-Disposition: attachment;\r\n'
      + ' filename="fallback.pdf";\r\n'
      + ' filename*0*=UTF-8\'\'%E2%82;\r\n'
      + ' filename*1*=%AC%20rates.pdf\r\n'
      + 'Content-Transfer-Encoding: base64\r\n\r\n'
      + 'JVBERg==\r\n'
      + '--b\r\n'
      + 'Content-Type: application/octet-stream;\r\n'
      + ' name="=?ISO-8859-1?Q?caf=E9?= =?UTF-8?B?IOKCrA==?="\r\n'
      + 'Content-Disposition: attachment;\r\n'
      + ' filename*0="=?UTF-8?Q?=E2=82?=";\r\n'
      + ' filename*1=" =?UTF-8?Q?=AC.bin?="\r\n'
      + 'Content-Transfer-Encoding: base64\r\n\r\n'
      + 'AA==\r\n'
      + '--b\r\n'
      + 'Content-Type: text/plain\r\n'
      + 'Content-Disposition: attachment; filename="utf-8\'\'inline%202231.txt"; __proto__*0*="polluted"\r\n\r\n'
      + 'hi\r\n'
      + '--b--\r\n',
      'utf8',
    );

    const parsed = parseMime(raw);
    const [n1, n2, n3] = parsed.structure.childNodes;
    expect(n1.parameters.name).toBe('€ rates.pdf');
    expect(n1.dispositionParameters.filename).toBe('€ rates.pdf');
    expect(n2.parameters.name).toBe('café €');
    expect(n2.dispositionParameters.filename).toBe('€.bin');
    expect(n3.dispositionParameters.filename).toBe('inline 2231.txt');
    expect(({}).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(n3.dispositionParameters, '__proto__')).toBe(false);
  });

  it('matches imapflow getStructuredParams on RFC 2231 + RFC 2047 filenames', () => {
    const raw = Buffer.from(
      'Content-Type: application/pdf; name="=?UTF-8?Q?r=C3=A9sum=C3=A9.pdf?="\r\n'
      + 'Content-Disposition: attachment; filename*=iso-8859-1\'fr\'r%E9sum%E9.pdf\r\n'
      + 'Content-Transfer-Encoding: base64\r\n\r\n'
      + 'JVBERg==',
      'utf8',
    );
    const parsed = parseMime(raw);
    const imapParams = imapTools.getStructuredParams([
      { value: 'FILENAME*' },
      { value: "iso-8859-1'fr'r%E9sum%E9.pdf" },
    ]);
    expect(parsed.structure.dispositionParameters).toEqual(imapParams);
    expect(parsed.structure.parameters.name).toBe('résumé.pdf');
  });
});

describe('part(key) boundary and lookup edge cases', () => {
  it('assigns the CRLF/LF before a boundary to the boundary, while preserving part-owned trailing newlines', () => {
    const raw = Buffer.from(
      'Content-Type: multipart/mixed; boundary="sep"\r\n\r\n'
      + '--sep\r\n\r\nNoTrailingNewline\r\n'
      + '--sep\r\n\r\nOneTrailingNewline\r\n\r\n'
      + '--sep--\r\n',
      'utf8',
    );

    const parsed = parseMime(raw);
    expect(parsed.part('1').toString('utf8')).toBe('NoTrailingNewline');
    expect(parsed.part('2').toString('utf8')).toBe('OneTrailingNewline\r\n');
    expect(parsed.structure.childNodes[0].size).toBe('NoTrailingNewline'.length);
    expect(parsed.structure.childNodes[0].lineCount).toBe(0);
    expect(parsed.structure.childNodes[1].size).toBe('OneTrailingNewline\r\n'.length);
    expect(parsed.structure.childNodes[1].lineCount).toBe(1);
  });

  it('returns undefined for unknown, invalid, or prototype keys', () => {
    const raw = Buffer.from('Content-Type: text/plain\r\n\r\nHello', 'utf8');
    const parsed = parseMime(raw);
    expect(parsed.part('2')).toBeUndefined();
    expect(parsed.part('1.1')).toBeUndefined();
    expect(parsed.part('1.header')).toBeUndefined();
    expect(parsed.part('1.text')).toBeUndefined();
    expect(parsed.part('')).toBeUndefined();
    expect(parsed.part('__proto__')).toBeUndefined();
    expect(parsed.part('constructor')).toBeUndefined();
    expect(parsed.part('toString')).toBeUndefined();
    expect(parsed.part(null)).toBeUndefined();
  });
});

describe('malformed mail tolerance', () => {
  it('handles empty message without throwing', () => {
    const raw = Buffer.alloc(0);
    const parsed = parseMime(raw);
    expect(parsed.headers.length).toBe(0);
    expect(parsed.structure).toEqual({
      type: 'text/plain',
      encoding: '7bit',
      size: 0,
      lineCount: 0,
    });
    expect(parsed.part('1').length).toBe(0);
    expect(parsed.part('text').length).toBe(0);
    expect(parsed.part('header').length).toBe(0);
    assertSubarrayView(parsed.headers, raw);
    assertSubarrayView(parsed.part('1'), raw);
  });

  it('tolerates missing closing boundary and LF-only line endings', () => {
    const raw = Buffer.from(
      'Content-Type: multipart/mixed; boundary=lfbound\n\n'
      + 'Preamble text ignored\n'
      + '--lfbound\n'
      + 'Content-Type: text/plain\n\n'
      + 'First part\n'
      + '--lfbound\n'
      + 'Content-Type: text/html\n\n'
      + '<p>Second without closer</p>',
      'utf8',
    );

    const parsed = parseMime(raw);
    expect(parsed.structure.type).toBe('multipart/mixed');
    expect(parsed.structure.childNodes).toHaveLength(2);
    expect(parsed.part('1').toString('utf8')).toBe('First part');
    expect(parsed.part('2').toString('utf8')).toBe('<p>Second without closer</p>');
  });

  it('tolerates no blank line after headers', () => {
    const raw = Buffer.from('From: a@example.test\r\nSubject: Header only\r\nContent-Type: text/html\r\n', 'utf8');
    const parsed = parseMime(raw);
    expect(parsed.headers.equals(raw)).toBe(true);
    expect(parsed.structure).toEqual({
      type: 'text/html',
      encoding: '7bit',
      size: 0,
      lineCount: 0,
    });
    expect(parsed.part('1').length).toBe(0);
  });

  it('treats missing, empty, or unmatched boundary as a single text/plain part', () => {
    const cases = [
      'Content-Type: multipart/mixed\r\n\r\nFallback body 1',
      'Content-Type: multipart/mixed; boundary=""\r\n\r\nFallback body 2',
      'Content-Type: multipart/mixed; boundary="   "\r\n\r\nFallback body 3',
      'Content-Type: multipart/mixed; boundary="never-appears"\r\n\r\nFallback body 4',
    ];
    for (let i = 0; i < cases.length; i++) {
      const raw = Buffer.from(cases[i], 'utf8');
      const parsed = parseMime(raw);
      expect(parsed.structure.type).toBe('text/plain');
      expect(parsed.structure.childNodes).toBeUndefined();
      expect(parsed.part('1').toString('utf8')).toBe(`Fallback body ${i + 1}`);
    }
  });

  it('handles boundaries with trailing spaces, preamble, and epilogue', () => {
    const raw = Buffer.from(
      'Content-Type: multipart/mixed; boundary="mybound  "\r\n\r\n'
      + 'This is preamble.\r\n'
      + '--mybound   \t\r\n'
      + 'Content-Type: text/plain\r\n\r\n'
      + 'Hello\r\n'
      + '--mybound--   \r\n'
      + 'This is epilogue and must not be a part.\r\n',
      'utf8',
    );
    const parsed = parseMime(raw);
    expect(parsed.structure.childNodes).toHaveLength(1);
    expect(parsed.part('1').toString('utf8')).toBe('Hello');
  });

  it('handles quoted, unquoted, folded parameters, nested comments, and duplicate headers', () => {
    const raw = Buffer.from(
      'Content-Type: (outer (nested) comment) text / plain ;\r\n'
      + ' (param comment) charset = utf-8 (trailing);\r\n'
      + ' name="quoted \\"file\\" (keep parens)\r\n name.txt"\r\n'
      + 'Content-Type: application/octet-stream\r\n'
      + 'Content-Transfer-Encoding: QUOTED-PRINTABLE (qp comment)\r\n'
      + 'Content-Transfer-Encoding: base64\r\n'
      + 'Content-Disposition: attachment (disp);\r\n'
      + ' filename=unquoted_file.txt; size=42\r\n'
      + 'Content-Language: en (English)\r\n'
      + 'Content-Language: de\r\n\r\n'
      + 'Hello=20world',
      'utf8',
    );

    const parsed = parseMime(raw);
    expect(parsed.structure.type).toBe('text/plain');
    expect(parsed.structure.parameters).toEqual({
      charset: 'utf-8',
      name: 'quoted "file" (keep parens) name.txt',
    });
    expect(parsed.structure.encoding).toBe('quoted-printable');
    expect(parsed.structure.disposition).toBe('attachment');
    expect(parsed.structure.dispositionParameters).toEqual({
      filename: 'unquoted_file.txt',
      size: '42',
    });
    expect(parsed.structure.language).toEqual(['en', 'de']);
  });

  it('defaults missing Content-Type to text/plain, and to message/rfc822 inside multipart/digest', () => {
    const plain = parseMime(Buffer.from('From: a@b\r\n\r\nPlain text', 'utf8'));
    expect(plain.structure.type).toBe('text/plain');

    const digestRaw = Buffer.from(
      'Content-Type: multipart/digest; boundary="dig"\r\n\r\n'
      + '--dig\r\n\r\n'
      + 'From: first@example.test\r\n'
      + 'Subject: First digest item\r\n\r\n'
      + 'Body one\r\n'
      + '--dig\r\n\r\n'
      + 'From: second@example.test\r\n'
      + 'Subject: Second digest item\r\n\r\n'
      + 'Body two\r\n'
      + '--dig--\r\n',
      'utf8',
    );
    const digest = parseMime(digestRaw);
    expect(digest.structure.type).toBe('multipart/digest');
    expect(digest.structure.childNodes).toHaveLength(2);
    expect(digest.structure.childNodes[0].type).toBe('message/rfc822');
    expect(digest.structure.childNodes[0].envelope.subject).toBe('First digest item');
    // Inside the digested message/rfc822, missing Content-Type defaults back to text/plain.
    expect(digest.structure.childNodes[0].childNodes[0].type).toBe('text/plain');
    expect(digest.part('1.text').toString('utf8')).toBe('Body one');
    expect(digest.structure.childNodes[1].type).toBe('message/rfc822');
    expect(digest.part('2.text').toString('utf8')).toBe('Body two');
  });
});

describe('safety caps and performance', () => {
  it('caps nesting depth at 100 without throwing', () => {
    let body = 'Content-Type: text/plain\r\n\r\nDeep leaf';
    for (let i = 149; i >= 0; i--) {
      const b = `depth-${i}`;
      body = `Content-Type: multipart/mixed; boundary="${b}"\r\n\r\n--${b}\r\n${body}\r\n--${b}--\r\n`;
    }
    const raw = Buffer.from(body, 'utf8');
    const parsed = parseMime(raw);

    let depth = 0;
    let node = parsed.structure;
    while (node.childNodes?.length) {
      depth++;
      node = node.childNodes[0];
    }
    expect(depth).toBe(100);
  });

  it('caps nested message/rfc822 depth at 100 without throwing', () => {
    let body = 'Content-Type: text/plain\r\n\r\nLeaf';
    for (let i = 0; i < 140; i++) {
      body = `Content-Type: message/rfc822\r\nSubject: L${i}\r\n\r\n${body}`;
    }
    const parsed = parseMime(Buffer.from(body, 'utf8'));
    let depth = 0;
    let node = parsed.structure;
    while (node.childNodes?.length) {
      depth++;
      node = node.childNodes[0];
    }
    expect(depth).toBe(100);
  });

  it('caps total part count at 2000 without throwing', () => {
    const chunks = ['Content-Type: multipart/mixed; boundary="many"\r\n\r\n'];
    for (let i = 0; i < 3000; i++) {
      chunks.push(`--many\r\nContent-Type: text/plain\r\n\r\np${i}\r\n`);
    }
    chunks.push('--many--\r\n');
    const raw = Buffer.from(chunks.join(''), 'utf8');
    const parsed = parseMime(raw);

    expect(parsed.structure.childNodes.length).toBeLessThanOrEqual(2000);
    expect(parsed.structure.childNodes.length).toBe(1999);
    expect(parsed.part('1').toString('utf8')).toBe('p0');
    expect(parsed.part('1999').toString('utf8')).toBe('p1998');
    expect(parsed.part('2000')).toBeUndefined();
  });

  it('parses a 20 MB message well under 1 second with zero-copy views', () => {
    const payload = Buffer.alloc(20 * 1024 * 1024, 0x41); // 20 MB of 'A'
    const head = Buffer.from(
      'From: a@example.test\r\n'
      + 'Subject: Big file\r\n'
      + 'Content-Type: multipart/mixed; boundary="big-bound"\r\n\r\n'
      + '--big-bound\r\n'
      + 'Content-Type: text/plain; charset=utf-8\r\n\r\n'
      + 'Here is a large attachment.\r\n'
      + '--big-bound\r\n'
      + 'Content-Type: application/octet-stream; name="big.bin"\r\n'
      + 'Content-Transfer-Encoding: base64\r\n'
      + 'Content-Disposition: attachment; filename="big.bin"\r\n\r\n',
      'utf8',
    );
    const tail = Buffer.from('\r\n--big-bound--\r\n', 'utf8');
    const raw = Buffer.concat([head, payload, tail]);

    const t0 = performance.now();
    const parsed = parseMime(raw);
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(1000);
    expect(parsed.structure.childNodes[1].size).toBe(payload.length);
    const p2 = parsed.part('2');
    expect(p2.length).toBe(payload.length);
    assertSubarrayView(p2, raw);
  });

  it('handles 100k short lines starting with "--" in linear time', () => {
    const lines = '--outer-not-a-boundary\r\n'.repeat(100_000);
    const raw = Buffer.from(
      'Content-Type: multipart/mixed; boundary="outer"\r\n\r\n'
      + '--outer\r\n'
      + 'Content-Type: text/plain\r\n\r\n'
      + `${lines}`
      + '--outer\r\n'
      + 'Content-Type: text/plain\r\n\r\n'
      + 'tail\r\n'
      + '--outer--\r\n',
      'utf8',
    );

    const t0 = performance.now();
    const parsed = parseMime(raw);
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(1000);
    expect(parsed.structure.childNodes).toHaveLength(2);
    expect(parsed.structure.childNodes[0].lineCount).toBe(99_999);
    expect(parsed.part('2').toString('utf8')).toBe('tail');
    assertSubarrayView(parsed.part('1'), raw);
  });
});
