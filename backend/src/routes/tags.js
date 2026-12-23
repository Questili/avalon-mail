// Tags API: a user's tag definitions, the tags on messages, and setting a tag by hand.
import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { imapManager } from '../index.js';
import {
  listDefinitions, createDefinition, updateDefinition, deleteDefinition, setManualTag, copiesOfMessage,
} from '../services/tags/store.js';
import { isReservedLabel, labelsForMessages, listLabels, setLabel } from '../services/tags/labels.js';
import { findOwnedMessages } from '../services/ownership.js';

const router = Router();
router.use(requireAuth);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const bad = (res, error) => res.status(400).json({ error });
// Tell the user's other open tabs that the definitions changed (names, colors, which tags exist).
const definitionsChanged = (req) => imapManager.broadcast({ type: 'tag_definitions_updated' }, req.session.userId);
const TAKEN = 'A tag with this name already exists';

// Returns an error string, or null when `body` is a valid (partial) definition.
function validateDefinition(body, { partial }) {
  if ('name' in body ? !(typeof body.name === 'string' && body.name.trim() && body.name.trim().length <= 80) : !partial) return 'name is invalid';
  if ('color' in body && !(typeof body.color === 'string' && COLOR.test(body.color))) return 'color must be #rrggbb';
  return null;
}

router.get('/definitions', async (req, res) => {
  res.json(await listDefinitions(req.session.userId));
});

router.post('/definitions', async (req, res) => {
  const body = req.body ?? {};
  const err = validateDefinition(body, { partial: false });
  if (err) return bad(res, err);
  const created = await createDefinition(req.session.userId, { name: body.name.trim(), color: body.color });
  if (!created) return res.status(409).json({ error: TAKEN });
  definitionsChanged(req);
  res.status(201).json(created);
});

router.patch('/definitions/:id', async (req, res) => {
  if (!UUID.test(req.params.id)) return bad(res, 'Invalid id');
  const body = req.body ?? {};
  const err = validateDefinition(body, { partial: true });
  if (err) return bad(res, err);
  const patch = {};
  if ('name' in body) patch.name = body.name.trim();
  if ('color' in body) patch.color = body.color;
  const updated = await updateDefinition(req.session.userId, req.params.id, patch);
  if (updated === 'duplicate') return res.status(409).json({ error: TAKEN });
  if (!updated) return res.status(404).json({ error: 'Tag not found' });
  definitionsChanged(req);
  res.json(updated);
});

router.delete('/definitions/:id', async (req, res) => {
  if (!UUID.test(req.params.id)) return bad(res, 'Invalid id');
  if (!(await deleteDefinition(req.session.userId, req.params.id))) return res.status(404).json({ error: 'Tag not found' });
  definitionsChanged(req);
  res.json({ ok: true });
});

// Tags on a batch of messages (up to 200), as { messageId: [tag, ...] }.
router.get('/messages', async (req, res) => {
  const ids = String(req.query.ids || '').split(',').filter(Boolean);
  if (ids.length > 200 || ids.some((id) => !UUID.test(id))) return bad(res, 'ids must be up to 200 message ids');
  res.json(await labelsForMessages(req.session.userId, ids));
});

// Every label the user can put on mail: this app's own and Gmail's.
router.get('/labels', async (req, res) => {
  res.json(await listLabels(req.session.userId));
});

// Put one label on up to 200 messages (applied: true), or take it off, whatever inbox each is in.
router.put('/labels', async (req, res) => {
  const { ids, applied } = req.body ?? {};
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!Array.isArray(ids) || !ids.length || ids.length > 200 || ids.some((id) => !UUID.test(id))) return bad(res, 'ids must be up to 200 message ids');
  if (typeof applied !== 'boolean') return bad(res, 'applied (boolean) is required');
  // eslint-disable-next-line no-control-regex -- control characters are not allowed in a folder name
  if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) return bad(res, 'name is invalid');
  if (isReservedLabel(name)) return bad(res, `"${name}" is a mailbox name, so it cannot be a label`);

  const { userId } = req.session;
  const messages = await findOwnedMessages(userId, ids, { columns: 'm.id, m.account_id, m.uid, m.folder, m.message_id', live: true });
  if (!messages.length) return res.status(404).json({ error: 'Message not found' });
  const { messageIds, folders, created, failed } = await setLabel(imapManager, userId, messages, name, applied);
  if (messageIds.length) imapManager.broadcast({ type: 'tags_updated', messageIds }, userId);
  for (const { accountId, folder } of folders) imapManager.broadcast({ type: 'folder_updated', folder, accountId }, userId);
  for (const accountId of created) imapManager.broadcast({ type: 'folders_synced', accountId }, userId);
  if (applied) definitionsChanged(req);
  if (failed) return res.status(502).json({ error: failed === messages.length ? 'Could not change the label' : `Could not change the label on ${failed} of ${messages.length} emails` });
  res.json({ ok: true });
});

// Add (applied: true) or remove (applied: false) a tag on one message, by hand.
router.put('/messages/:id/tags/:tagId', async (req, res) => {
  if (!UUID.test(req.params.id) || !UUID.test(req.params.tagId)) return bad(res, 'Invalid id');
  if (typeof req.body?.applied !== 'boolean') return bad(res, 'applied (boolean) is required');
  if (!(await setManualTag(req.session.userId, req.params.id, req.params.tagId, req.body.applied))) {
    return res.status(404).json({ error: 'Message or tag not found' });
  }
  // Tags are per email, so every copy of it (another folder, All Inboxes) changed too.
  const messageIds = await copiesOfMessage(req.session.userId, req.params.id);
  imapManager.broadcast({ type: 'tags_updated', messageIds: messageIds.length ? messageIds : [req.params.id] }, req.session.userId);
  res.json({ ok: true });
});

export default router;
