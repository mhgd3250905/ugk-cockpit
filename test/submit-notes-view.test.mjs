import assert from 'node:assert/strict';
import test from 'node:test';
import { renderSafeTextWithLinks, buildNoteStatusRequest, requireNoteStatusReceipt, noteActionError } from '../web/src/submit-notes-view.mjs';
import { SUBMIT_MESSAGE, noteStatusLabel } from '../web/src/delivery-view.mjs';

test('UI retry preserves the exact original payload after polling or draft edits', () => {
  const original = buildNoteStatusRequest({ revision: 2 }, 'handled', undefined);
  assert.equal(Object.hasOwn(original, 'handlingNote'), false);
  assert.equal(buildNoteStatusRequest({ revision: 99 }, 'archived', 'new draft', original), original);
  assert.equal(original.expectedRevision, 2);
  assert.equal(original.status, 'handled');
  assert.equal(buildNoteStatusRequest({ revision: 2 }, 'handled', '').handlingNote, '');
});

test('UI malformed or uncertain responses do not become success or claim no write', () => {
  for (const result of [undefined, {}, { ok: true }, { ok: false }, { ok: true, note: { noteId: 'other', revision: 2 } }]) {
    assert.throws(() => requireNoteStatusReceipt(result, 'note'), { code: 'SERVICE_UNAVAILABLE' });
  }
  assert.equal(requireNoteStatusReceipt({ ok: true, note: { noteId: 'note', revision: 2 } }, 'note').revision, 2);
  const uncertain = noteActionError(new SyntaxError('Truncated JSON'), 'handled');
  assert.equal(uncertain.retryable, true);
  assert.doesNotMatch(uncertain.impact, /未被修改|没有更新/);
  const conflict = noteActionError({ code: 'NOTE_REVISION_CONFLICT' }, 'handled');
  assert.equal(conflict.retryable, false);
  assert.match(conflict.required_action, /核对最新状态/);
});

test('SUBMIT_MESSAGE reflects publishing work note without assuming task finished or mandatory preflight', () => {
  assert.match(SUBMIT_MESSAGE, /\$cockpit-submit/);
  assert.match(SUBMIT_MESSAGE, /工作说明/);
  assert.match(SUBMIT_MESSAGE, /不需要假设任务已完成|不假设任务已完成/);
  assert.match(SUBMIT_MESSAGE, /不默认执行保存、上传或预检|不默认/);
  assert.doesNotMatch(SUBMIT_MESSAGE, /本次分支任务已完成/);
  assert.doesNotMatch(SUBMIT_MESSAGE, /先通过 MCP 核对平台项目.*最新 main 的合并关系，再保存并上传/);
});

test('noteStatusLabel maps statuses to project owner friendly Chinese terms', () => {
  assert.equal(noteStatusLabel('pending'), '待处理');
  assert.equal(noteStatusLabel('handled'), '已处理');
  assert.equal(noteStatusLabel('archived'), '已归档');
  assert.equal(noteStatusLabel('unknown'), 'unknown');
});

test('renderSafeTextWithLinks only turns http and https into links, keeping all else as plain text', () => {
  const textWithLinks = '请参阅 https://github.com/example/pr/123 以及 http://localhost:8080/report ，不要执行 javascript:alert(1) 或 file:///etc/passwd';
  const nodes = renderSafeTextWithLinks(textWithLinks);
  assert.ok(Array.isArray(nodes));

  // Find link nodes
  const links = nodes.filter((n) => n && typeof n === 'object' && n.type === 'a');
  assert.equal(links.length, 2);
  assert.equal(links[0].props.href, 'https://github.com/example/pr/123');
  assert.equal(links[0].props.target, '_blank');
  assert.equal(links[0].props.rel, 'noopener noreferrer');
  assert.equal(links[1].props.href, 'http://localhost:8080/report');

  // Ensure javascript: and file:/// were NOT turned into links
  const dangerousLinks = nodes.filter(
    (n) => n && typeof n === 'object' && n.type === 'a' && !/^https?:\/\//.test(n.props.href)
  );
  assert.equal(dangerousLinks.length, 0);

  // Pure text without links returns single text string
  const plain = renderSafeTextWithLinks('普通文本内容无任何超链接');
  assert.deepEqual(plain, ['普通文本内容无任何超链接']);

  // Non-string input returns null
  assert.equal(renderSafeTextWithLinks(null), null);
  assert.equal(renderSafeTextWithLinks(undefined), null);
});
