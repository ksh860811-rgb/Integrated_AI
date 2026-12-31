const byId = id => document.getElementById(id);
const form = byId('run-form');
let currentRunId = null;
let currentState = null;
let sourceFiles = [];
let maxSelectedFiles = 3;
let selectedPaths = new Set();

async function request(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) } });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  return data;
}

function setMessage(message, good = false) {
  const element = byId('form-message');
  element.textContent = message;
  element.style.color = good ? '#8ce3cd' : '#ffae82';
}

function selectedFiles() {
  return [...selectedPaths];
}

function renderFileList() {
  const list = byId('file-list');
  const search = byId('file-search').value.toLowerCase();
  list.replaceChildren();
  const filtered = sourceFiles.filter(item => item.path.toLowerCase().includes(search)).slice(0, 150);
  if (!filtered.length) { const span = document.createElement('span'); span.className = 'muted'; span.textContent = '선택 가능한 파일이 없습니다.'; list.append(span); return; }
  for (const item of filtered) {
    const label = document.createElement('label'); label.className = 'file-item';
    const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.value = item.path;
    checkbox.checked = selectedPaths.has(item.path);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selectedPaths.add(item.path); else selectedPaths.delete(item.path);
      const count = selectedPaths.size;
      const limit = byId('task-type').value === 'presentation' ? 1 : maxSelectedFiles;
      if (count > limit) { checkbox.checked = false; selectedPaths.delete(item.path); setMessage(`선택 파일은 최대 ${limit}개입니다.`); }
      else setMessage(`${count}개 파일 선택됨`, true);
    });
    const info = document.createElement('span'); info.textContent = item.path;
    const size = document.createElement('small'); size.textContent = `${Math.ceil(item.bytes / 1024)} KB`;
    info.append(size); label.append(checkbox, info); list.append(label);
  }
}

async function loadFiles() {
  const type = byId('task-type').value;
  selectedPaths = new Set();
  byId('file-list').textContent = '파일 목록을 읽는 중...';
  try {
    const data = await request(`/api/source-files?type=${encodeURIComponent(type)}`);
    sourceFiles = data.files;
    renderFileList();
  } catch (error) { byId('file-list').textContent = error.message; }
}

function roleForStage(stage) {
  if (stage === 'plan' || stage === 'merged') return 'head';
  if (stage.includes('builder') || stage === 'proposal_a') return 'builder';
  if (stage.includes('reviewer') || stage === 'proposal_b') return 'reviewer';
  return null;
}

function formatDuration(from, to = Date.now()) {
  const seconds = Math.max(0, Math.floor((to - new Date(from).getTime()) / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function renderNodes(state) {
  const roles = state?.request?.roles ?? { head: byId('head').value, builder: byId('builder').value, reviewer: byId('reviewer').value };
  for (const role of ['head', 'builder', 'reviewer']) {
    byId(`${role}-name`).textContent = roles[role] === 'codex' ? 'Codex' : 'Claude';
    const node = document.querySelector(`[data-role=${role}]`);
    const active = state?.status === 'running' && roleForStage(state.stage) === role;
    node.classList.toggle('active', active);
    byId(`${role}-state`).textContent = active ? '작업 중' : (state?.events?.some(event => roleForStage(event.stage) === role && event.kind === 'complete') ? '완료 · 대기' : '대기');
  }
}

function renderEvents(events = []) {
  const root = byId('events'); root.replaceChildren();
  if (!events.length) { const p = document.createElement('p'); p.className = 'empty'; p.textContent = '아직 기록이 없습니다.'; root.append(p); return; }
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
  if (!state.outputFiles?.length) { const p = document.createElement('p'); p.className = 'empty'; p.textContent = '검토를 통과하면 새 결과 파일이 이곳에 나타납니다.'; root.append(p); return; }
  for (const file of state.outputFiles) {
    const link = document.createElement('a'); link.className = 'output-card';
    link.href = `/api/runs/${encodeURIComponent(state.id)}/files/${encodeURIComponent(file.path)}`;
    link.textContent = `↓ ${file.path}`;
    const detail = document.createElement('small'); detail.textContent = `${Math.ceil(file.bytes / 1024)} KB · 원본 파일과 별도 저장`;
    link.append(detail); root.append(link);
  }
}

function renderState(state) {
  currentState = state;
  currentRunId = state.id;
  byId('run-id').textContent = state.id;
  byId('run-status').textContent = ({ queued:'대기', running:'작업 중', completed:'완료', failed:'오류', stopped:'중단', interrupted:'중단', needs_review:'검토 필요' })[state.status] ?? state.status;
  byId('run-status').className = `status-pill ${state.status}`;
  byId('stage-line').textContent = state.error || `${state.stage} · ${state.progress?.provider ?? '작업 진행 중'}`;
  byId('metric-stage').textContent = state.stage;
  byId('metric-round').textContent = `${state.round} / ${state.request.rounds}`;
  byId('metric-update').textContent = new Date(state.progress?.at ?? state.updatedAt).toLocaleTimeString('ko-KR');
  byId('elapsed').textContent = formatDuration(state.createdAt, state.status === 'running' ? Date.now() : new Date(state.updatedAt).getTime());
  byId('stop').disabled = state.status !== 'running';
  byId('resume').disabled = !['failed', 'stopped', 'interrupted'].includes(state.status);
  byId('start').disabled = state.status === 'running';
  if (state.progress && state.status === 'running') {
    byId('stage-line').textContent += ` · stdout ${state.progress.stdoutBytes} / stderr ${state.progress.stderrBytes} B`;
  }
  renderNodes(state); renderEvents(state.events); renderOutputs(state);
}

async function poll() {
  if (!currentRunId) return;
  try { renderState(await request(`/api/runs/${encodeURIComponent(currentRunId)}`)); }
  catch (error) { setMessage(error.message); }
}

async function loadHistory() {
  const root = byId('history');
  try {
    const data = await request('/api/runs'); root.replaceChildren();
    if (!data.runs.length) { const p = document.createElement('p'); p.className = 'empty'; p.textContent = '이전 실행이 없습니다.'; root.append(p); return; }
    for (const run of data.runs) {
      const button = document.createElement('button'); button.className = 'history-card';
      button.textContent = `${run.status} · ${run.goal.slice(0, 65)}`;
      const detail = document.createElement('small'); detail.textContent = `${new Date(run.createdAt).toLocaleString('ko-KR')} · ${run.id}`;
      button.append(detail); button.addEventListener('click', async () => { currentRunId = run.id; await poll(); selectTab('events'); });
      root.append(button);
    }
  } catch (error) { root.textContent = error.message; }
}

function selectTab(tab) {
  for (const button of document.querySelectorAll('.tab')) button.classList.toggle('active', button.dataset.tab === tab);
  for (const name of ['events', 'outputs', 'history']) byId(`${name}-panel`).classList.toggle('hidden', name !== tab);
  if (tab === 'history') loadHistory();
}

form.addEventListener('submit', async event => {
  event.preventDefault(); setMessage('요청을 확인하는 중...', true);
  const body = { goal: byId('goal').value, workflow: byId('workflow').value, taskType: byId('task-type').value,
    roles: { head: byId('head').value, builder: byId('builder').value, reviewer: byId('reviewer').value },
    rounds: Number(byId('rounds').value), selectedFiles: selectedFiles(), mock: byId('mock').checked,
    externalTransfer: byId('transfer').checked };
  try {
    const result = await request('/api/runs', { method: 'POST', body: JSON.stringify(body) });
    currentRunId = result.id; await poll(); selectTab('events');
    setMessage(body.mock ? '모의 실행을 시작했습니다.' : '선택한 자료의 추출 텍스트를 AI 서비스에 전달하는 실행을 시작했습니다.', true);
    loadHistory();
  } catch (error) { setMessage(error.message); }
});

byId('stop').addEventListener('click', async () => { try { await request(`/api/runs/${currentRunId}/stop`, { method:'POST' }); await poll(); } catch (error) { setMessage(error.message); } });
byId('resume').addEventListener('click', async () => { try { await request(`/api/runs/${currentRunId}/resume`, { method:'POST' }); await poll(); } catch (error) { setMessage(error.message); } });
byId('file-search').addEventListener('input', renderFileList);
byId('task-type').addEventListener('change', loadFiles);
byId('rounds').addEventListener('input', () => { byId('round-value').textContent = `${byId('rounds').value}회`; });
byId('mock').addEventListener('change', () => { byId('transfer-line').classList.toggle('hidden', byId('mock').checked); byId('transfer').checked = false; });
for (const role of ['head', 'builder', 'reviewer']) byId(role).addEventListener('change', () => { if (!currentState) renderNodes(null); });
for (const tab of document.querySelectorAll('.tab')) tab.addEventListener('click', () => selectTab(tab.dataset.tab));

async function initialize() {
  try {
    const health = await request('/api/health');
    maxSelectedFiles = health.maxSelectedFiles;
    byId('rounds').max = health.maxRounds;
    byId('connection').textContent = '서버 연결됨';
    byId('transfer-line').classList.add('hidden');
    await loadFiles(); await loadHistory(); renderNodes(null);
  } catch (error) { byId('connection').textContent = '서버 연결 오류'; setMessage(error.message); }
}
setInterval(poll, 2000);
setInterval(loadHistory, 15000);
initialize();
