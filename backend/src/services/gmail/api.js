import { randomBytes } from 'node:crypto';

// Google's limit is 6,000 quota units a minute per user and project. The bucket stays under it with
// room for another app of the same project reading the same mailbox: in any minute at most
// BURST + 60 * PER_SECOND units go out.
const PER_SECOND = 80;
const BURST = 800;
// Background work (first load, refreshes of a whole label) leaves this much for a click.
const RESERVE = 260;

const TIMEOUT_MS = 30_000;
const MAX_TRIES = 6;
const MAX_TRIES_INTERACTIVE = 4;

const base = () => (process.env.GMAIL_API_BASE || 'https://gmail.googleapis.com').replace(/\/$/, '');

// Units each call costs: developers.google.com/workspace/gmail/api/reference/quota
export const COST = {
  profile: 1, labels: 1, history: 2, list: 5, labelWrite: 5, draftsList: 5, draftWrite: 10,
  getLight: 20, getFull: 60, insert: 25, batchModify: 50, send: 100,
};

export class QuotaBucket {
  constructor({ perSecond = PER_SECOND, burst = BURST, reserve = RESERVE, now = Date.now } = {}) {
    Object.assign(this, { perSecond, burst, reserve, now });
    this.tokens = burst;
    this.at = now();
    this.pausedUntil = 0;
    this.queues = [[], []]; // interactive, background
    this.timer = null;
  }

  take(units, { background = false } = {}) {
    return new Promise((resolve) => {
      this.queues[background ? 1 : 0].push({ units, resolve });
      this.pump();
    });
  }

  // Google said no: nobody sends until the wait is over.
  pause(ms) {
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + ms);
    this.pump();
  }

  pump() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const now = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.perSecond);
    this.at = now;
    let wait = this.pausedUntil - now;
    if (wait <= 0) {
      wait = 0;
      for (const [index, queue] of this.queues.entries()) {
        const keep = index === 1 ? this.reserve : 0;
        while (queue.length && this.tokens >= queue[0].units + keep) {
          const next = queue.shift();
          this.tokens -= next.units;
          next.resolve();
        }
        if (queue.length) {
          wait = ((queue[0].units + keep - this.tokens) / this.perSecond) * 1000;
          break; // a waiting click goes before any background call
        }
      }
    }
    if (this.queues.some((queue) => queue.length)) {
      this.timer = setTimeout(() => { this.timer = null; this.pump(); }, Math.max(20, Math.ceil(wait)));
    }
  }
}

// Errors carry the fields extractImapError and isAuthFailure read, so the callers written for an
// IMAP server treat a refused sign-in, a missing label and a rate limit the way they always have.
export function gmailError(message, { code, status, reason, cause } = {}) {
  const err = new Error(message, cause ? { cause } : undefined);
  if (code) err.serverResponseCode = code;
  if (code === 'AUTHENTICATIONFAILED' || code === 'AUTHORIZATIONFAILED') err.authenticationFailed = true;
  if (code === 'NONEXISTENT') err.mailboxMissing = true;
  if (status) err.status = status;
  if (reason) err.reason = reason;
  return err;
}

const RATE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded', 'dailyLimitExceeded']);

function describe(status, body) {
  const error = body?.error;
  const reason = error?.errors?.[0]?.reason || error?.details?.find((d) => d.reason)?.reason || error?.status || '';
  return { status, reason, message: typeof error?.message === 'string' ? error.message : `Gmail answered ${status}` };
}

const isRateLimited = ({ status, reason }) =>
  status === 429 || (status === 403 && (RATE_REASONS.has(reason) || reason === 'RATE_LIMIT_EXCEEDED'));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One Google user's calls. `token(force)` resolves an access token; with force it gets a new one.
export class GmailApi {
  constructor({ token, bucket = new QuotaBucket(), backoffMs = 1000 }) {
    this.token = token;
    this.bucket = bucket;
    this.backoffMs = backoffMs;
  }

  get(path, query, options) { return this.request('GET', path, { query, ...options }); }
  post(path, json, options) { return this.request('POST', path, { json, ...options }); }

  // `once` marks a call that must not be repeated when its outcome is unknown (a send, a new draft):
  // after a lost connection or a 5xx it fails with `uncertain` set instead of trying again.
  // `tries: 1` leaves every retry, even after a refusal, to the caller; `sameToken` goes out at once
  // with the token that last worked.
  async request(method, path, { query, json, body, headers, cost = 5, background = false, once = false,
    timeoutMs = TIMEOUT_MS, upload = false, sameToken = false,
    tries = background ? MAX_TRIES : MAX_TRIES_INTERACTIVE } = {}) {
    const url = new URL(`${base()}${upload ? '/upload' : ''}/gmail/v1/users/me/${path}`);
    for (const [name, value] of Object.entries(query || {})) {
      if (value == null) continue;
      for (const one of [].concat(value)) url.searchParams.append(name, String(one));
    }
    let force = false;
    for (let attempt = 1; ; attempt++) {
      if (cost) await this.bucket.take(cost, { background });
      const token = (sameToken && this.lastToken) || await this.token(force);
      let res;
      let text;
      try {
        res = await fetch(url, {
          method,
          headers: { authorization: `Bearer ${token}`, ...(json ? { 'content-type': 'application/json' } : {}), ...headers },
          body: json ? JSON.stringify(json) : body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        text = await res.text();
      } catch (cause) {
        const uncertain = once;
        if (!uncertain && attempt < tries) { await sleep(this.wait(attempt)); continue; }
        const timedOut = cause?.name === 'TimeoutError';
        const err = gmailError(timedOut ? 'Gmail did not answer in time' : 'Could not reach Gmail', { cause });
        err.code = timedOut ? 'ETIMEDOUT' : 'ECONNECTION';
        err.uncertain = uncertain;
        throw err;
      }
      let parsed = null;
      if (text) { try { parsed = JSON.parse(text); } catch { /* an error page, or an empty 204 */ } }
      if (res.ok) {
        this.lastToken = token;
        // An answer cut short must never read as "nothing here": that would empty a folder.
        if (method !== 'GET' || (parsed && typeof parsed === 'object')) return parsed ?? {};
        if (attempt < tries) { await sleep(this.wait(attempt)); continue; }
        throw gmailError('Gmail sent an answer that could not be read');
      }

      const problem = describe(res.status, parsed);
      if (res.status === 401) {
        if (!force && tries > 1) { force = true; continue; }
        throw gmailError('Authentication failed: Google no longer accepts this sign-in', { code: 'AUTHENTICATIONFAILED', status: 401 });
      }
      if (isRateLimited(problem)) {
        const wait = Math.max(this.wait(attempt), Number(res.headers.get('retry-after')) * 1000 || 0);
        this.bucket.pause(wait);
        if (attempt < tries) continue; // refused before it ran, so also safe for a send
        throw gmailError('Gmail rate limit reached, try again shortly', { code: 'LIMIT', status: res.status, reason: problem.reason });
      }
      if (res.status >= 500 && !once && attempt < tries) { await sleep(this.wait(attempt)); continue; }
      if (res.status === 403 && /insufficient|SCOPE/i.test(problem.reason)) {
        throw gmailError('Google did not give permission for this. Sign in to Google again.',
          { code: path === 'profile' ? 'AUTHORIZATIONFAILED' : undefined, status: 403, reason: problem.reason });
      }
      const err = gmailError(problem.message, { status: res.status, reason: problem.reason });
      err.uncertain = once && res.status >= 500;
      throw err;
    }
  }

  wait(attempt) {
    return Math.round(this.backoffMs * 2 ** (attempt - 1) * (1 + Math.random() / 2));
  }

  // A message as it is, with its JSON metadata beside it, up to 35 MB.
  upload(path, metadata, raw, options) {
    const boundary = `mailflow_${randomBytes(12).toString('hex')}`;
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`),
      raw,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return this.request('POST', path, {
      upload: true, query: { uploadType: 'multipart' }, body,
      headers: { 'content-type': `multipart/related; boundary=${boundary}` },
      timeoutMs: 120_000, once: true, ...options,
    });
  }

  async *pages(path, query, key, options) {
    let pageToken;
    do {
      const page = await this.get(path, { ...query, pageToken }, options);
      yield { items: page[key] || [], page };
      pageToken = page.nextPageToken;
    } while (pageToken);
  }

  async listIds(query, options) {
    const ids = [];
    for await (const { items } of this.pages('messages', { maxResults: 500, ...query }, 'messages', { cost: COST.list, ...options })) {
      for (const item of items) ids.push(item.id);
      if (options?.max && ids.length >= options.max) return ids.slice(0, options.max);
    }
    return ids;
  }
}
