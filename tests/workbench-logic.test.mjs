import test from 'node:test';
import assert from 'node:assert/strict';
import { allowedRoleKeysFor, collectPins, incompatiblePinKeys, roleForStage, activeRoleKeys, roleDisplay,
  workflowExplainText, roleAvailability, CUSTOM_MODEL_VALUE, modelSelectValueFor, resolveModelSelection,
  isStaleModelResponse, isDeleteConfirmed, transferLineHidden, isReplyStatus, isMidrunStatus, composerModeFor, isAlertableMessage,
  newAlertableMessages, messagesForRun, hasResultMessage, messageRoleLabel, messageKindLabel,
  titleWithBadge } from '../app/workbench-logic.mjs';

test('isDeleteConfirmed: only an explicit "yes" return value confirms deletion', () => {
  assert.equal(isDeleteConfirmed('yes'), true);
  assert.equal(isDeleteConfirmed('no'), false);
  assert.equal(isDeleteConfirmed(''), false); // Escape / native cancel leaves returnValue unset
  assert.equal(isDeleteConfirmed(undefined), false);
  assert.equal(isDeleteConfirmed('Yes'), false); // exact match only, no case coercion
});

test('transferLineHidden: stays in sync with mock across repeated refreshes, never hides independently of it', () => {
  // Regression for the external-transfer checkbox being permanently hidden:
  // a 5s health-poll tick used to force the row hidden regardless of mock.
  // Every refresh path (first load, health poll, reconnect, chat switch) must
  // call this same function, so simulating many repeated calls with mock off
  // must never flip to hidden on its own.
  let mockChecked = false;
  for (let tick = 0; tick < 20; tick++) assert.equal(transferLineHidden(mockChecked), false);
  mockChecked = true;
  for (let tick = 0; tick < 20; tick++) assert.equal(transferLineHidden(mockChecked), true);
  mockChecked = false;
  assert.equal(transferLineHidden(mockChecked), false);
});

test('allowedRoleKeysFor: auto allows every pin slot, explicit workflows restrict to their own roles plus an optional reviewer', () => {
  assert.deepEqual([...allowedRoleKeysFor('auto')].sort(), ['builder', 'head', 'reviewer', 'workerA', 'workerB']);
  assert.deepEqual([...allowedRoleKeysFor('solo')].sort(), ['head']);
  assert.deepEqual([...allowedRoleKeysFor('review')].sort(), ['builder', 'head', 'reviewer']);
  assert.deepEqual([...allowedRoleKeysFor('collaborate')].sort(), ['head', 'reviewer', 'workerA', 'workerB']);
  assert.deepEqual([...allowedRoleKeysFor('split')].sort(), ['head', 'reviewer', 'workerA', 'workerB']);
});

test('collectPins: never silently drops a nonempty pin, even when the workflow cannot use it', () => {
  const inputs = { head: { provider: 'codex', model: '', effort: '' },
    builder: { provider: 'claude', model: ' opus ', effort: 'high' },
    workerA: { provider: 'claude', model: '', effort: '' },
    workerB: { provider: '', model: '', effort: '' },
    reviewer: { provider: '', model: '', effort: 'low' } };
  assert.deepEqual(collectPins('review', inputs), {
    head: { provider: 'codex' }, builder: { provider: 'claude', model: 'opus', effort: 'high' },
    workerA: { provider: 'claude' }, reviewer: { effort: 'low' } });
  // workerA is not usable in solo either, but it still must be collected: the
  // server rejects it with a clear error instead of the UI silently dropping it.
  assert.deepEqual(collectPins('solo', inputs),
    { head: { provider: 'codex' }, builder: { provider: 'claude', model: 'opus', effort: 'high' },
      workerA: { provider: 'claude' }, reviewer: { effort: 'low' } });
});

test('incompatiblePinKeys: flags only pinned roles (with a provider) the workflow cannot use', () => {
  const inputs = { head: { provider: 'codex' }, builder: { provider: 'claude' },
    workerA: { provider: 'claude' }, workerB: {}, reviewer: { effort: 'low' } };
  assert.deepEqual(incompatiblePinKeys('solo', inputs), ['builder', 'workerA']);
  assert.deepEqual(incompatiblePinKeys('review', inputs), ['workerA']);
  // An effort-only value with no provider is not a real pin, so it never conflicts.
  assert.deepEqual(incompatiblePinKeys('solo', { reviewer: { effort: 'low' } }), []);
  assert.deepEqual(incompatiblePinKeys('auto', inputs), []);
});

test('collectPins: leaves pins empty when nothing is pinned, never defaulting to old role selections', () => {
  const blank = Object.fromEntries(['head', 'builder', 'workerA', 'workerB', 'reviewer']
    .map(key => [key, { provider: '', model: '', effort: '' }]));
  assert.deepEqual(collectPins('auto', blank), {});
});

test('roleForStage maps every engine stage key to the correct role node, including ambiguous substrings', () => {
  assert.equal(roleForStage('plan'), 'head');
  assert.equal(roleForStage('round1_head_exec'), 'head');
  assert.equal(roleForStage('round2_merged'), 'head');
  assert.equal(roleForStage('round1_head_final'), 'head');
  assert.equal(roleForStage('round1_final_answer'), 'head');
  assert.equal(roleForStage('round1_builder'), 'builder');
  assert.equal(roleForStage('round1_worker_a'), 'workerA');
  assert.equal(roleForStage('round1_worker_a_revision'), 'workerA');
  assert.equal(roleForStage('round1_worker_b'), 'workerB');
  assert.equal(roleForStage('round1_reviewer'), 'reviewer');
  assert.equal(roleForStage('round1_verify'), null);
  assert.equal(roleForStage(), null);
});

test('activeRoleKeys: resolved roles are authoritative once a plan has run', () => {
  assert.deepEqual(activeRoleKeys({ resolvedRoles: { head: 'codex', workerA: 'claude', workerB: 'antigravity', reviewer: 'claude' } }),
    ['head', 'workerA', 'workerB', 'reviewer']);
});

test('activeRoleKeys: auto preview only shows head plus roles the user actually pinned', () => {
  assert.deepEqual(activeRoleKeys({ workflow: 'auto', pins: {} }), ['head']);
  assert.deepEqual(activeRoleKeys({ workflow: 'auto', pins: { reviewer: { provider: 'claude' } } }), ['head', 'reviewer']);
});

test('activeRoleKeys: explicit workflow preview shows its fixed roles, plus reviewer only if pinned', () => {
  assert.deepEqual(activeRoleKeys({ workflow: 'review', pins: {} }), ['head', 'builder', 'reviewer']);
  assert.deepEqual(activeRoleKeys({ workflow: 'collaborate', pins: {} }), ['head', 'workerA', 'workerB']);
  assert.deepEqual(activeRoleKeys({ workflow: 'collaborate', pins: { reviewer: { provider: 'claude' } } }),
    ['head', 'workerA', 'workerB', 'reviewer']);
});

test('roleDisplay: never mistakes a resolved/suggested role for a user pin, and never renders blank labels', () => {
  assert.deepEqual(roleDisplay('head', { workflow: 'auto', pins: {} }), { provider: 'codex', model: '', effort: '' });
  assert.deepEqual(roleDisplay('builder', { workflow: 'auto', pins: {} }), { provider: null, model: '', effort: '' });
  assert.deepEqual(roleDisplay('builder', { workflow: 'review', pins: { builder: { provider: 'claude', model: 'opus' } } }),
    { provider: 'claude', model: 'opus', effort: '' });
  assert.deepEqual(roleDisplay('reviewer', { resolvedRoles: { reviewer: 'claude' }, resolvedModels: { reviewer: 'opus' }, resolvedEfforts: { reviewer: 'high' } }),
    { provider: 'claude', model: 'opus', effort: 'high' });
});

test('roleAvailability: explicit workflows mark unused/available/active/conflict so the panel can explain every row', () => {
  assert.equal(roleAvailability('builder', 'solo', false), 'unused');
  assert.equal(roleAvailability('builder', 'solo', true), 'conflict');
  assert.equal(roleAvailability('builder', 'review', false), 'available');
  assert.equal(roleAvailability('builder', 'review', true), 'active');
  assert.equal(roleAvailability('reviewer', 'collaborate', false), 'available');
  assert.equal(roleAvailability('workerA', 'split', true), 'active');
});

test('roleAvailability: auto workflow never marks a role unused, since HEAD may still pick a workflow that uses it', () => {
  assert.equal(roleAvailability('builder', 'auto', false), 'auto-available');
  assert.equal(roleAvailability('builder', 'auto', true), 'auto-pinned');
  assert.equal(roleAvailability('head', 'auto', false), 'auto-available');
});

test('modelSelectValueFor: picks the known model, the custom sentinel for an unlisted one, or blank for none', () => {
  assert.equal(modelSelectValueFor(['opus', 'sonnet'], ''), '');
  assert.equal(modelSelectValueFor(['opus', 'sonnet'], 'opus'), 'opus');
  assert.equal(modelSelectValueFor(['opus', 'sonnet'], 'unlisted-model'), CUSTOM_MODEL_VALUE);
  assert.equal(modelSelectValueFor([], 'unlisted-model'), CUSTOM_MODEL_VALUE);
});

test('resolveModelSelection: uses the custom text only when the custom sentinel is selected', () => {
  assert.equal(resolveModelSelection('opus', ''), 'opus');
  assert.equal(resolveModelSelection('', ''), '');
  assert.equal(resolveModelSelection(CUSTOM_MODEL_VALUE, '  my-model  '), 'my-model');
  assert.equal(resolveModelSelection(CUSTOM_MODEL_VALUE, ''), '');
});

test('isStaleModelResponse: flags a model response for a provider the role has since moved away from', () => {
  assert.equal(isStaleModelResponse('claude', 'codex'), true);
  assert.equal(isStaleModelResponse('codex', 'codex'), false);
  assert.equal(isStaleModelResponse('', 'codex'), true);
});

test('isReplyStatus: only awaiting_user/needs_review are reply-mode statuses', () => {
  assert.equal(isReplyStatus('awaiting_user'), true);
  assert.equal(isReplyStatus('needs_review'), true);
  assert.equal(isReplyStatus('completed'), false);
  assert.equal(isReplyStatus('running'), false);
  assert.equal(isReplyStatus(undefined), false);
});

test('isMidrunStatus: only queued/running allow a midrun note', () => {
  assert.equal(isMidrunStatus('queued'), true);
  assert.equal(isMidrunStatus('running'), true);
  assert.equal(isMidrunStatus('awaiting_user'), false);
  assert.equal(isMidrunStatus('completed'), false);
  assert.equal(isMidrunStatus(undefined), false);
});

test('composerModeFor: reply/midrun/new modes are mutually exclusive and cover every status', () => {
  assert.equal(composerModeFor('awaiting_user'), 'reply');
  assert.equal(composerModeFor('needs_review'), 'reply');
  assert.equal(composerModeFor('queued'), 'midrun');
  assert.equal(composerModeFor('running'), 'midrun');
  assert.equal(composerModeFor('completed'), 'new');
  assert.equal(composerModeFor('failed'), 'new');
  assert.equal(composerModeFor(undefined), 'new');
});

test('isAlertableMessage/newAlertableMessages: alert only for issue/decision/result/error, never repeating an id', () => {
  const messages = [
    { id: 'a', kind: 'progress' }, { id: 'b', kind: 'issue' },
    { id: 'c', kind: 'result' }, { id: 'd', kind: 'decision' }, { id: 'e', kind: 'error' } ];
  assert.deepEqual(newAlertableMessages(messages, new Set()).map(m => m.id), ['b', 'c', 'd', 'e']);
  assert.deepEqual(newAlertableMessages(messages, new Set(['b', 'c'])).map(m => m.id), ['d', 'e']);
  assert.equal(isAlertableMessage({ kind: 'progress' }), false);
  assert.equal(isAlertableMessage(null), false);
});

test('messagesForRun: filters to one run and sorts chronologically', () => {
  const messages = [
    { id: '1', runId: 'x', createdAt: '2024-01-02T00:00:00.000Z' },
    { id: '2', runId: 'y', createdAt: '2024-01-01T00:00:00.000Z' },
    { id: '3', runId: 'x', createdAt: '2024-01-01T00:00:00.000Z' } ];
  assert.deepEqual(messagesForRun(messages, 'x').map(m => m.id), ['3', '1']);
});

test('hasResultMessage: true only when a result-kind message exists for that run', () => {
  const messages = [{ runId: 'x', kind: 'progress' }, { runId: 'x', kind: 'result' }, { runId: 'y', kind: 'result' }];
  assert.equal(hasResultMessage(messages, 'x'), true);
  assert.equal(hasResultMessage(messages, 'y'), true);
  assert.equal(hasResultMessage(messages, 'z'), false);
});

test('messageRoleLabel/messageKindLabel: known keys map to Korean labels, unknown keys pass through', () => {
  assert.equal(messageRoleLabel('user'), '나');
  assert.equal(messageRoleLabel('head'), 'HEAD');
  assert.equal(messageRoleLabel('unknown-role'), 'unknown-role');
  assert.equal(messageKindLabel('decision'), '결정 필요');
  assert.equal(messageKindLabel('unknown-kind'), 'unknown-kind');
});

test('titleWithBadge: prefixes the unread total only when nonzero', () => {
  assert.equal(titleWithBadge('Workbench', 0), 'Workbench');
  assert.equal(titleWithBadge('Workbench', 3), '(3) Workbench');
});

test('workflowExplainText: explains HEAD\'s resolved choice (with an override reason when present) or the pre-run selection', () => {
  assert.match(workflowExplainText({ resolvedWorkflow: 'review' }), /review/);
  assert.match(workflowExplainText({ resolvedWorkflow: 'review', overrideMessage: 'builder 역할이 지정되어 review로 전환했습니다.' }),
    /builder 역할이 지정되어 review로 전환했습니다\.$/);
  assert.match(workflowExplainText({ workflow: 'auto' }), /자동으로 선택/);
  assert.match(workflowExplainText({ workflow: 'split' }), /split/);
});
