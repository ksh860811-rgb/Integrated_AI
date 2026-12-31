const byId = id => document.getElementById(id);
const form = byId('run-form');
const names = { codex: 'Codex', claude: 'Claude', antigravity: 'Antigravity' };
let currentChat = null;
let currentRunId = null;
let currentState = null;
let sourceFiles = [];
let selectedPaths = new Set();
let maxSelectedFiles = 3;
let maxConcurrentRuns = 2;
let providers = null; // null = availability unknown (health not yet reachable)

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

const statusLabels = { queued: '대기', running: '작업 중', completed: '완료', failed: '오류',
  stopped: '중단', interrupted: '중단', needs_review: '검토 필요' };

function statusText(status, queuePosition) {
  if (!status) return '';
  const label = statusLabels[status] ?? status;
  return status === 'queued' && queuePosition ? `${label} · 대기열 ${queuePosition}번` : label;
}

function roleKeys(workflow) {
  return workflow === 'review' ? ['head', 'builder', 'reviewer'] : ['head', 'workerA', 'workerB'];
}

function roleValues() {
  const keys = roleKeys(byId('workflow').value);
  return {
    roles: Object.fromEntries(keys.map((key, index) => [key, byId(['head', 'slot-a', 'slot-b'][index]).value])),
    models: Object.fromEntries(keys.map((key, index) => [key, byId(`${['head', 'slot-a', 'slot-b'][index]}-model`).value.trim()]))
  };
}

function setWorkflowUi(reset = false) {
  const workflow = byId('workflow').value;
  const second = workflow === 'review' ? '수행자' : (workflow === 'split' ? '분업 A' : '참여자 A');
  const third = workflow === 'review' ? '독립 검토자' : (workflow === 'split' ? '분업 B' : '참여자 B');
  byId('slot-a-title').textContent = second;
  byId('slot-b-title').textContent = third;
  byId('stage-a-title').textContent = second;
  byId('stage-b-title').textContent = third;
  if (reset) {
    byId('head').value = 'codex';
    byId('slot-a').value = workflow === 'review' ? 'codex' : 'claude';
    byId('slot-b').value = workflow === 'review' ? 'claude' : (providers?.antigravity ? 'antigravity' : 'codex');
    for (const slot of ['head', 'slot-a', 'slot-b']) { byId(`${slot}-model`).value = ''; loadModels(slot); }
  }
  if (!currentState) renderNodes(null);
}

async function loadModels(slot) {
  const provider = byId(slot).value;
  const list = byId(`${slot}-model-options`);
  list.replaceChildren();
  try {
    const data = await request(`/api/models?provider=${encodeURIComponent(provider)}`);
    if (byId(slot).value !== provider) return;
    for (const model of data.models) {
      const option = document.createElement('option'); option.value = model; list.append(option);
    }
  } catch { /* direct model ID entry remains available */ }
}

function populateProviders(reset = true) {
  for (const slot of ['head', 'slot-a', 'slot-b']) {
    const select = byId(slot);
    const previous = select.value;
    select.replaceChildren();
    for (const key of Object.keys(names)) {
      const option = document.createElement('option');
      option.value = key;
      // providers === null means health hasn't answered yet (or failed): show every
      // provider as a selectable choice rather than leaving the dropdown empty, since
      // "unknown availability" is not the same as "unavailable".
      if (providers === null) option.textContent = `${names[key]} · 연결 확인 필요`;
      else {
        option.textContent = providers[key] ? names[key] : `${names[key]} · 경로 확인 필요`;
        option.disabled = !providers[key];
      }
      select.append(option);
    }
    if (previous && [...select.options].some(option => option.value === previous)) select.value = previous;
  }
  if (reset) setWorkflowUi(true);
}

function renderFileList() {
  const list = byId('file-list');
  const search = byId('file-search').value.toLowerCase();
  list.replaceChildren();
  const visible = sourceFiles.filter(item => item.path.toLowerCase().includes(search)).slice(0, 150);
  if (!visible.length) { list.textContent = '선택 가능한 파일이 없습니다.'; return; }
  for (const item of visible) {
    const label = document.createElement('label'); label.className = 'file-item';
    const box = document.createElement('input'); box.type = 'checkbox'; box.value = item.path;
    box.checked = selectedPaths.has(item.path);
    box.addEventListener('change', () => {
      if (box.checked) selectedPaths.add(item.path); else selectedPaths.delete(item.path);
      if (selectedPaths.size > maxSelectedFiles ||
          ([...selectedPaths].some(name => /\.pptx$/i.test(name)) && selectedPaths.size > 1)) {
        box.checked = false; selectedPaths.delete(item.path);
        message(`선택 파일은 최대 ${maxSelectedFiles}개이며 PPT는 한 번에 한 파일만 선택할 수 있습니다.`);
      } else message(`${selectedPaths.size}개 파일 선택됨`, true);
    });
    const name = document.createElement('span'); name.textContent = item.path;
    const size = document.createElement('small'); size.textContent = `${Math.ceil(item.bytes / 1024)} KB`;
    name.append(size); label.append(box, name); list.append(label);
  }
}

async function loadFiles() {
  selectedPaths = new Set();
  byId('file-list').textContent = currentChat ? '파일을 읽는 중...' : '채팅을 선택하면 파일을 볼 수 있습니다.';
  if (!currentChat) return;
  try {
    const data = await request(`/api/source-files?chat=${encodeURIComponent(currentChat.id)}`);
    sourceFiles = data.files;
    renderFileList();
  } catch (error) { byId('file-list').textContent = error.message; }
}

function renderConversation(chat) {
  const root = byId('conversation'); root.replaceChildren();
  if (!chat.turns.length) { root.textContent = '이 채팅의 첫 요청을 입력하세요.'; return; }
  for (const turn of chat.turns) {
    const user = document.createElement('div'); user.className = 'turn-card user';
    const label = document.createElement('small'); label.textContent = `나 · ${new Date(turn.createdAt).toLocaleString('ko-KR')}`;
    const text = document.createElement('p'); text.textContent = turn.goal;
    user.append(label, text); root.append(user);
    const answer = document.createElement('div'); answer.className = 'turn-card assistant';
    const meta = document.createElement('small'); meta.textContent = `AI · ${statusText(turn.status, turn.queuePosition) || turn.status}`;
    const summary = document.createElement('p'); summary.textContent = turn.summary || turn.error || (turn.status === 'running' ? '작업 중...' : '결과 대기 중');
    const open = document.createElement('button'); open.type = 'button'; open.textContent = '진행 기록·결과 보기';
    open.addEventListener('click', async () => { currentRunId = turn.runId; await poll(); selectTab('events'); });
    answer.append(meta, summary, open); root.append(answer);
  }
  root.scrollTop = root.scrollHeight;
}

function chatCard(chat) {
  const button = document.createElement('button'); button.type = 'button'; button.className = 'chat-card';
  button.classList.toggle('active', chat.id === currentChat?.id);
  const title = document.createElement('strong'); title.textContent = chat.title;
  const detail = document.createElement('small');
  detail.textContent = `${chat.turns}개 요청${chat.status ? ` · ${statusText(chat.status, chat.queuePosition)}` : ''}`;
  button.append(title, detail);
  button.addEventListener('click', () => selectChat(chat.id));
  return button;
}

async function loadProjects() {
  const root = byId('project-list');
  try {
    const data = await request('/api/projects'); root.replaceChildren();
    byId('max-concurrent').textContent = maxConcurrentRuns;
    if (!data.projects.length) { root.textContent = '등록된 프로젝트가 없습니다. 위에서 폴더를 등록하세요.'; return data.projects; }
    for (const project of data.projects) {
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
          byId('goal').value = '';
          message('새 채팅을 만들었습니다.', true);
        } catch (error) { message(error.message); }
      });
      card.append(newChat);
      const chatsRoot = document.createElement('div'); chatsRoot.className = 'project-chats';
      if (!project.chats.length) { chatsRoot.innerHTML = '<p class="empty">아직 채팅이 없습니다.</p>'; }
      else for (const chat of project.chats) chatsRoot.append(chatCard(chat));
      card.append(chatsRoot);
      root.append(card);
    }
    return data.projects;
  } catch (error) { root.textContent = error.message; return []; }
}

async function loadLegacyRuns() {
  const root = byId('legacy-list');
  try {
    const data = await request('/api/runs'); root.replaceChildren();
    const runs = data.runs.filter(run => !run.chatId).slice(0, 12);
    if (!runs.length) { root.textContent = '이전 방식의 실행 기록이 없습니다.'; return; }
    for (const run of runs) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'chat-card';
      const title = document.createElement('strong'); title.textContent = run.goal.slice(0, 65);
      const detail = document.createElement('small'); detail.textContent = `${run.status} · ${new Date(run.createdAt).toLocaleString('ko-KR')}`;
      button.append(title, detail);
      button.addEventListener('click', async () => {
        currentChat = null; currentState = null; currentRunId = run.id;
        byId('current-chat-label').textContent = '이전 실행 기록 · 이어서 대화하려면 새 채팅을 만드세요.';
        byId('conversation').textContent = run.goal;
        await poll();
      });
      root.append(button);
    }
  } catch (error) { root.textContent = error.message; }
}

async function selectChat(id) {
  try {
    const chat = await request(`/api/chats/${id}`);
    currentChat = chat;
    currentRunId = chat.turns.at(-1)?.runId ?? null;
    currentState = null;
    byId('current-chat-label').textContent = `${chat.title} · ${chat.workspaceRoot}${chat.readOnly ? ' · 읽기 전용' : ' · 결과 반영'}`;
    renderConversation(chat);
    await loadFiles();
    if (currentRunId) {
      await poll();
      if (currentState) {
        byId('workflow').value = currentState.request.workflow;
        setWorkflowUi(false);
        const keys = roleKeys(currentState.request.workflow);
        for (const [index, slot] of ['head', 'slot-a', 'slot-b'].entries()) {
          const key = keys[index];
          const provider = currentState.request.roles[key] ??
            (key === 'workerA' ? currentState.request.roles.builder : currentState.request.roles.reviewer);
          if (provider) byId(slot).value = provider;
          byId(`${slot}-model`).value = currentState.request.models?.[key] ?? '';
          loadModels(slot);
        }
        byId('rounds').value = currentState.request.rounds;
        byId('round-value').textContent = `${currentState.request.rounds}회`;
      }
    } else renderNodes(null);
    await loadProjects();
  } catch (error) { message(error.message); }
}

function roleForStage(stage = '') {
  if (stage === 'plan' || stage.includes('merged') || stage.includes('head_final')) return 'head';
  if (stage.includes('builder') || stage.includes('worker_a') || stage === 'proposal_a') return 'slot-a';
  if (stage.includes('reviewer') || stage.includes('worker_b') || stage === 'proposal_b') return 'slot-b';
  return null;
}

function renderNodes(state) {
  const workflow = state?.request?.workflow ?? byId('workflow').value;
  const keys = roleKeys(workflow);
  const values = state?.request?.roles ?? roleValues().roles;
  for (const [index, slot] of ['head', 'slot-a', 'slot-b'].entries()) {
    const key = keys[index];
    const provider = values[key] ?? (key === 'workerA' ? values.builder : values.reviewer);
    const model = state?.request?.models?.[key] ?? byId(`${slot}-model`).value.trim();
    byId(`${slot}-name`).textContent = `${names[provider] ?? provider ?? '—'}${model ? ` · ${model}` : ''}`;
    const active = state?.status === 'running' && roleForStage(state.stage) === slot;
    document.querySelector(`[data-role="${slot}"]`).classList.toggle('active', active);
    byId(`${slot}-state`).textContent = active ? '작업 중' : '대기';
  }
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
  byId('start').disabled = state.status === 'running';
  renderNodes(state); renderEvents(state.events); renderOutputs(state);
}

async function poll() {
  if (!currentRunId) return;
  try {
    const previousStatus = currentState?.status;
    const state = await request(`/api/runs/${encodeURIComponent(currentRunId)}`);
    renderState(state);
    if (previousStatus && previousStatus !== state.status && currentChat) {
      currentChat = await request(`/api/chats/${currentChat.id}`);
      renderConversation(currentChat);
      loadProjects();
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
  const { roles, models } = roleValues();
  const body = { goal: byId('goal').value, workflow: byId('workflow').value, roles, models,
    rounds: Number(byId('rounds').value), selectedFiles: [...selectedPaths],
    mock: byId('mock').checked, externalTransfer: byId('transfer').checked };
  try {
    const result = await request(`/api/chats/${currentChat.id}/messages`, { method: 'POST', body: JSON.stringify(body) });
    currentRunId = result.id;
    byId('goal').value = '';
    byId('transfer').checked = false;
    await selectChat(currentChat.id);
    selectTab('events');
    const started = body.mock ? '모의 실행을 시작했습니다.' : '선택 자료와 채팅 요약을 AI 서비스에 보내는 작업을 시작했습니다.';
    const queued = '같은 프로젝트나 동시 실행 한도 때문에 대기열에 추가되었습니다. 순서대로 자동 실행됩니다.';
    message(result.status === 'queued' ? queued : started, true);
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
byId('file-search').addEventListener('input', renderFileList);
byId('workflow').addEventListener('change', () => setWorkflowUi(true));
byId('rounds').addEventListener('input', () => { byId('round-value').textContent = `${byId('rounds').value}회`; });
byId('mock').addEventListener('change', () => {
  byId('transfer-line').classList.toggle('hidden', byId('mock').checked);
  byId('transfer').checked = false;
});
for (const slot of ['head', 'slot-a', 'slot-b']) {
  byId(slot).addEventListener('change', () => { byId(`${slot}-model`).value = ''; loadModels(slot); renderNodes(null); });
  byId(`${slot}-model`).addEventListener('input', () => { if (!currentState) renderNodes(null); });
}
for (const tab of document.querySelectorAll('.tab')) tab.addEventListener('click', () => selectTab(tab.dataset.tab));

async function refreshHealth(firstLoad = false) {
  try {
    const health = await request('/api/health');
    maxSelectedFiles = health.maxSelectedFiles;
    maxConcurrentRuns = health.maxConcurrentRuns ?? 2;
    providers = health.providers;
    if (firstLoad) byId('workspace-path').value = health.sourceRoot;
    byId('rounds').max = health.maxRounds;
    byId('connection').textContent = '서버 연결됨';
    byId('transfer-line').classList.add('hidden');
    // Never reset user-selected roles/models on a (re)connect; only the very
    // first load seeds defaults. Reconnecting after an outage must preserve choices.
    populateProviders(firstLoad);
    for (const slot of ['head', 'slot-a', 'slot-b']) loadModels(slot);
    return true;
  } catch (error) {
    providers = null;
    byId('connection').textContent = `서버 연결 오류 · ${error.message}`;
    populateProviders(firstLoad);
    return false;
  }
}

async function initialize() {
  // Populate the role selects immediately so they are never blank, even before
  // the first health check resolves (or if it fails outright).
  populateProviders();
  const connected = await refreshHealth(true);
  try {
    await loadProjects();
    await loadLegacyRuns();
    const chats = await request('/api/chats');
    if (chats.chats.length) await selectChat(chats.chats[0].id);
    else await loadFiles();
  } catch (error) { message(error.message); }
  if (!connected) message('서버에 연결하지 못했습니다. 연결이 복구되면 자동으로 갱신됩니다.');
}

setInterval(poll, 2000);
setInterval(loadProjects, 15000);
setInterval(loadLegacyRuns, 30000);
// Keep polling regardless of current connection state, so a server failure
// after a successful connection is detected and reflected, not just outages
// before the first successful connection.
setInterval(() => { refreshHealth(); }, 5000);
initialize();
