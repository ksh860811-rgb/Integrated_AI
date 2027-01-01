import { ROLE_PIN_KEYS, ROLE_DEFAULTS, ROLE_PIN_LABELS, ROLE_STYLE, WORKFLOW_LABELS,
  allowedRoleKeysFor, collectPins, incompatiblePinKeys, roleForStage, activeRoleKeys, roleDisplay, workflowExplainText,
  roleAvailability, CUSTOM_MODEL_VALUE, modelSelectValueFor, resolveModelSelection, isStaleModelResponse,
  isDeleteConfirmed, transferLineHidden, composerModeFor, newAlertableMessages, messagesForRun, hasResultMessage,
  messageRoleLabel, messageKindLabel, titleWithBadge } from './workbench-logic.mjs';

const byId = id => document.getElementById(id);
const form = byId('run-form');
const names = { codex: 'Codex', claude: 'Claude', antigravity: 'Antigravity' };

let currentChat = null;
let currentRunId = null;
let currentState = null;
let maxConcurrentRuns = 2;
let providers = null; // null = availability unknown (health not yet reachable)
let effortOptions = {};
let wasConnected = null; // null = no health check yet, used to detect reconnects
const lastPinModelProvider = {}; // role key -> provider the model list was last fetched for
const pinModelLists = {}; // role key -> models array last loaded for its current provider
let pendingAttachments = [];
let maxAttachments = 5;
const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp'];
const DOCUMENT_EXTENSIONS = ['.pptx', '.docx', '.md', '.txt', '.sas', '.r', '.py'];
const baseTitle = document.title;
const alertedMessageIds = new Set();
let replyMode = false;
let midrunMode = false;

async function request(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) } });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  return data;
}

function message(text, good = false) {
  const node = byId('form-message');
  node.textContent = text;
  node.style.color = good ? '#8ce3cd' : '#ffae82';
}

function projectMessage(text, good = false) {
  const node = byId('project-message');
  node.textContent = text;
  node.style.color = good ? '#8ce3cd' : '#ffae82';
}

// Small in-app toast for new issue/decision/result/error chat messages. Text
// is generic (kind label only, never the message body) so nothing
// confidential ever appears outside the chat itself.
function toast(text) {
  const stack = byId('toast-stack');
  const node = document.createElement('div'); node.className = 'toast'; node.textContent = text;
  stack.append(node);
  setTimeout(() => node.remove(), 6000);
}

// Best-effort numeric badge on the tab favicon; silently does nothing if
// canvas/favicon manipulation is unsupported.
function setFaviconBadge(count) {
  try {
    const size = 64;
    const canvas = document.createElement('canvas'); canvas.width = size; canvas.height = size;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#0d1626'; ctx.beginPath(); ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#6ddbd0'; ctx.font = 'bold 20px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('IA', size / 2, size / 2);
    if (count > 0) {
      ctx.fillStyle = '#ff6b6b'; ctx.beginPath(); ctx.arc(size - 15, 15, 15, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.font = 'bold 18px sans-serif';
      ctx.fillText(count > 9 ? '9+' : String(count), size - 15, 16);
    }
    let link = document.querySelector('link[rel="icon"]');
    if (!link) { link = document.createElement('link'); link.rel = 'icon'; document.head.append(link); }
    link.href = canvas.toDataURL('image/png');
  } catch { /* canvas/favicon manipulation unsupported, no in-app count still shown via bell */ }
}

function updateBadges(total) {
  document.title = titleWithBadge(baseTitle, total);
  setFaviconBadge(total);
  if (navigator.setAppBadge) { if (total > 0) navigator.setAppBadge(total).catch(() => {}); else navigator.clearAppBadge?.().catch(() => {}); }
  const countNode = byId('notif-count');
  countNode.textContent = total > 9 ? '9+' : String(total);
  countNode.classList.toggle('hidden', total <= 0);
}

// In-app Yes/No confirmation replacing window.confirm's non-localizable
// OK/Cancel. Resolves to true only when the Yes button is clicked; the No
// button, Escape (native 'cancel'), and clicking the backdrop all close the
// dialog without setting returnValue to 'yes', so isDeleteConfirmed() is
// false for every dismissal path other than Yes.
const confirmDialogEl = byId('confirm-dialog');
let resolveConfirmDialog = null;
confirmDialogEl.addEventListener('close', () => {
  const resolve = resolveConfirmDialog;
  resolveConfirmDialog = null;
  resolve?.(isDeleteConfirmed(confirmDialogEl.returnValue));
});
confirmDialogEl.addEventListener('click', event => { if (event.target === confirmDialogEl) confirmDialogEl.close('no'); });
byId('confirm-dialog-yes').addEventListener('click', () => confirmDialogEl.close('yes'));
byId('confirm-dialog-no').addEventListener('click', () => confirmDialogEl.close('no'));

function confirmDialog(text) {
  byId('confirm-dialog-message').textContent = text;
  return new Promise(resolve => { resolveConfirmDialog = resolve; confirmDialogEl.showModal(); });
}

// --- Attachments ------------------------------------------------------------

function renderAttachments() {
  const root = byId('attachment-chips'); root.replaceChildren();
  for (const item of pendingAttachments) {
    const chip = document.createElement('span'); chip.className = 'attachment-chip';
    const label = document.createElement('span'); label.textContent = `${item.kind === 'image' ? '[이미지]' : '[문서]'} ${item.name}`;
    const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '×';
    remove.addEventListener('click', async () => {
      try { await request(`/api/chats/${currentChat.id}/attachments/${item.id}`, { method: 'DELETE' }); await loadAttachments(); }
      catch (error) { message(error.message); }
    });
    chip.append(label, remove); root.append(chip);
  }
}

async function loadAttachments() {
  if (!currentChat) { pendingAttachments = []; renderAttachments(); return; }
  try { pendingAttachments = (await request(`/api/chats/${currentChat.id}/attachments`)).attachments; }
  catch { pendingAttachments = []; }
  renderAttachments();
}

async function uploadAttachment(file) {
  if (!currentChat) { message('첨부하려면 먼저 채팅을 선택하세요.'); return; }
  const ext = `.${(file.name.split('.').pop() || '').toLowerCase()}`;
  if (![...IMAGE_EXTENSIONS, ...DOCUMENT_EXTENSIONS].includes(ext)) { message(`지원하지 않는 첨부 형식입니다: ${ext}`); return; }
  if (pendingAttachments.length >= maxAttachments) { message(`첨부는 최대 ${maxAttachments}개입니다.`); return; }
  try {
    const response = await fetch(`/api/chats/${currentChat.id}/attachments?name=${encodeURIComponent(file.name)}`,
      { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
    await loadAttachments();
    message(`${file.name} 첨부되었습니다.`, true);
  } catch (error) { message(error.message); }
}

const statusLabels = { queued: '대기', running: '작업 중', completed: '완료', failed: '오류',
  stopped: '중단', interrupted: '중단', needs_review: '검토 필요' };

function statusText(status, queuePosition) {
  if (!status) return '';
  const label = statusLabels[status] ?? status;
  return status === 'queued' && queuePosition ? `${label} · 대기열 ${queuePosition}번` : label;
}

// --- Advanced role-pin panel -------------------------------------------------

function buildRolePins() {
  const root = byId('role-pins');
  root.replaceChildren();
  for (const key of ROLE_PIN_KEYS) {
    const row = document.createElement('div'); row.className = 'role-pin'; row.dataset.role = key;
    const head = document.createElement('div'); head.className = 'role-pin-head';
    const title = document.createElement('span'); title.className = 'role-pin-title'; title.textContent = ROLE_PIN_LABELS[key];
    const clearButton = document.createElement('button'); clearButton.type = 'button'; clearButton.id = `pin-${key}-clear`;
    clearButton.className = 'role-pin-clear hidden'; clearButton.textContent = '지우기';
    head.append(title, clearButton);
    const providerSelect = document.createElement('select'); providerSelect.id = `pin-${key}-provider`;
    const modelSelect = document.createElement('select'); modelSelect.id = `pin-${key}-model`;
    const modelCustom = document.createElement('input'); modelCustom.id = `pin-${key}-model-custom`;
    modelCustom.className = 'role-pin-model-custom hidden'; modelCustom.placeholder = '모델 ID 직접 입력';
    const effortSelect = document.createElement('select'); effortSelect.id = `pin-${key}-effort`;
    const note = document.createElement('small'); note.className = 'role-pin-note'; note.id = `pin-${key}-note`;
    row.append(head, providerSelect, modelSelect, modelCustom, effortSelect, note);
    root.append(row);
    providerSelect.addEventListener('change', () => {
      // An explicit provider change must never leave the previous provider's
      // model id behind: switching Codex -> Claude could otherwise silently
      // submit a Codex model id as a Claude custom model.
      modelSelect.value = '';
      modelCustom.value = '';
      modelCustom.classList.add('hidden');
      refreshPinAvailability(key);
      updateWorkflowRoleAvailability();
      if (!currentState) renderNodes(null);
    });
    modelSelect.addEventListener('change', () => {
      modelCustom.classList.toggle('hidden', modelSelect.value !== CUSTOM_MODEL_VALUE);
      if (!currentState) renderNodes(null);
    });
    modelCustom.addEventListener('input', () => { if (!currentState) renderNodes(null); });
    effortSelect.addEventListener('change', () => { if (!currentState) renderNodes(null); });
    clearButton.addEventListener('click', () => {
      providerSelect.value = ''; modelSelect.value = ''; modelCustom.value = ''; effortSelect.value = '';
      modelCustom.classList.add('hidden');
      refreshPinAvailability(key);
      updateWorkflowRoleAvailability();
      if (!currentState) renderNodes(null);
    });
  }
}

// forceModelRefresh: refetch /api/models for every selected provider even if
// unchanged (used on first load and on reconnect); otherwise only roles whose
// provider actually changed since the last fetch are requeried, so the 5s
// health poll doesn't hammer /api/models for every provider on every tick.
function populateRolePinProviders(forceModelRefresh = false) {
  for (const key of ROLE_PIN_KEYS) {
    const select = byId(`pin-${key}-provider`);
    const previous = select.value;
    select.replaceChildren();
    const first = document.createElement('option'); first.value = '';
    first.textContent = key === 'head' ? `HEAD 기본값 · ${names[ROLE_DEFAULTS.head]}` : 'HEAD가 결정';
    select.append(first);
    for (const providerKey of Object.keys(names)) {
      const option = document.createElement('option'); option.value = providerKey;
      // providers === null means health hasn't answered yet (or failed): show every
      // provider as selectable rather than leaving the dropdown empty.
      if (providers === null) option.textContent = `${names[providerKey]} · 연결 확인 필요`;
      else {
        option.textContent = providers[providerKey] ? names[providerKey] : `${names[providerKey]} · 경로 확인 필요`;
        option.disabled = !providers[providerKey];
      }
      select.append(option);
    }
    select.value = [...select.options].some(option => option.value === previous) ? previous : '';
    updatePinEffortUi(key);
    refreshPinModelsIfNeeded(key, forceModelRefresh);
  }
}

// Rebuilds the model <select> for a role from a models list, keeping the
// currently-selected model (or the custom-entry sentinel, with the text
// preserved in the fallback input) instead of resetting it.
function renderPinModelOptions(key, models) {
  pinModelLists[key] = models;
  const select = byId(`pin-${key}-model`);
  const custom = byId(`pin-${key}-model-custom`);
  const previousValue = resolveModelSelection(select.value, custom.value);
  select.replaceChildren();
  const blank = document.createElement('option'); blank.value = ''; blank.textContent = 'CLI 기본값';
  select.append(blank);
  for (const model of models) { const option = document.createElement('option'); option.value = model; option.textContent = model; select.append(option); }
  const customOption = document.createElement('option'); customOption.value = CUSTOM_MODEL_VALUE; customOption.textContent = '직접 입력...';
  select.append(customOption);
  select.value = modelSelectValueFor(models, previousValue);
  custom.value = select.value === CUSTOM_MODEL_VALUE ? previousValue : '';
  custom.classList.toggle('hidden', select.value !== CUSTOM_MODEL_VALUE);
}

async function loadPinModels(key, provider) {
  try {
    const data = await request(`/api/models?provider=${encodeURIComponent(provider)}`);
    if (isStaleModelResponse(byId(`pin-${key}-provider`).value, provider)) return;
    renderPinModelOptions(key, data.models ?? []);
  } catch {
    // direct model ID entry remains available even on failure, but a stale
    // failure for a provider the user already moved away from must not wipe
    // out the newer provider's model list.
    if (isStaleModelResponse(byId(`pin-${key}-provider`).value, provider)) return;
    renderPinModelOptions(key, []);
  }
}

function refreshPinModelsIfNeeded(key, force = false) {
  const provider = byId(`pin-${key}-provider`).value;
  if (!force && lastPinModelProvider[key] === provider) return;
  lastPinModelProvider[key] = provider;
  if (!provider) { renderPinModelOptions(key, []); return; }
  loadPinModels(key, provider);
}

// Rebuilds the effort dropdown and enabled-state for a pin row (no network
// call), without clearing the user's chosen model/effort values, so
// workflow switches never silently drop a pin.
function updatePinEffortUi(key) {
  const provider = byId(`pin-${key}-provider`).value;
  const modelSelect = byId(`pin-${key}-model`);
  const modelCustom = byId(`pin-${key}-model-custom`);
  const effortSelect = byId(`pin-${key}-effort`);
  modelSelect.disabled = !provider;
  modelCustom.disabled = !provider;
  effortSelect.disabled = !provider;
  const previousEffort = effortSelect.value;
  effortSelect.replaceChildren();
  const blank = document.createElement('option'); blank.value = '';
  blank.textContent = provider ? '추론 노력 (CLI 기본값)' : '—';
  effortSelect.append(blank);
  if (!provider) return;
  for (const value of effortOptions[provider] ?? []) {
    const option = document.createElement('option'); option.value = value; option.textContent = value; effortSelect.append(option);
  }
  if ([...effortSelect.options].some(option => option.value === previousEffort)) effortSelect.value = previousEffort;
}

// Full refresh for a pin row after the user explicitly changes its provider:
// rebuilds the effort UI and always refetches that role's model list.
function refreshPinAvailability(key) {
  updatePinEffortUi(key);
  refreshPinModelsIfNeeded(key, true);
}

// Per-row note text shown under each pin, keyed by roleAvailability()'s status.
const ROLE_NOTE_TEXT = {
  unused: workflow => `현재 작업 방식(${WORKFLOW_LABELS[workflow] ?? workflow})에서는 사용되지 않는 역할입니다.`,
  conflict: () => '지정했지만 현재 작업 방식에서는 사용할 수 없습니다. 지우거나 작업 방식을 바꾸세요.',
  'auto-available': () => '자동 모드: HEAD가 이 역할을 쓰는 방식을 고르면 여기서 지정한 AI가 사용됩니다.',
  'auto-pinned': () => 'HEAD가 이 역할을 쓰는 방식을 고를 때 사용됩니다.',
  available: () => '',
  active: () => '',
};

// Visually disables empty pin rows the current workflow cannot use, without
// clearing their values, so switching workflow and back restores them. Rows
// that already have a pin the workflow can't use are never disabled: the
// user must be able to see and clear them, not just watch the pin get
// silently dropped or rejected by the server without recourse. A warning
// below the panel lists any such conflicts immediately on workflow change,
// and each conflicting row also gets its own note plus a "지우기" button.
function updateWorkflowRoleAvailability() {
  const workflow = byId('workflow').value;
  const allowed = allowedRoleKeysFor(workflow);
  const conflicts = new Set(incompatiblePinKeys(workflow, readPinInputs()));
  for (const key of ROLE_PIN_KEYS) {
    const row = document.querySelector(`.role-pin[data-role="${key}"]`);
    const hasProvider = !!byId(`pin-${key}-provider`).value;
    const unused = !allowed.has(key) && !hasProvider;
    const status = roleAvailability(key, workflow, hasProvider);
    row?.classList.toggle('disabled', unused);
    row?.classList.toggle('pin-conflict', conflicts.has(key));
    byId(`pin-${key}-provider`).disabled = unused;
    byId(`pin-${key}-model`).disabled = unused || !hasProvider;
    byId(`pin-${key}-model-custom`).disabled = unused || !hasProvider;
    byId(`pin-${key}-effort`).disabled = unused || !hasProvider;
    byId(`pin-${key}-note`).textContent = ROLE_NOTE_TEXT[status](workflow);
    byId(`pin-${key}-clear`).classList.toggle('hidden', !hasProvider || status === 'active' || status === 'auto-pinned');
  }
  const warning = byId('role-pin-warning');
  if (conflicts.size) {
    const labels = [...conflicts].map(key => ROLE_PIN_LABELS[key] ?? key).join(', ');
    warning.textContent = `선택한 작업 방식에서는 다음 지정을 사용할 수 없습니다: ${labels}. 실행 시 서버가 거부하니, 지정을 비우거나 작업 방식을 바꾸세요.`;
    warning.classList.remove('hidden');
  } else {
    warning.textContent = '';
    warning.classList.add('hidden');
  }
}

function readPinInputs() {
  const pinInputs = {};
  for (const key of ROLE_PIN_KEYS) {
    pinInputs[key] = { provider: byId(`pin-${key}-provider`).value,
      model: resolveModelSelection(byId(`pin-${key}-model`).value, byId(`pin-${key}-model-custom`).value),
      effort: byId(`pin-${key}-effort`).value };
  }
  return pinInputs;
}

// Every nonempty pin is sent regardless of workflow compatibility: the
// server rejects incompatible pins with a clear error rather than the UI
// silently dropping them (updateWorkflowRoleAvailability warns beforehand).
function buildPins() {
  return collectPins(byId('workflow').value, readPinInputs());
}

function applyPinsToUi(pins = {}) {
  for (const key of ROLE_PIN_KEYS) {
    const pin = pins[key] ?? {};
    byId(`pin-${key}-provider`).value = pin.provider ?? '';
    refreshPinAvailability(key);
    const select = byId(`pin-${key}-model`);
    const custom = byId(`pin-${key}-model-custom`);
    select.value = modelSelectValueFor(pinModelLists[key] ?? [], pin.model ?? '');
    custom.value = select.value === CUSTOM_MODEL_VALUE ? (pin.model ?? '') : '';
    custom.classList.toggle('hidden', select.value !== CUSTOM_MODEL_VALUE);
    byId(`pin-${key}-effort`).value = pin.effort ?? '';
  }
  updateWorkflowRoleAvailability();
}

// --- Workflow explanation -----------------------------------------------

function renderWorkflowExplain() {
  const node = byId('workflow-explain');
  const override = currentState?.events?.filter(event => event.kind === 'override').at(-1);
  node.textContent = workflowExplainText({ resolvedWorkflow: currentState?.resolvedWorkflow,
    overrideMessage: override?.message, workflow: byId('workflow').value });
}

// --- Stage role nodes -----------------------------------------------------

// Preview context for a run state that has not resolved roles yet (or no
// run at all): uses the run's own pins when viewing a past/queued run, or
// the live form's pins when composing a new message.
function previewContext(state) {
  if (state) return { resolvedRoles: state.resolvedRoles, resolvedModels: state.resolvedModels,
    resolvedEfforts: state.resolvedEfforts, workflow: state.request.workflow, pins: state.request.pins ?? {} };
  return { workflow: byId('workflow').value, pins: buildPins() };
}

function renderNodes(state) {
  const context = previewContext(state);
  const root = byId('role-nodes');
  root.replaceChildren();
  for (const key of activeRoleKeys(context)) {
    const display = roleDisplay(key, context);
    const active = state?.status === 'running' && roleForStage(state.stage) === key;
    const node = document.createElement('div');
    node.className = `role-node ${ROLE_STYLE[key] ?? 'builder'}`;
    node.dataset.role = key;
    node.classList.toggle('active', active);
    const orb = document.createElement('span'); orb.className = 'orb';
    const label = document.createElement('div'); label.className = 'role-label';
    const small = document.createElement('small'); small.textContent = ROLE_PIN_LABELS[key] ?? key;
    const strong = document.createElement('strong');
    strong.textContent = display.provider
      ? `${names[display.provider] ?? display.provider}${display.model ? ` · ${display.model}` : ''}${display.effort ? ` · ${display.effort}` : ''}`
      : 'HEAD가 결정';
    const span = document.createElement('span'); span.textContent = active ? '작업 중' : (state ? '대기' : '');
    label.append(small, strong, span);
    node.append(orb, label);
    root.append(node);
  }
}

function messageBubble(msg) {
  const bubble = document.createElement('div');
  bubble.className = `message-bubble role-${msg.role} kind-${msg.kind}`;
  const label = document.createElement('small');
  label.textContent = `${messageRoleLabel(msg.role)} · ${new Date(msg.createdAt).toLocaleString('ko-KR')}`;
  if (msg.kind !== 'progress') {
    const tag = document.createElement('span'); tag.className = 'message-kind-tag'; tag.textContent = messageKindLabel(msg.kind);
    label.append(tag);
  }
  const text = document.createElement('p'); text.textContent = msg.text;
  bubble.append(label, text);
  return bubble;
}

function renderConversation(chat, forceScroll = false) {
  const root = byId('conversation');
  const nearBottom = root.scrollHeight - root.scrollTop - root.clientHeight < 80;
  root.replaceChildren();
  if (!chat.turns.length) { root.textContent = '이 채팅의 첫 요청을 입력하세요.'; return; }
  const messages = chat.messages ?? [];
  for (const turn of chat.turns) {
    const user = document.createElement('div'); user.className = 'turn-card user';
    const label = document.createElement('small'); label.textContent = `나 · ${new Date(turn.createdAt).toLocaleString('ko-KR')}`;
    const text = document.createElement('p'); text.textContent = turn.goal;
    user.append(label, text); root.append(user);

    const turnMessages = messagesForRun(messages, turn.runId);
    for (const msg of turnMessages) {
      if (msg.role === 'user' && msg.kind === 'progress' && msg.text === turn.goal) continue; // the initial goal itself, already shown above
      root.append(messageBubble(msg));
    }

    // Legacy pre-v0.6 chats (or any turn whose final answer never became a
    // 'result' chat message) still show the old single summary box, but a
    // genuine result message always takes priority to avoid showing the
    // final answer twice.
    if (turn.summary && !hasResultMessage(messages, turn.runId)) {
      const answer = document.createElement('div'); answer.className = 'turn-card assistant';
      const meta = document.createElement('small'); meta.textContent = `HEAD · ${statusText(turn.status, turn.queuePosition) || turn.status}`;
      answer.append(meta);
      const box = document.createElement('div'); box.className = `head-answer${turn.hasFinalAnswer ? '' : ' legacy'}`;
      const boxLabel = document.createElement('span'); boxLabel.className = 'head-answer-label';
      boxLabel.textContent = turn.hasFinalAnswer ? 'HEAD 최종 답변' : '결과 요약 (이전 버전 기록)';
      const boxText = document.createElement('p'); boxText.textContent = turn.summary;
      box.append(boxLabel, boxText); answer.append(box);
      if (turn.outputFiles?.length) {
        const links = document.createElement('div'); links.className = 'turn-output-links';
        for (const file of turn.outputFiles) {
          const link = document.createElement('a');
          link.href = `/api/runs/${encodeURIComponent(turn.runId)}/files/${encodeURIComponent(file.path)}`;
          link.textContent = `↓ ${file.path}`;
          links.append(link);
        }
        answer.append(links);
      }
      root.append(answer);
    } else if (!turnMessages.length && !turn.summary) {
      const answer = document.createElement('div'); answer.className = 'turn-card assistant';
      const meta = document.createElement('small'); meta.textContent = `HEAD · ${statusText(turn.status, turn.queuePosition) || turn.status}`;
      const placeholder = document.createElement('p');
      placeholder.textContent = turn.error || (['queued', 'running'].includes(turn.status) ? '작업 중입니다. 완료되면 여기에 HEAD 최종 답변이 표시됩니다.' : '아직 최종 답변이 없습니다.');
      answer.append(meta, placeholder); root.append(answer);
    } else if (turn.outputFiles?.length && hasResultMessage(messages, turn.runId)) {
      const links = document.createElement('div'); links.className = 'turn-output-links';
      for (const file of turn.outputFiles) {
        const link = document.createElement('a');
        link.href = `/api/runs/${encodeURIComponent(turn.runId)}/files/${encodeURIComponent(file.path)}`;
        link.textContent = `↓ ${file.path}`;
        links.append(link);
      }
      root.append(links);
    }

    const open = document.createElement('button'); open.type = 'button'; open.textContent = '진행 기록·결과 보기';
    open.addEventListener('click', async () => { currentRunId = turn.runId; await poll(); selectTab('events'); });
    root.append(open);
  }
  if (forceScroll || nearBottom) root.scrollTop = root.scrollHeight;
}

function chatCard(chat) {
  const button = document.createElement('button'); button.type = 'button'; button.className = 'chat-card';
  button.classList.toggle('active', chat.id === currentChat?.id);
  const titleRow = document.createElement('div'); titleRow.style.display = 'flex'; titleRow.style.alignItems = 'center'; titleRow.style.gap = '6px';
  const title = document.createElement('strong'); title.textContent = chat.title; title.style.margin = '0';
  titleRow.append(title);
  if (chat.unreadCount > 0) {
    const badge = document.createElement('span'); badge.className = 'notif-count'; badge.style.position = 'static';
    badge.textContent = chat.unreadCount > 9 ? '9+' : String(chat.unreadCount);
    titleRow.append(badge);
  }
  const detail = document.createElement('small');
  detail.textContent = `${chat.turns}개 요청${chat.status ? ` · ${statusText(chat.status, chat.queuePosition)}` : ''}`;
  button.append(titleRow, detail);
  button.addEventListener('click', () => selectChat(chat.id));
  return button;
}

function projectRenameRow(project, onDone) {
  const row = document.createElement('div'); row.className = 'project-rename-row';
  const input = document.createElement('input'); input.type = 'text'; input.maxLength = 120; input.value = project.name;
  const save = document.createElement('button'); save.type = 'button'; save.className = 'secondary'; save.textContent = '저장';
  const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'secondary'; cancel.textContent = '취소';
  save.addEventListener('click', async () => {
    try {
      await request(`/api/projects/${project.id}`, { method: 'PATCH', body: JSON.stringify({ name: input.value }) });
      projectMessage('프로젝트 이름을 변경했습니다.', true);
      onDone();
    } catch (error) { projectMessage(error.message); }
  });
  cancel.addEventListener('click', onDone);
  row.append(input, save, cancel);
  return row;
}

function projectCard(project) {
  const card = document.createElement('div'); card.className = 'project-card';
  const head = document.createElement('div'); head.className = 'project-card-head';
  const info = document.createElement('div');
  const title = document.createElement('strong'); title.textContent = project.name;
  const detail = document.createElement('small'); detail.textContent = project.root;
  info.append(title, detail); head.append(info);
  if (project.readOnly) { const badge = document.createElement('span'); badge.className = 'readonly-badge'; badge.textContent = '읽기 전용'; head.append(badge); }
  card.append(head);
  const newChat = document.createElement('button'); newChat.type = 'button'; newChat.className = 'secondary project-new-chat';
  newChat.textContent = '＋ 새 채팅';
  newChat.addEventListener('click', async () => {
    try {
      const chat = await request(`/api/projects/${project.id}/chats`, { method: 'POST' });
      await selectChat(chat.id);
      message('새 채팅을 만들었습니다.', true);
    } catch (error) { message(error.message); }
  });
  card.append(newChat);
  const actions = document.createElement('div'); actions.className = 'project-card-actions';
  const renameButton = document.createElement('button'); renameButton.type = 'button'; renameButton.className = 'secondary';
  renameButton.textContent = '이름 변경';
  const deleteButton = document.createElement('button'); deleteButton.type = 'button'; deleteButton.className = 'secondary danger';
  deleteButton.textContent = '삭제';
  renameButton.addEventListener('click', () => {
    const renameRow = projectRenameRow(project, () => { renameRow.remove(); actions.classList.remove('hidden'); loadProjects(); });
    actions.classList.add('hidden');
    card.insertBefore(renameRow, card.querySelector('.project-chats'));
  });
  deleteButton.addEventListener('click', async () => {
    // Client-side Yes/No confirmation happens before any backend call; "No"
    // (or Escape, or closing the dialog any other way) leaves everything
    // untouched. The backend only ever deregisters project metadata, never
    // the workspace folder, chats, runs or attachments.
    const ok = await confirmDialog(`"${project.name}" 프로젝트를 목록에서 삭제할까요?\n실제 폴더와 채팅·실행 기록은 삭제되지 않으며, 같은 폴더를 다시 등록하면 복원됩니다.`);
    if (!ok) return;
    try {
      await request(`/api/projects/${project.id}`, { method: 'DELETE' });
      projectMessage('프로젝트를 목록에서 삭제했습니다. 같은 폴더를 다시 등록하면 채팅 기록이 복원됩니다.', true);
      if (currentChat?.projectId === project.id) { currentChat = null; currentRunId = null; resetComposer(); renderNodes(null); }
      await loadProjects();
    } catch (error) { projectMessage(error.message); }
  });
  actions.append(renameButton, deleteButton);
  card.append(actions);
  const chatsRoot = document.createElement('div'); chatsRoot.className = 'project-chats';
  if (!project.chats.length) { chatsRoot.innerHTML = '<p class="empty">아직 채팅이 없습니다.</p>'; }
  else for (const chat of project.chats) chatsRoot.append(chatCard(chat));
  card.append(chatsRoot);
  return card;
}

async function loadProjects() {
  const root = byId('project-list');
  try {
    const data = await request('/api/projects'); root.replaceChildren();
    byId('max-concurrent').textContent = maxConcurrentRuns;
    if (!data.projects.length) { root.textContent = '등록된 프로젝트가 없습니다. 위에서 폴더를 등록하세요.'; return data.projects; }
    for (const project of data.projects) root.append(projectCard(project));
    return data.projects;
  } catch (error) { root.textContent = error.message; return []; }
}

async function loadArchivedProjects() {
  const root = byId('archive-list');
  if (root.classList.contains('hidden')) return;
  try {
    const data = await request('/api/projects?archived=1');
    root.replaceChildren();
    if (!data.projects.length) { root.textContent = '보관된 프로젝트가 없습니다.'; return; }
    for (const project of data.projects) {
      const card = document.createElement('div'); card.className = 'project-card';
      const title = document.createElement('strong'); title.textContent = project.name;
      const detail = document.createElement('small'); detail.textContent = `${project.root} · 삭제됨 (같은 폴더를 다시 등록하면 복원됩니다)`;
      card.append(title, detail);
      root.append(card);
    }
  } catch (error) { root.textContent = error.message; }
}

byId('toggle-archive').addEventListener('click', async () => {
  const root = byId('archive-list');
  const hidden = root.classList.toggle('hidden');
  byId('toggle-archive').textContent = hidden ? '▸ 삭제(보관)된 프로젝트 보기' : '▾ 삭제(보관)된 프로젝트 숨기기';
  if (!hidden) await loadArchivedProjects();
});

const LEGACY_RUNS_PAGE_SIZE = 12;
let legacyRunsOffset = 0;

async function loadLegacyRuns() {
  legacyRunsOffset = 0;
  byId('legacy-list').replaceChildren();
  await loadMoreLegacyRuns();
}

async function loadMoreLegacyRuns() {
  const root = byId('legacy-list');
  try {
    const data = await request(`/api/runs?unlinked=1&limit=${LEGACY_RUNS_PAGE_SIZE}&offset=${legacyRunsOffset}`);
    byId('legacy-more')?.remove();
    if (!legacyRunsOffset && !data.runs.length) { root.textContent = '채팅이 없던 이전 방식의 실행 기록이 없습니다.'; return; }
    const runs = data.runs;
    for (const run of runs) {
      const card = document.createElement('div'); card.className = 'legacy-run-card';
      const title = document.createElement('strong'); title.textContent = run.goal.slice(0, 65);
      const detail = document.createElement('small'); detail.textContent = `${statusText(run.status, run.queuePosition) || run.status} · ${new Date(run.createdAt).toLocaleString('ko-KR')}`;
      card.append(title, detail);
      const actions = document.createElement('div'); actions.className = 'legacy-run-actions';
      const viewButton = document.createElement('button'); viewButton.type = 'button'; viewButton.className = 'secondary';
      viewButton.textContent = '로그 보기';
      viewButton.addEventListener('click', async () => {
        currentChat = null; currentState = null; currentRunId = run.id;
        byId('current-chat-label').textContent = '이전 실행 기록 · 로그 전용 보기';
        byId('conversation').textContent = run.goal;
        await poll();
        selectTab('events');
      });
      const continueButton = document.createElement('button'); continueButton.type = 'button'; continueButton.className = 'secondary';
      continueButton.textContent = '채팅으로 이어가기';
      continueButton.addEventListener('click', async () => {
        try {
          const chat = await request(`/api/runs/${encodeURIComponent(run.id)}/continue`, { method: 'POST' });
          await selectChat(chat.id);
          await loadLegacyRuns();
          message('이 실행을 새 채팅으로 이어갑니다. 결과 파일과 기록은 그대로 보존됩니다.', true);
        } catch (error) { message(error.message); }
      });
      actions.append(viewButton, continueButton);
      card.append(actions);
      root.append(card);
    }
    legacyRunsOffset += runs.length;
    if (legacyRunsOffset < data.total) {
      const moreButton = document.createElement('button'); moreButton.id = 'legacy-more'; moreButton.type = 'button';
      moreButton.className = 'secondary legacy-more';
      moreButton.textContent = `더 보기 (${data.total - legacyRunsOffset}개 더 있음)`;
      moreButton.addEventListener('click', () => loadMoreLegacyRuns());
      root.append(moreButton);
    }
  } catch (error) { root.textContent = error.message; }
}

// Resets the composer to a truly new chat's defaults: auto workflow, no
// pins, default rounds and goal, so a new chat never inherits whatever the
// previously open chat had set.
function resetComposer() {
  byId('goal').value = '';
  byId('workflow').value = 'auto';
  applyPinsToUi({});
  byId('rounds').value = byId('rounds').defaultValue;
  byId('round-value').textContent = `${byId('rounds').value}회`;
  applyReplyMode(false);
  applyMidrunMode(false);
}

// Locks the same workflow/rounds/role-pin/attachment controls reply mode
// locks, but never touches the goal textarea's current value: a new-run
// draft already being typed when a queued/earlier turn's note is sent must
// survive, and the composer must never be reset to a "reply" layout while a
// midrun note is in flight.
function lockComposerControls(active) {
  byId('workflow').disabled = active;
  byId('rounds').disabled = active;
  byId('role-panel').classList.toggle('hidden', active);
  byId('attach-files').disabled = active;
  byId('attach-files').closest('.attachments-row').classList.toggle('hidden', active);
  for (const key of ROLE_PIN_KEYS) {
    byId(`pin-${key}-provider`).disabled = active || byId(`pin-${key}-provider`).disabled;
  }
}

// Reply mode (latest run is awaiting_user/legacy needs_review): the composer
// only ever submits {goal, externalTransfer} to continueChatRun, so workflow,
// role pins, rounds and attachments must be visibly disabled rather than
// just ignored, and restored the moment a new turn is possible again.
function applyReplyMode(active) {
  replyMode = active;
  byId('control').classList.toggle('reply-mode', active);
  byId('reply-banner').classList.toggle('hidden', !active);
  byId('goal-label-text').textContent = active ? 'HEAD에게 답변' : '목표';
  byId('start').textContent = active ? '↩ 답변 보내기' : '▶ 실행 시작';
  lockComposerControls(active);
  syncTransferVisibility();
  if (!active) updateWorkflowRoleAvailability();
}

// Midrun mode (latest run is still queued/running on the SAME run): the
// composer submits {goal, externalTransfer} as a bounded midrun note instead
// of starting a new turn or replying to awaiting_user, so it locks the same
// controls as reply mode but keeps the "목표" label and never shows the
// reply banner, so the two modes stay visibly distinct.
function applyMidrunMode(active) {
  midrunMode = active;
  byId('control').classList.toggle('midrun-mode', active);
  byId('midrun-banner').classList.toggle('hidden', !active);
  // Only ever sets the button label when turning ON: applyReplyMode (always
  // called first, see selectChat/poll/resetComposer) already set the correct
  // label for the "new run" and "reply" cases, and this must never clobber
  // that when midrun mode itself is inactive.
  if (active) byId('start').textContent = '추가 지시 보내기';
  lockComposerControls(active);
  syncTransferVisibility();
  if (!active) updateWorkflowRoleAvailability();
}

async function selectChat(id) {
  try {
    const chat = await request(`/api/chats/${id}`);
    currentChat = chat;
    currentRunId = chat.turns.at(-1)?.runId ?? null;
    currentState = null;
    byId('current-chat-label').textContent = `${chat.title} · ${chat.workspaceRoot}${chat.readOnly ? ' · 읽기 전용' : ' · 결과 반영'}`;
    renderConversation(chat, true);
    await loadAttachments();
    if (currentRunId) {
      await poll();
      if (currentState) {
        const mode = composerModeFor(currentState.status);
        if (mode === 'new') {
          // Restore what the user actually pinned on the latest turn, not the
          // HEAD-resolved roles, so re-opening a chat never mistakes an
          // auto-routed choice for a user pin.
          byId('workflow').value = currentState.request.workflow;
          applyPinsToUi(currentState.request.pins ?? {});
          byId('rounds').value = currentState.request.rounds;
          byId('round-value').textContent = `${currentState.request.rounds}회`;
        }
        applyReplyMode(mode === 'reply');
        applyMidrunMode(mode === 'midrun');
      }
    } else { resetComposer(); renderNodes(null); byId('start').disabled = false; byId('selected-files-line').textContent = ''; }
    renderWorkflowExplain();
    await markChatMessagesRead(chat);
    await loadProjects();
    await loadNotifications();
  } catch (error) { message(error.message); }
}

// Marks only the messages currently displayed (the chat just opened/focused)
// as read, never messages arriving later while the user is elsewhere.
async function markChatMessagesRead(chat) {
  if (!(document.hasFocus() && document.visibilityState === 'visible')) return;
  const unreadIds = (chat.messages ?? []).filter(m => !m.readAt).map(m => m.id);
  if (!unreadIds.length) return;
  try {
    const updated = await request(`/api/chats/${chat.id}/read`, { method: 'POST', body: JSON.stringify({ messageIds: unreadIds }) });
    if (currentChat?.id === chat.id) { currentChat = updated; renderConversation(updated); }
  } catch { /* best effort */ }
}

function renderEvents(events = []) {
  const root = byId('events'); root.replaceChildren();
  if (!events.length) { root.textContent = '아직 진행 기록이 없습니다.'; return; }
  for (const event of [...events].reverse()) {
    const card = document.createElement('div'); card.className = `event ${event.kind}`;
    const time = document.createElement('div'); time.className = 'time'; time.textContent = new Date(event.at).toLocaleString('ko-KR');
    const title = document.createElement('div'); title.className = 'title'; title.textContent = event.message;
    const meta = document.createElement('div'); meta.className = 'meta'; meta.textContent = [event.stage, event.provider].filter(Boolean).join(' · ');
    card.append(time, title, meta); root.append(card);
  }
}

function renderOutputs(state) {
  const root = byId('outputs'); root.replaceChildren();
  if (!state.outputFiles?.length) { root.textContent = '검토가 끝나면 결과 파일이 표시됩니다.'; return; }
  if (state.result?.workspace) {
    const notice = document.createElement('p'); notice.className = 'muted';
    notice.textContent = state.result.workspace.readOnly ? '모의 실행 또는 보호된 폴더: 원본에 반영하지 않았습니다.'
      : `작업 폴더에 ${state.result.workspace.applied.length}개 파일 반영 · 교체 전 원본은 실행 기록의 backup에 보관`;
    root.append(notice);
  }
  for (const file of state.outputFiles) {
    const link = document.createElement('a'); link.className = 'output-card';
    link.href = `/api/runs/${encodeURIComponent(state.id)}/files/${encodeURIComponent(file.path)}`;
    link.textContent = `↓ ${file.path}`;
    const detail = document.createElement('small'); detail.textContent = `${Math.ceil(file.bytes / 1024)} KB`;
    link.append(detail); root.append(link);
  }
}

function selectTab(tab) {
  for (const button of document.querySelectorAll('.tab')) button.classList.toggle('active', button.dataset.tab === tab);
  for (const name of ['events', 'outputs']) byId(`${name}-panel`).classList.toggle('hidden', name !== tab);
}

function renderState(state) {
  currentState = state;
  byId('run-id').textContent = state.id;
  byId('run-status').textContent = statusText(state.status, state.queuePosition) || state.status;
  byId('run-status').className = `status-pill ${state.status}`;
  byId('stage-line').textContent = state.error || `${state.stage} · ${state.progress?.provider ?? '진행 상태'}`;
  byId('metric-stage').textContent = `${state.stage}${state.outputType ? ` · ${state.outputType}` : ''}`;
  byId('metric-round').textContent = `${state.round} / ${state.request.rounds}`;
  byId('metric-update').textContent = new Date(state.progress?.at ?? state.updatedAt).toLocaleTimeString('ko-KR');
  const end = state.status === 'running' ? Date.now() : new Date(state.updatedAt).getTime();
  const seconds = Math.max(0, Math.floor((end - new Date(state.createdAt).getTime()) / 1000));
  byId('elapsed').textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  byId('stop').disabled = !['running', 'queued'].includes(state.status);
  byId('resume').disabled = !['failed', 'stopped', 'interrupted'].includes(state.status);
  byId('start').disabled = false;
  const selectedLine = byId('selected-files-line');
  selectedLine.textContent = !state.selectedFiles ? ''
    : state.selectedFiles.length ? `HEAD가 선택한 파일: ${state.selectedFiles.join(', ')}` : 'HEAD가 선택한 파일: 없음 (관련 파일 없음)';
  renderNodes(state); renderEvents(state.events); renderOutputs(state); renderWorkflowExplain();
}

async function poll() {
  if (!currentRunId) return;
  try {
    const previousStatus = currentState?.status;
    const state = await request(`/api/runs/${encodeURIComponent(currentRunId)}`);
    renderState(state);
    if (currentChat) {
      // Refresh chat messages every tick (not only on status change) so HEAD's
      // per-issue progress/decision messages appear live while a run is
      // active, without ever touching the user's in-progress typed reply.
      const updated = await request(`/api/chats/${currentChat.id}`);
      const freshAlertable = newAlertableMessages(updated.messages ?? [], alertedMessageIds);
      for (const m of freshAlertable) { alertedMessageIds.add(m.id); if (document.hasFocus()) toast(`새 ${messageKindLabel(m.kind)} 알림이 도착했습니다.`); }
      currentChat = updated;
      renderConversation(updated);
      if (previousStatus && previousStatus !== state.status) {
        const mode = composerModeFor(state.status);
        applyReplyMode(mode === 'reply');
        applyMidrunMode(mode === 'midrun');
        loadProjects();
      }
    }
  } catch (error) { message(error.message); }
}

byId('register-project').addEventListener('click', async () => {
  try {
    const root = byId('workspace-path').value.trim();
    const name = byId('project-name').value.trim();
    await request('/api/projects', { method: 'POST', body: JSON.stringify({ root, name }) });
    await loadProjects();
    projectMessage('프로젝트를 등록했습니다. 아래 목록에서 새 채팅을 만드세요.', true);
  } catch (error) { projectMessage(error.message); }
});

byId('pick-folder').addEventListener('click', async () => {
  try {
    const result = await request('/api/pick-folder', { method: 'POST' });
    if (result.folder) { byId('workspace-path').value = result.folder; projectMessage('폴더를 선택했습니다. 프로젝트 등록을 누르세요.', true); }
  } catch (error) { projectMessage(error.message); }
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (!currentChat) {
    message('현재 작업 폴더로 새 채팅을 먼저 만드세요.'); return;
  }
  try {
    // Reply mode and midrun mode both send ONLY {goal, externalTransfer} to
    // the same run (continuation or a midrun note, respectively): never
    // workflow/pins/rounds/attachments, and never a new run id.
    const body = (replyMode || midrunMode)
      ? { goal: byId('goal').value, externalTransfer: byId('transfer').checked }
      : { goal: byId('goal').value, workflow: byId('workflow').value, pins: buildPins(),
        rounds: Number(byId('rounds').value), attachmentIds: pendingAttachments.map(item => item.id),
        mock: byId('mock').checked, externalTransfer: byId('transfer').checked };
    const wasReply = replyMode;
    const wasMidrun = midrunMode;
    const result = await request(`/api/chats/${currentChat.id}/messages`, { method: 'POST', body: JSON.stringify(body) });
    currentRunId = result.id;
    byId('goal').value = '';
    byId('transfer').checked = false;
    if (!wasReply && !wasMidrun) { pendingAttachments = []; renderAttachments(); }
    await selectChat(currentChat.id);
    selectTab('events');
    const started = wasReply ? 'HEAD에게 답변을 보냈습니다. 같은 작업을 이어갑니다.'
      : wasMidrun ? '새 지시를 보냈습니다. 작업이 계속 진행되며 다음 단계에 반영됩니다.'
      : (body.mock ? '모의 실행을 시작했습니다.' : 'HEAD가 선택한 자료와 채팅 요약을 AI 서비스에 보내는 작업을 시작했습니다.');
    const queued = '같은 프로젝트나 동시 실행 한도 때문에 대기열에 추가되었습니다. 순서대로 자동 실행됩니다.';
    message(result.status === 'queued' && !wasMidrun ? queued : started, true);
  } catch (error) { message(error.message); }
});

byId('stop').addEventListener('click', async () => {
  try { await request(`/api/runs/${currentRunId}/stop`, { method: 'POST' }); await poll(); }
  catch (error) { message(error.message); }
});
byId('resume').addEventListener('click', async () => {
  try { await request(`/api/runs/${currentRunId}/resume`, { method: 'POST' }); await poll(); }
  catch (error) { message(error.message); }
});
byId('workflow').addEventListener('change', () => {
  updateWorkflowRoleAvailability();
  renderWorkflowExplain();
  if (!currentState) renderNodes(null);
});
byId('rounds').addEventListener('input', () => { byId('round-value').textContent = `${byId('rounds').value}회`; });
// Single source of truth for the "외부 AI 전송 확인" checkbox's visibility:
// it must be shown whenever mock is OFF and hidden whenever mock is ON, and
// this must hold after first load, health polling, reconnect, and chat
// switching -- never just set once and left stale by an unrelated refresh.
function syncTransferVisibility() {
  const lockedMode = replyMode || midrunMode;
  const mockChecked = lockedMode ? Boolean(currentState?.request?.mock) : byId('mock').checked;
  byId('transfer-line').classList.toggle('hidden', transferLineHidden(mockChecked));
  byId('mock').closest('.checkline').classList.toggle('hidden', lockedMode);
}
byId('mock').addEventListener('change', () => {
  syncTransferVisibility();
  byId('transfer').checked = false;
});
for (const tab of document.querySelectorAll('.tab')) tab.addEventListener('click', () => selectTab(tab.dataset.tab));

window.addEventListener('focus', () => { if (currentChat) markChatMessagesRead(currentChat); });

byId('attach-files').addEventListener('click', () => byId('attachment-input').click());
byId('attachment-input').addEventListener('change', async event => {
  for (const file of [...event.target.files]) await uploadAttachment(file);
  event.target.value = '';
});
byId('goal').addEventListener('paste', async event => {
  const items = [...(event.clipboardData?.items ?? [])].filter(item => item.kind === 'file' && item.type.startsWith('image/'));
  if (!items.length) return;
  event.preventDefault();
  for (const item of items) {
    const file = item.getAsFile();
    if (file) await uploadAttachment(file);
  }
});
for (const dragEvent of ['dragenter', 'dragover']) {
  byId('goal').addEventListener(dragEvent, event => { event.preventDefault(); byId('goal').classList.add('drag-active'); });
}
for (const dragEvent of ['dragleave', 'drop']) {
  byId('goal').addEventListener(dragEvent, event => { event.preventDefault(); byId('goal').classList.remove('drag-active'); });
}
byId('goal').addEventListener('drop', async event => {
  for (const file of [...(event.dataTransfer?.files ?? [])]) await uploadAttachment(file);
});

// --- Notifications bell ------------------------------------------------

function notificationItem(chatId, item) {
  const button = document.createElement('button'); button.type = 'button'; button.className = 'notif-item'; button.setAttribute('role', 'menuitem');
  const title = document.createElement('strong'); title.textContent = item.title; // generic kind label only, never message text
  const detail = document.createElement('small'); detail.textContent = new Date(item.createdAt).toLocaleString('ko-KR');
  button.append(title, detail);
  button.addEventListener('click', async () => {
    closeNotifPanel();
    await selectChat(chatId);
  });
  return button;
}

function renderNotifications(data) {
  updateBadges(data.total);
  const list = byId('notif-list'); list.replaceChildren();
  if (!data.chats.length) { list.innerHTML = '<p class="empty">새 알림이 없습니다.</p>'; return; }
  for (const chatEntry of data.chats) for (const item of chatEntry.messages) list.append(notificationItem(chatEntry.chatId, item));
}

async function loadNotifications() {
  try { renderNotifications(await request('/api/notifications')); }
  catch { /* best effort: bell just keeps its last known state */ }
}

function closeNotifPanel() {
  byId('notif-panel').classList.add('hidden');
  byId('notif-bell').setAttribute('aria-expanded', 'false');
}

byId('notif-bell').addEventListener('click', () => {
  const panel = byId('notif-panel');
  const opening = panel.classList.contains('hidden');
  panel.classList.toggle('hidden', !opening);
  byId('notif-bell').setAttribute('aria-expanded', String(opening));
});
document.addEventListener('click', event => {
  const wrap = document.querySelector('.notif-bell-wrap');
  if (!wrap.contains(event.target)) closeNotifPanel();
});

async function refreshHealth(firstLoad = false) {
  try {
    const health = await request('/api/health');
    maxConcurrentRuns = health.maxConcurrentRuns ?? 2;
    maxAttachments = health.maxAttachments ?? 5;
    providers = health.providers;
    effortOptions = health.effortOptions ?? {};
    if (firstLoad) byId('workspace-path').value = health.sourceRoot;
    byId('rounds').max = health.maxRounds;
    byId('goal').maxLength = health.maxGoalChars ?? 16000;
    byId('connection').textContent = '서버 연결됨';
    syncTransferVisibility();
    // Never reset user-selected pins on a (re)connect; only refresh
    // availability labels. Model lists are only refetched on first load or
    // when reconnecting after a drop, not on every 5s health tick.
    const reconnected = wasConnected === false;
    wasConnected = true;
    populateRolePinProviders(firstLoad || reconnected);
    updateWorkflowRoleAvailability();
    return true;
  } catch (error) {
    wasConnected = false;
    providers = null;
    byId('connection').textContent = `서버 연결 오류 · ${error.message}`;
    populateRolePinProviders(firstLoad);
    updateWorkflowRoleAvailability();
    return false;
  }
}

async function initialize() {
  // Populate the role pin selects immediately so they are never blank, even
  // before the first health check resolves (or if it fails outright).
  buildRolePins();
  populateRolePinProviders();
  updateWorkflowRoleAvailability();
  renderWorkflowExplain();
  renderNodes(null);
  syncTransferVisibility();
  const connected = await refreshHealth(true);
  try {
    await loadProjects();
    await loadLegacyRuns();
    await loadNotifications();
    const chats = await request('/api/chats');
    if (chats.chats.length) await selectChat(chats.chats[0].id);
  } catch (error) { message(error.message); }
  if (!connected) message('서버에 연결하지 못했습니다. 연결이 복구되면 자동으로 갱신됩니다.');
}

setInterval(poll, 2000);
setInterval(loadProjects, 15000);
setInterval(loadLegacyRuns, 30000);
setInterval(loadNotifications, 4000);
// Keep polling regardless of current connection state, so a server failure
// after a successful connection is detected and reflected, not just outages
// before the first successful connection.
setInterval(() => { refreshHealth(); }, 5000);
initialize();
