import nodemailer from 'nodemailer';
import { COST } from './api.js';
import { gmailAccount } from './account.js';
import { OWN_ID_HEADER } from './client.js';
import { headerValue } from './message.js';

// Sends through users.messages.send in place of SMTP, with nodemailer's sendMail contract as far as
// this app relies on it.

const MAX_BYTES = 35 * 1024 * 1024; // messages.send, maxSize in Google's API description

const sendError = (message, fields, cause) => Object.assign(new Error(message, cause ? { cause } : undefined), fields);

async function render(mailOptions) {
  // This transport keeps the Bcc line. Gmail delivers to the addresses in the headers and takes
  // that line out itself.
  const composer = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' });
  const info = await composer.sendMail(mailOptions);
  return { raw: info.message, envelope: info.envelope, messageId: info.messageId };
}

export function createGmailTransport(row, deps) {
  const shared = gmailAccount(row, deps);
  const read = async (id) => {
    const { payload } = await shared.api.get(`messages/${id}`, { format: 'metadata', metadataHeaders: ['Message-ID'] }, { cost: COST.getLight });
    return headerValue(payload?.headers, 'message-id');
  };

  return {
    async verify() { await shared.api.get('profile', undefined, { cost: COST.profile }); return true; },
    close() {},
    async sendMail(mailOptions) {
      const { envelope: fixed, ...message } = mailOptions;
      const own = message.messageId;
      const { raw, envelope, messageId } = await render({
        ...message,
        ...(own ? { headers: withHeader(message.headers, OWN_ID_HEADER, own) } : {}),
      });
      const recipients = [...new Set(envelope.to)];
      // The API has no envelope of its own. Sending to people other than the headers name would
      // reach the wrong ones, so it is refused instead.
      const asked = fixed?.to && [...new Set([].concat(fixed.to).map((to) => String(to?.address || to).toLowerCase()))].sort();
      if (asked && asked.join() !== recipients.map((to) => to.toLowerCase()).sort().join()) {
        throw sendError('Gmail can only send to the addresses in the message', { code: 'EENVELOPE' });
      }
      if (!recipients.length) throw sendError('No recipients defined', { code: 'EENVELOPE' });
      if (raw.length > MAX_BYTES) throw sendError('This message is too large for Gmail (35 MB at most)', { code: 'EMESSAGE', responseCode: 552 });

      let sent;
      try {
        const threadId = await shared.threadOf(message.inReplyTo);
        const send = (metadata) => shared.api.upload('messages/send', metadata, raw, { cost: COST.send });
        try { sent = await send(threadId ? { threadId } : {}); }
        catch (err) {
          // The conversation is gone: Gmail refused the request, so nothing was sent yet.
          if (!threadId || ![400, 404].includes(err.status)) throw err;
          sent = await send({});
        }
      } catch (err) {
        throw asSmtpError(err);
      }
      shared.syncedAt = 0;
      // The message is out. Nothing after this may turn that into a failure.
      const gmailMessageId = await read(sent.id).catch(() => null);
      return { messageId: gmailMessageId || messageId, gmailMessageId, accepted: recipients, rejected: [], envelope, response: `250 ${sent.id}` };
    },
  };
}

function withHeader(headers, name, value) {
  if (Array.isArray(headers)) return [...headers, { key: name, value }];
  return { ...headers, [name]: value };
}

// The callers decide from an SMTP error whether to retry, give up, or say the outcome is unknown.
function asSmtpError(err) {
  if (err.authenticationFailed || err.status === 401) return sendError(err.message, { code: 'EAUTH', responseCode: 535, smtpStage: BEFORE }, err);
  if (err.uncertain) return sendError(err.message, { code: err.code || 'ECONNECTION', command: 'DATA', smtpStage: { mailFromSent: true, bodyStarted: true } }, err);
  if (err.status === 429 || err.serverResponseCode === 'LIMIT') return sendError(err.message, { code: 'EMESSAGE', responseCode: 450, smtpStage: BEFORE }, err);
  if (err.status >= 400 && err.status < 500) return sendError(err.message, { code: 'EMESSAGE', responseCode: 550, smtpStage: BEFORE }, err);
  return sendError(err.message, { code: err.code || 'ECONNECTION', command: 'CONN', smtpStage: BEFORE }, err);
}
const BEFORE = { mailFromSent: false, bodyStarted: false };
