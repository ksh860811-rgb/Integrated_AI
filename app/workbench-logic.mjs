// Pure UI-state helpers shared by workbench.js and its tests. No DOM access
// here so this module can be unit-tested directly under node:test.
// Mirrors src/safety.mjs role/workflow constants, duplicated because this
// runs in the browser and cannot import the node:fs-based safety module.

export const ROLE_PIN_KEYS = ['head', 'builder', 'workerA', 'workerB', 'reviewer'];
export const ROLE_DEFAULTS = { head: 'codex', builder: 'codex', reviewer: 'claude', workerA: 'claude', workerB: 'antigravity' };
export const WORKFLOW_ROLE_KEYS = { solo: ['head'], review: ['head', 'builder', 'reviewer'],
  collaborate: ['head', 'workerA', 'workerB'], split: ['head', 'workerA', 'workerB'] };
export const ROLE_PIN_LABELS = { head: 'HEAD · 계획·최종 확인', builder: '수행자 (builder)',
  workerA: '참여자 A (workerA)', workerB: '참여자 B (workerB)', reviewer: '독립 검토자 (reviewer)' };
export const ROLE_STYLE = { head: 'head', builder: 'builder', workerA: 'builder', workerB: 'reviewer', reviewer: 'reviewer' };
export const WORKFLOW_LABELS = { solo: '단독 수행(solo)', review: '수행 → 독립 검토(review)',
  collaborate: '공동 제안 → 통합(collaborate)', split: '부분 분업 → 통합(split)' };

export function allowedRoleKeysFor(workflow) {
  if (workflow === 'auto') return new Set(ROLE_PIN_KEYS);
  const keys = new Set(WORKFLOW_ROLE_KEYS[workflow] ?? ['head']);
  if (workflow === 'collaborate' || workflow === 'split') keys.add('reviewer');
  return keys;
}

// Builds the request-ready pins object from raw per-role {provider,model,effort}
// UI values. Includes every nonempty pin even if the selected workflow can't
// use it: the server rejects incompatible pins with a clear error, and a pin
// must never be silently dropped before the user sees why it was rejected.
// Only roles with no value set at all are skipped.
export function collectPins(workflow, pinInputs = {}) {
  const pins = {};
  for (const key of ROLE_PIN_KEYS) {
    const raw = pinInputs[key] ?? {};
    const pin = {};
    if (raw.provider) pin.provider = raw.provider;
    if (raw.model?.trim()) pin.model = raw.model.trim();
    if (raw.effort) pin.effort = raw.effort;
    if (Object.keys(pin).length) pins[key] = pin;
  }
  return pins;
}

// Which currently-pinned roles (with a provider set) the selected workflow
// cannot use, so the UI can warn the user instead of silently dropping them.
export function incompatiblePinKeys(workflow, pinInputs = {}) {
  const allowed = allowedRoleKeysFor(workflow);
  return ROLE_PIN_KEYS.filter(key => !allowed.has(key) && pinInputs[key]?.provider);
}

// Per-row availability status for the role-pin panel, driving both the note
// text and whether a "clear" action is offered:
// - 'active': usable by the workflow and already has a provider pinned.
// - 'available': usable by the workflow but currently unpinned.
// - 'auto-pinned': workflow is auto (every role is structurally allowed, but
//   only applies if HEAD happens to pick a matching workflow) and pinned.
// - 'auto-available': workflow is auto and currently unpinned.
// - 'conflict': pinned but the selected explicit workflow cannot use it.
// - 'unused': unpinned and the selected explicit workflow cannot use it.
export function roleAvailability(key, workflow, hasProvider) {
  const allowed = allowedRoleKeysFor(workflow);
  if (workflow === 'auto') return hasProvider ? 'auto-pinned' : 'auto-available';
  if (allowed.has(key)) return hasProvider ? 'active' : 'available';
  return hasProvider ? 'conflict' : 'unused';
}

// Maps a run's stage key (e.g. "round1_worker_a_revision") to the role node
// it should highlight as active. Used by the stage UI and unit-tested
// directly since a wrong mapping silently leaves the wrong node glowing.
export function roleForStage(stage = '') {
  if (stage === 'plan' || stage.includes('head_exec') || stage.includes('merged') ||
    stage.includes('head_final') || stage.includes('final_answer')) return 'head';
  if (stage.includes('worker_a')) return 'workerA';
  if (stage.includes('worker_b')) return 'workerB';
  if (stage.includes('builder')) return 'builder';
  if (stage.includes('reviewer')) return 'reviewer';
  return null;
}

// Which role nodes the stage should show. Once a run has resolvedRoles,
// those are authoritative. Before that, this previews from the pins the
// user has actually set (never from resolved/suggested roles, so a
// not-yet-run preview never mistakes a HEAD suggestion for a user pin).
export function activeRoleKeys({ resolvedRoles, workflow, pins = {} }) {
  if (resolvedRoles) return Object.keys(resolvedRoles);
  if (workflow === 'auto') {
    const keys = ['head'];
    for (const key of ['builder', 'workerA', 'workerB', 'reviewer']) if (pins[key]?.provider) keys.push(key);
    return keys;
  }
  const keys = [...(WORKFLOW_ROLE_KEYS[workflow] ?? ['head'])];
  if ((workflow === 'collaborate' || workflow === 'split') && pins.reviewer?.provider && !keys.includes('reviewer')) keys.push('reviewer');
  return keys;
}

// What to display for a single role node: the resolved provider/model/effort
// once known, otherwise the user's pin, otherwise HEAD's own default for the
// head role, otherwise the explicit "HEAD decides" placeholder.
export function roleDisplay(key, { resolvedRoles, resolvedModels, resolvedEfforts, pins = {} }) {
  if (resolvedRoles) {
    return { provider: resolvedRoles[key] ?? null, model: resolvedModels?.[key] || '', effort: resolvedEfforts?.[key] || '' };
  }
  const pin = pins[key];
  if (pin?.provider) return { provider: pin.provider, model: pin.model || '', effort: pin.effort || '' };
  if (key === 'head') return { provider: ROLE_DEFAULTS.head, model: pin?.model || '', effort: pin?.effort || '' };
  return { provider: null, model: '', effort: '' };
}

// The role-pin model control is a <select> populated from /api/models, plus
// this sentinel option for a model id that CLI discovery and config.modelOptions
// don't list. Picking it reveals a plain text fallback input instead of
// fabricating/disabling anything.
export const CUSTOM_MODEL_VALUE = '__custom__';

// Which <select> option should be active for a given already-chosen model:
// the model itself if it's in the known list, the custom sentinel if a model
// is set but unlisted (e.g. restoring a chat's prior pin after the list
// changed), or blank ("CLI 기본값") if none is set.
export function modelSelectValueFor(models, currentModel) {
  if (!currentModel) return '';
  return models.includes(currentModel) ? currentModel : CUSTOM_MODEL_VALUE;
}

// The effective model string to submit: the select's value normally, or the
// free-text fallback input's value when the custom sentinel is selected.
export function resolveModelSelection(selectValue, customValue) {
  return selectValue === CUSTOM_MODEL_VALUE ? String(customValue ?? '').trim() : selectValue;
}

// True when a /api/models response (success or failure) for `requestedProvider`
// arrived after the user already switched that role's provider select to
// something else, so it must be discarded instead of overwriting the newer
// provider's model list (or wiping it to []).
export function isStaleModelResponse(currentProvider, requestedProvider) {
  return currentProvider !== requestedProvider;
}

// Whether the "외부 AI 전송 확인" row should be hidden: true only while mock
// is on. Every UI refresh path (first load, health poll, reconnect, chat
// switch) must derive visibility from this single function instead of
// hardcoding a value, so none of them can drift out of sync with the mock
// checkbox (the cause of the checkbox going permanently invisible: a 5s
// health-poll handler used to force it hidden unconditionally).
export function transferLineHidden(mockChecked) {
  return mockChecked === true;
}

// Resolves an in-app confirmation dialog's outcome to a delete/no-delete
// decision. Only an explicit "yes" (the Yes button) must trigger a DELETE;
// "no", Escape, and any other way of dismissing the dialog (which never set
// returnValue to "yes") must all resolve to false, identically to "no".
export function isDeleteConfirmed(dialogReturnValue) {
  return dialogReturnValue === 'yes';
}

// Statuses for which the latest turn is paused waiting for the user's reply
// on the SAME run, rather than ready to accept a brand-new request.
const REPLY_STATUSES = new Set(['awaiting_user', 'needs_review']);
export function isReplyStatus(status) {
  return REPLY_STATUSES.has(status);
}

// Statuses for which the latest turn is still queued/running on the SAME run:
// a bounded text-only "midrun note" can be sent to it, distinct from a reply
// to an awaiting_user/needs_review turn and from starting a brand-new turn.
const MIDRUN_STATUSES = new Set(['queued', 'running']);
export function isMidrunStatus(status) {
  return MIDRUN_STATUSES.has(status);
}

// Single source of truth for which of the three composer modes applies to the
// latest turn's status, so the button label/lock state and the submit
// handler's request body can never drift out of sync with each other.
export function composerModeFor(status) {
  if (isReplyStatus(status)) return 'reply';
  if (isMidrunStatus(status)) return 'midrun';
  return 'new';
}

// Chat-message kinds that should raise a (non-repeating) in-app alert.
const ALERT_KINDS = new Set(['issue', 'decision', 'result', 'error']);
export function isAlertableMessage(message) {
  return Boolean(message) && ALERT_KINDS.has(message.kind);
}

// Given the full chat.messages list and a set of message ids already
// alerted for, returns the ones that still need an alert, oldest first, so
// a restored/rebuilt chat view never re-alerts for something already shown.
export function newAlertableMessages(messages = [], alertedIds = new Set()) {
  return messages.filter(message => isAlertableMessage(message) && !alertedIds.has(message.id));
}

// Messages belonging to one turn's run, oldest first (createdAt is ISO so
// plain string comparison sorts chronologically).
export function messagesForRun(messages = [], runId) {
  return messages.filter(message => message.runId === runId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

// True when at least one 'result' message exists for a run: the legacy
// turn.summary box must then be suppressed to avoid showing the same final
// answer twice.
export function hasResultMessage(messages = [], runId) {
  return messages.some(message => message.runId === runId && message.kind === 'result');
}

// Display label for a chat message bubble.
const MESSAGE_ROLE_LABELS = { user: '나', head: 'HEAD', reviewer: '검토자', system: '시스템' };
export function messageRoleLabel(role) {
  return MESSAGE_ROLE_LABELS[role] ?? role;
}

const MESSAGE_KIND_LABELS = { progress: '진행', issue: '의견', decision: '결정 필요', result: '결과', error: '오류' };
export function messageKindLabel(kind) {
  return MESSAGE_KIND_LABELS[kind] ?? kind;
}

// document.title prefix showing the unread notification total; no prefix at all
// (not even "0 ·") once the count is back to zero.
export function titleWithBadge(baseTitle, total) {
  return total > 0 ? `(${total}) ${baseTitle}` : baseTitle;
}

// Concise explanation of HEAD's workflow decision for the composer, shown
// after a plan resolves; falls back to a pre-run description of the
// currently selected workflow.
export function workflowExplainText({ resolvedWorkflow, overrideMessage, workflow }) {
  if (resolvedWorkflow) {
    const base = `HEAD가 선택한 작업 방식: ${WORKFLOW_LABELS[resolvedWorkflow] ?? resolvedWorkflow}`;
    return overrideMessage ? `${base} · ${overrideMessage}` : base;
  }
  return workflow === 'auto'
    ? 'HEAD가 목표를 분석해 작업 방식을 자동으로 선택합니다. 선택 결과와 이유는 실행 후 여기에 표시됩니다.'
    : `선택한 작업 방식: ${WORKFLOW_LABELS[workflow] ?? workflow}`;
}
