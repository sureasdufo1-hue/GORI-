import {attentionFor, fileKindLabel, nextStep, reviewSections} from './workflow.mjs';
import {
  actionButton, actionLabel, activeStates, badge, byId, checkStatusFor,
  dateFormat, decisionLabel, diffView, fileList, fileSummary, formatBytes,
  formatDate, messageOf, node, notice, operationLabel, projectName,
  projectStatusFor, put, resultLine, scopeLabel, statusFor
} from './labels.mjs';
import {createApiClient, sessionEndpoint} from './api.mjs';
import {renderLedgerView} from './audit-view.mjs';
import {checkIdentity, failedChecks, renderChecksView} from './checks-view.mjs';

const view = {
  connection: byId('connection-status'), list: byId('session-list'), start: byId('start-panel'),
  form: byId('start-form'), source: byId('source'), request: byId('request'),
  plan: byId('plan-result'), startButton: byId('start-session'), empty: byId('empty-state'),
  session: byId('session-view'), ledger: byId('audit-ledger'), approvals: byId('approval-list'),
  dialog: byId('action-dialog')
};

const state = {
  token: null, connected: false, sessions: [], selected: null, detail: null, startingView: false, filter: 'all', tab: 'changes',
  busy: null, preview: null, previewing: false, starting: false, records: new Map(),
  projects: [], projectBusy: false, projectGeneration: 0, managementAt: 0, managementWork: null
};
let refreshWork;
let detailGeneration = 0;
let railSignature = '';
let homeSignature = '';
let ledgerSignature = '';
let approvalSignature = '';
let resultsSignature = '';
let checksSignature = '';
let resolveConfirmation;
let restoreSelection = true;
const lastSessionKey = 'hookai.lastSession';
const api = createApiClient(() => state.token, () => { state.token = null; });

function checksFor(record) {
  return state.detail?.checks || record.checks || record.review?.checks || {status: 'not-run', files: []};
}

function localRecord(id = state.selected) {
  if (!state.records.has(id)) state.records.set(id, {});
  return state.records.get(id);
}

function setConnection(label, tone) {
  state.connected = tone === 'success';
  put('connection-status', label);
  view.connection.dataset.tone = tone;
}

function updateProjectControls() {
  const selected = state.projects.find(project => project.id === byId('saved-project-select').value);
  const disabled = state.projectBusy || state.starting || !state.token;
  byId('use-saved-project').disabled = disabled || !selected;
  byId('remove-saved-project').disabled = disabled || !selected;
  byId('save-project').disabled = disabled || !view.source.value.trim();
  byId('saved-project-select').disabled = state.projectBusy || state.starting;
  put('saved-project-path', selected?.source || '');
}

function renderProjects() {
  const select = byId('saved-project-select'),selected = select.value;
  const placeholder = node('option', '', state.projects.length ? '프로젝트를 선택하세요.' : '저장한 프로젝트가 없습니다.');
  placeholder.value = '';
  select.replaceChildren(placeholder, ...state.projects.map(project => {
    const option = node('option', '', projectName(project) + ' / ' + project.source);
    option.value = project.id;return option;
  }));
  if (state.projects.some(project => project.id === selected)) select.value = selected;
  updateProjectControls();
  renderHome();
}

function invalidatePlan() {
  state.preview = null;view.plan.hidden = true;put('plan-status', '작업 범위를 다시 확인하세요.');
  updateStartControls();
}

async function saveProjectDefaults() {
  if (state.projectBusy || state.starting || !state.token || !view.source.reportValidity() || !view.source.value.trim()) return;
  const input = planInput();
  input.scope ||= {version: 'scope/1', protectedPaths: [], excludePaths: [], contextPaths: []};
  state.projectBusy = true;state.projectGeneration++;updateProjectControls();notice('project-feedback', '프로젝트 설정을 저장하는 중입니다.');
  try {
    const project = await api('/api/projects', input);
    state.projects = [project, ...state.projects.filter(item => item.id !== project.id)];
    view.source.value = project.source;
    renderProjects();byId('saved-project-select').value = project.id;
    if (state.preview && state.preview.key !== planKey()) invalidatePlan();
    notice('project-feedback', '프로젝트와 기본 범위를 저장했습니다.', 'success');
  } catch (error) { notice('project-feedback', messageOf(error), 'error'); }
  finally { state.projectBusy = false;updateProjectControls(); }
}

function useSavedProject() {
  if (state.projectBusy || state.starting) return;
  const project = state.projects.find(item => item.id === byId('saved-project-select').value);
  if (!project) return;
  view.source.value = project.source;
  for (const [id,key] of [['protected-paths','protectedPaths'],['excluded-paths','excludePaths'],['context-paths','contextPaths']]) {
    byId(id).value = (project.scope?.[key] || []).join('\n');
  }
  view.form.querySelector('.scope-options').open = false;
  invalidatePlan();updateProjectControls();
  notice('project-feedback', '저장한 경로와 기본 범위를 불러왔습니다. 작업 범위를 확인한 뒤 세션을 시작하세요.');
}

async function removeSavedProject() {
  const project = state.projects.find(item => item.id === byId('saved-project-select').value);
  if (!project || state.projectBusy || state.starting || view.dialog.open) return;
  if (!await ask('목록에서 제거', project.source + '\n저장한 목록에서만 제거합니다. 프로젝트 파일과 기존 세션은 유지됩니다.')) return;
  state.projectBusy = true;state.projectGeneration++;updateProjectControls();
  try {
    await api('/api/projects/' + encodeURIComponent(project.id) + '/remove', {});
    state.projects = state.projects.filter(item => item.id !== project.id);renderProjects();
    notice('project-feedback', '저장한 목록에서 제거했습니다. 프로젝트 파일과 세션은 유지됩니다.', 'success');
  } catch (error) { notice('project-feedback', messageOf(error), 'error'); }
  finally { state.projectBusy = false;updateProjectControls(); }
}

function renderStorage(report) {
  const {usage,disk} = report;
  put('storage-summary', '세션 ' + usage.sessions + '개, 파일 ' + usage.files + '개');
  const values = node('dl', 'storage-values');
  for (const [label,value] of [[usage.complete ? '세션 저장 크기' : '집계한 저장 크기', formatBytes(usage.bytes)],
    ['디스크 여유 공간', formatBytes(disk.freeBytes)], ['디스크 전체', formatBytes(disk.totalBytes)]]) {
    const item = node('div');item.append(node('dt', '', label), node('dd', '', value));values.append(item);
  }
  const roots = node('details', 'storage-roots');
  roots.append(node('summary', '', '관리 폴더 위치'), node('p', '', '관리 데이터'), node('code', '', report.managedRoot),
    node('p', '', '세션 저장소'), node('code', '', report.sessionStorage));
  byId('storage-report').replaceChildren(values, roots);
  notice('storage-feedback', !usage.complete ? '한도 또는 지원하지 않는 항목으로 일부만 집계했습니다. 제외한 항목 ' + usage.skipped + '개.'
    : disk.status !== 'available' ? '디스크 여유 공간을 확인하지 못했습니다.' : '', 'attention');
}

function refreshManagement(force = false) {
  if (state.managementWork) return state.managementWork;
  if (!force && Date.now() - state.managementAt < 30000) return;
  const projectGeneration = state.projectGeneration;
  state.managementAt = Date.now();byId('refresh-storage').disabled = true;
  state.managementWork = Promise.allSettled([api('/api/projects'), api('/api/storage')]).then(([projects,storage]) => {
    if (projects.status === 'fulfilled' && Array.isArray(projects.value.projects) && projectGeneration === state.projectGeneration) {
      state.projects = projects.value.projects;renderProjects();
    } else if (projects.status === 'rejected') notice('project-feedback', '저장한 프로젝트를 불러오지 못했습니다. ' +
      (projects.status === 'rejected' ? messageOf(projects.reason) : ''), 'error');
    if (storage.status === 'fulfilled') renderStorage(storage.value);
    else notice('storage-feedback', messageOf(storage.reason), 'error');
  }).finally(() => {state.managementWork = null;byId('refresh-storage').disabled = false;});
  return state.managementWork;
}

function renderRail() {
  const signature = JSON.stringify([state.sessions, state.selected, state.startingView]);
  if (signature === railSignature) return;
  railSignature = signature;
  const focusId = document.activeElement?.dataset.sessionId;
  view.list.replaceChildren(...state.sessions.map(session => {
    const item = node('li', 'session-item');
    const select = node('button', 'session-select');
    select.type = 'button';
    select.dataset.sessionId = session.sessionId;
    if (!state.startingView && state.selected === session.sessionId) select.setAttribute('aria-current', 'true');
    const name = node('strong', '', projectName(session));
    const request = node('span', 'rail-preview', session.request || session.sessionId.slice(0, 8));
    const status = node('span', 'rail-state');
    status.append(badge(...statusFor(session)), node('span', '', formatDate(session.startedAt)));
    select.append(name, request, status);
    item.append(select);
    return item;
  }));
  put('session-count', String(state.sessions.length));
  byId('session-list-note').hidden = state.sessions.length > 0;
  put('session-list-note', '아직 등록된 세션이 없습니다.');
  if (focusId) {
    const focused = [...view.list.querySelectorAll('button')].find(button => button.dataset.sessionId === focusId);
    focused?.focus({preventScroll: true});
  }
}

function renderHome() {
  const recent = new Map();
  for (const session of state.sessions) if (session.source && !recent.has(session.source)) recent.set(session.source, session);
  const saved = new Map(state.projects.map(project => [project.source, project]));
  const projects = [...saved.values(), ...[...recent.values()].filter(project => !saved.has(project.source))].slice(0, 12);
  const attention = state.sessions.map(session => ({session, flag: attentionFor(session)}))
    .filter(entry => entry.flag).sort((a, b) => a.flag[1] - b.flag[1]);
  const idle = state.connected && !attention.length && !state.sessions.some(session =>
    activeStates.has(session.status) || session.status === 'unavailable');
  const signature = JSON.stringify([projects, attention, idle]);
  if (signature === homeSignature) return;
  homeSignature = signature;
  byId('home-mascot').hidden = !idle;
  byId('home-attention').hidden = attention.length === 0;
  byId('open-start').classList.toggle('primary', attention.length === 0);
  put('home-description', idle ? '실행 중인 작업이 없습니다. 프로젝트를 열어 시작하세요.'
    : '프로젝트를 열어 새 작업을 시작하거나 진행 중인 세션을 확인하세요.');
  const focus = document.activeElement;
  const actionKey = focus?.dataset.projectId || focus?.dataset.projectSource || focus?.dataset.homeSession;
  function homeRow(button) {
    const row = node('li');
    row.append(button);
    return row;
  }
  byId('home-project-list').replaceChildren(...projects.map(project => {
    const button = node('button', 'home-link');
    button.type = 'button';
    if (project.id) button.dataset.projectId = project.id;
    else button.dataset.projectSource = project.source;
    const copy = node('span', 'home-copy');
    copy.append(node('strong', '', projectName(project)), node('code', '', project.source));
    button.append(copy, node('span', 'home-link-action', '새 작업'));
    return homeRow(button);
  }));
  byId('home-attention-list').replaceChildren(...attention.map(({session, flag}) => {
    const button = node('button', 'home-link');
    button.type = 'button';
    button.dataset.homeSession = session.sessionId;
    const copy = node('span', 'home-copy');
    copy.append(node('strong', '', projectName(session)), node('span', '', session.request || formatDate(session.startedAt)));
    button.append(copy, badge(flag[0], 'warning'));
    return homeRow(button);
  }));
  byId('home-projects-empty').hidden = projects.length > 0;
  if (actionKey) {
    [...view.empty.querySelectorAll('.home-link')].find(button =>
      [button.dataset.projectId, button.dataset.projectSource, button.dataset.homeSession].includes(actionKey))?.focus({preventScroll: true});
  }
}

function renderVisibility() {
  view.start.hidden = !state.startingView;
  view.session.hidden = state.startingView || !state.selected;
  view.empty.hidden = state.startingView || Boolean(state.selected);
  if (view.empty.hidden) byId('open-home').removeAttribute('aria-current');
  else byId('open-home').setAttribute('aria-current', 'page');
  renderRail();
  renderHome();
}

function pathList(id) {
  return byId(id).value.split(/\r?\n/).filter(Boolean);
}

function planInput() {
  const scope = {
    version: 'scope/1',
    protectedPaths: pathList('protected-paths'),
    excludePaths: pathList('excluded-paths'),
    contextPaths: pathList('context-paths')
  };
  const input = {source: view.source.value.trim()};
  if (scope.protectedPaths.length || scope.excludePaths.length || scope.contextPaths.length) input.scope = scope;
  return input;
}

function planKey() { return JSON.stringify(planInput()); }

function updateStartControls() {
  const ready = state.preview?.key === planKey();
  const previewButton = byId('preview-plan');
  previewButton.disabled = state.previewing || state.starting || !state.token || !view.source.value.trim();
  previewButton.classList.toggle('primary', !ready);
  put('preview-plan', ready ? '작업 범위 다시 확인' : '작업 범위 미리보기');
  view.startButton.disabled = !ready ||
    !view.request.value.trim() || state.starting || !state.token;
  view.request.disabled = !ready || state.starting;
  byId('request-step').hidden = !ready;
  const current = ready ? 'stage-request' : view.source.value.trim() ? 'stage-scope' : 'stage-project';
  for (const id of ['stage-project','stage-scope','stage-request']) {
    if (id === current) byId(id).setAttribute('aria-current', 'step');
    else byId(id).removeAttribute('aria-current');
  }
  updateProjectControls();
}

function renderPlan(plan) {
  const counts = {editable: 0, protected: 0, excluded: 0};
  const entries = Array.isArray(plan.entries) ? plan.entries : [];
  const table = node('table', 'plan-table');
  const head = node('thead');
  const header = node('tr');
  for (const text of ['경로', '접근 범위']) {
    const cell = node('th', '', text);
    cell.scope = 'col';
    header.append(cell);
  }
  head.append(header);
  const body = node('tbody');
  for (const entry of entries) {
    if (Object.hasOwn(counts, entry.access)) counts[entry.access]++;
    const row = node('tr');
    const file = node('td');
    file.append(node('code', '', entry.path));
    const mode = node('td', '', (scopeLabel[entry.access] || '확인 필요') + (entry.contextRead ? ' / 읽기 허용' : ''));
    row.append(file, mode);
    body.append(row);
  }
  table.append(head, body);
  const summary = '수정 가능 ' + counts.editable + '개, 보호 ' + counts.protected + '개, 제외 ' + counts.excluded + '개';
  view.plan.replaceChildren(node('p', 'plan-counts', summary));
  if (entries.length) {
    const paths = node('details', 'plan-paths');
    paths.append(node('summary', '', '파일별 범위 보기'), table);
    view.plan.append(paths);
  }
  view.plan.hidden = false;
}

function openStart() {
  restoreSelection = false;
  state.startingView = true;
  renderVisibility();
  updateStartControls();
  view.source.focus();
}

async function previewPlan() {
  if (!view.source.reportValidity() || !view.source.value.trim() || state.previewing) return;
  const key = planKey();
  state.previewing = true;
  state.preview = null;
  view.plan.hidden = true;
  put('plan-status', '작업 범위를 확인하는 중입니다.');
  notice('start-feedback', '');
  updateStartControls();
  try {
    const result = await api('/api/project/plan', planInput());
    if (key !== planKey()) {
      put('plan-status', '변경된 작업 범위를 다시 확인하세요.');
      return;
    }
    if (typeof result.planId !== 'string' || !result.planId) throw new Error('작업 범위 확인 ID를 받지 못했습니다.');
    state.preview = {key, result};
    renderPlan(result);
    put('plan-status', '작업 범위를 확인했습니다.');
  } catch (error) {
    put('plan-status', '');
    notice('start-feedback', messageOf(error), 'error');
  } finally {
    state.previewing = false;
    updateStartControls();
    if (state.preview?.key === key && state.startingView && document.activeElement === byId('preview-plan')) {
      view.request.focus();
    }
  }
}

async function startSession(event) {
  event.preventDefault();
  if (view.startButton.disabled || !view.form.reportValidity()) return;
  const payload = {...planInput(), request: view.request.value, planId: state.preview.result.planId};
  state.starting = true;
  updateStartControls();
  notice('start-feedback', '권한을 확인하고 세션을 준비하는 중입니다.');
  try {
    const result = await api('/api/sessions', payload);
    if (!result.session?.sessionId) throw new Error('생성된 세션의 ID를 받지 못했습니다.');
    if (!state.sessions.some(session => session.sessionId === result.session.sessionId)) {
      state.sessions = [result.session, ...state.sessions];
    }
    view.form.reset();
    state.preview = null;
    view.plan.hidden = true;
    put('plan-status', '');
    notice('start-feedback', '');
    selectSession(result.session.sessionId);
    localRecord(result.session.sessionId).feedback = ['세션을 시작했습니다.', 'success'];
    renderSession();
    void refresh();
  } catch (error) {
    if (/stale|범위.*변경/i.test(error.message)) {
      state.preview = null;
      view.plan.hidden = true;
      put('plan-status', '작업 범위를 다시 확인하세요.');
    }
    notice('start-feedback', messageOf(error), 'error');
  } finally {
    state.starting = false;
    updateStartControls();
  }
}

function renderLedger(events) {
  const key = JSON.stringify([state.selected, state.filter, events]);
  if (key === ledgerSignature) return;
  ledgerSignature = key;
  renderLedgerView(view.ledger, state.selected, state.filter, events);
}

function renderApprovals(approvals, session, loaded) {
  const pending = approvals.filter(item => item.status === 'pending');
  const disabled = !state.connected || !state.token || !loaded || Boolean(state.busy) ||
    session.stopRequested || !activeStates.has(session.status);
  const approvalBlocked = disabled || session.errorCode === 'BASELINE_INTEGRITY';
  const key = JSON.stringify([state.selected, pending, disabled, approvalBlocked]);
  if (key === approvalSignature) return;
  approvalSignature = key;
  byId('approval-panel').hidden = pending.length === 0;
  view.approvals.replaceChildren(...pending.map(record => {
    const {request} = record;
    const section = node('section', 'approval-card');
    const heading = node('div', 'approval-heading');
    const label = operationLabel[request?.operation] || request?.operation || '파일 작업';
    heading.append(node('h3', '', label + ' 승인 요청'), node('time', 'ledger-time', '만료 ' + formatDate(record.expiresAt, timeFormat)));
    const details = node('dl', 'approval-details');
    const path = node('dd', 'approval-path');
    path.append(node('code', '', request?.path || '경로 없음'));
    details.append(node('dt', '', request?.destination ? '현재 경로' : '대상 파일'), path);
    if (request?.destination) {
      const destination = node('dd', 'approval-path');
      destination.append(node('code', '', request.destination));
      details.append(node('dt', '', '이동할 경로'), destination);
    }
    details.append(node('dt', '', '적용 범위'), node('dd', '', '작업 사본 · 이 요청 1건'));
    const buttons = node('div', 'button-group approval-decisions');
    const dataset = {approvalId: record.approvalId};
    buttons.append(actionButton('approve', '승인', dataset, approvalBlocked),
      actionButton('deny', '거절', dataset, disabled));
    section.append(heading, details, buttons);
    return section;
  }));
}

function renderReviewedPatch(review, result, record) {
  const files = reviewSections(result.patch, result.files);
  if (!files.length) {
    review.append(diffView(result.patch, '최종 diff'));
    return;
  }
  const split = node('div', 'review-split');
  const filePanel = node('div', 'review-navigation');
  const listing = node('ul', 'review-files');
  listing.id = 'review-file-list';
  listing.setAttribute('aria-label', '검토할 변경 파일');
  const selected = record.reviewPath === '' ? null : files.find(file => file.path === record.reviewPath) || files[0];
  for (const file of [...files, {path: ''}]) {
    const row = node('li');
    const button = node('button', 'review-file');
    button.type = 'button';
    button.dataset.reviewFile = file.path;
    button.setAttribute('aria-controls', 'review-file-diff');
    button.setAttribute('aria-pressed', String(file.path === (selected?.path || '')));
    button.append(node(file.path ? 'code' : 'span', '', file.path || '전체 diff'));
    if (file.kind) button.append(node('span', 'file-kind', fileKindLabel[file.kind] || '변경'));
    row.append(button);
    listing.append(row);
  }
  filePanel.append(node('p', 'file-counts', fileSummary(files)), listing);
  const pane = node('div', 'review-diff-pane');
  pane.id = 'review-file-diff';
  pane.append(node('h3', 'review-file-title', selected?.path || '전체 diff'),
    diffView(selected?.patch || result.patch, selected ? '선택한 파일 diff' : '최종 diff'));
  split.append(filePanel, pane);
  review.append(split);
}

function renderChecks(checks) {
  const key = JSON.stringify([state.selected, checks]);
  if (key === checksSignature) return;
  checksSignature = key;
  renderChecksView(checks);
}

function renderResults(record, artifacts, canAct) {
  const accepted = record.acceptedReview?.commit === artifacts.commit?.commit ? record.acceptedReview : null;
  const shown = artifacts.commit ? accepted : record.review;
  const key = JSON.stringify([state.selected, shown?.reviewId || shown?.commit, record.reviewPath,
    record.conflict, record.applyConflicts, artifacts, canAct, Boolean(state.busy)]);
  if (key === resultsSignature) return;
  resultsSignature = key;
  const review = byId('review-output');
  const commit = byId('commit-output');
  const recovery = byId('recovery-output');
  const conflict = byId('conflict-output');
  const fileFocus = document.activeElement?.dataset.reviewFile;
  for (const element of [review, commit, recovery, conflict]) {
    element.hidden = true;
    element.replaceChildren();
  }
  if (shown) {
    if (shown.reviewId) {
      const metadata = node('details', 'minor-details review-metadata');
      metadata.append(node('summary', '', '검토 세부 정보'), resultLine('검토 ID', shown.reviewId),
        node('p', 'field-hint', checkStatusFor(shown.checks?.status || 'not-run')[0] +
          ' · ' + projectStatusFor(shown.checks?.projectTests?.status)[0]));
      review.append(metadata);
    }
    renderReviewedPatch(review, shown, record);
    review.hidden = false;
  }
  byId('review-empty').hidden = Boolean(shown || artifacts.commit);
  const conflictList = byId('apply-conflict');
  conflictList.hidden = !record.applyConflicts?.length;
  byId('retry-apply').disabled = byId('apply-session').disabled;
  byId('apply-conflict-files').replaceChildren(...(record.applyConflicts || []).map(item => {
    const reason = {'working-tree': '세션 시작 후 원본 파일이 바뀌었습니다.', 'git-index': '스테이징 상태가 바뀌었습니다.',
      'unsafe-path': '원본 경로의 보호 조건을 확인할 수 없습니다.'}[item.reason];
    const row = node('li');
    row.append(node('code', '', item.path), node('p', '', reason || '원본 상태가 달라졌습니다.'));
    return row;
  }));
  if (artifacts.commit?.commit) {
    commit.append(resultLine('세션 커밋', artifacts.commit.commit));
    if (artifacts.apply) {
      const receipt = node('p', 'notice success', '원본 반영 완료' +
        (Array.isArray(artifacts.apply.paths) ? ' · ' + artifacts.apply.paths.length + '개 파일' : ''));
      commit.append(receipt);
    }
    commit.hidden = false;
  }
  const report = artifacts.recovery;
  if (artifacts.applyOperation && !artifacts.apply) {
    const label = artifacts.applyOperation === 'apply' ? '원본 반영 진행 중' : '원본 반영 복구 진행 중';
    recovery.append(node('p', 'notice', label));
    recovery.hidden = false;
  } else if (report || artifacts.applyPending) {
    const conflicts = report?.conflicts || [];
    const restored = report?.restored || [];
    const label = report ? '복원 ' + restored.length + '개, 남은 충돌 ' + conflicts.length + '개'
      : '중단된 원본 반영 기록이 있습니다.';
    recovery.append(node('p', 'notice ' + (conflicts.length || !report ? 'attention' : 'success'), label));
    if (conflicts.length) {
      const list = node('ul', 'conflict-list');
      for (const file of conflicts) {
        const row = node('li');
        row.append(node('code', '', file), actionButton('review-conflict', '충돌 검토', {file}, !canAct || Boolean(state.busy)));
        list.append(row);
      }
      recovery.append(list);
    }
    for (const entry of report?.writeErrors || []) recovery.append(resultLine(entry.path, entry.message));
    if (report?.resolutions?.length) {
      const list = node('details', 'minor-details');
      list.append(node('summary', '', '해결한 충돌'));
      for (const item of report.resolutions) list.append(resultLine(item.choice === 'keep' ? '현재 내용 유지' : '반영 직전 복원', item.path));
      recovery.append(list);
    }
    recovery.hidden = false;
  }
  if (!artifacts.applyOperation && record.conflict && report?.conflicts?.includes(record.conflict.path)) {
    const checked = record.conflict;
    const section = node('section', 'conflict-panel');
    section.append(resultLine('검토 중인 파일', checked.path));
    if (typeof checked.restore?.diff === 'string') {
      const legend = node('div', 'diff-legend');
      legend.append(node('span', 'diff-key current', '− 현재 원본'),
        node('span', 'diff-key previous', '+ 반영 직전'));
      section.append(legend);
    }
    if (checked.restore) section.append(changeView(checked.restore));
    const buttons = node('div', 'button-group');
    for (const choice of checked.choices) {
      if (choice !== 'keep' && choice !== 'restore') continue;
      buttons.append(actionButton('resolve-conflict', choice === 'keep' ? '현재 내용 유지' : '반영 직전 복원',
        {file: checked.path, choice}, !canAct || Boolean(state.busy)));
    }
    section.append(buttons);
    conflict.append(section);
    conflict.hidden = false;
  }
  if (fileFocus !== undefined) {
    [...review.querySelectorAll('[data-review-file]')].find(button => button.dataset.reviewFile === fileFocus)?.focus({preventScroll: true});
  }
}

function getArtifacts(record) {
  return state.detail?.artifacts || record.artifacts || {};
}

const workflowButtons = {review: 'review-session', commit: 'commit-session', apply: 'apply-session'};

function renderWorkflow(step) {
  const phase = state.connected ? step : {title: '세션 상태 확인 필요'};
  const mascot = byId('workflow-mascot');
  mascot.hidden = !phase.mascot;
  if (phase.mascot) {
    const source = '/mascot/' + phase.mascot + '.png';
    if (mascot.getAttribute('src') !== source) mascot.src = source;
  }
  put('workflow-title', phase.title);
  put('workflow-hint', phase.hint || '');
  byId('workflow-hint').hidden = !phase.hint;
  for (const [action, id] of Object.entries(workflowButtons)) byId(id).hidden = phase.action !== action;
  const next = byId('next-view');
  next.hidden = !phase.target;
  next.dataset.target = phase.target || '';
  put('next-view', phase.label || '');
}

function selectTab(tab, focus = false) {
  state.tab = tab;
  for (const button of document.querySelectorAll('[data-session-tab]')) {
    const selected = tab === button.dataset.sessionTab;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
    byId(button.getAttribute('aria-controls')).hidden = !selected;
    if (selected && focus) button.focus();
  }
}

function renderSession() {
  if (!state.selected) return;
  const detail = state.detail;
  const session = detail?.session || state.sessions.find(item => item.sessionId === state.selected) || {};
  const record = localRecord();
  const artifacts = getArtifacts(record);
  const checks = checksFor(record);
  const [label, tone] = statusFor(session);
  put('session-status', label);
  byId('session-status').dataset.tone = tone;
  put('session-title', projectName(session));
  put('session-source', session.source || '프로젝트 경로를 불러오는 중입니다.');
  put('session-request', session.request === '[redacted]' ? '민감한 요청 내용을 숨겼습니다.'
    : (session.request || '저장된 작업 요청이 없습니다.'));
  put('session-started', formatDate(session.startedAt));
  put('session-adapter', session.adapter === 'codex' ? 'Codex' : session.adapter || '—');
  put('session-id', state.selected);
  notice('detail-error', record.detailError || '', 'error');
  const checkpointInvalid = session.errorCode === 'BASELINE_INTEGRITY';
  const auditIncomplete = detail?.audit?.integrity || session.errorCode === 'AUDIT_INCOMPLETE';
  const integrity = checkpointInvalid ? '시작 체크포인트의 무결성을 확인할 수 없습니다.'
    : auditIncomplete ? '감사 기록이 완전하지 않습니다. 작업 사본 복구가 필요합니다.'
    : session.status === 'interrupted' ? '실행이 중단됐습니다. 종료 확인 후 복구할 수 있습니다.'
    : session.errorCode ? '세션 오류 ' + session.errorCode : '';
  notice('integrity-notice', integrity, 'attention');
  notice('action-feedback', ...(record.feedback || ['']));
  const active = activeStates.has(session.status);
  const loaded = Boolean(detail) && !record.detailError;
  const canAct = loaded && !active && !checkpointInvalid && session.status !== 'unavailable';
  const canApply = canAct && !auditIncomplete && session.status !== 'recovery-pending';
  const canReview = canApply && session.status !== 'restored';
  const disabled = Boolean(state.busy || artifacts.applyOperation) || !state.token;
  const canCheck = !disabled && canReview && !artifacts.commit;
  byId('stop-session').disabled = disabled || !loaded || session.stopRequested ||
    !(active || session.status === 'interrupted');
  byId('restore-session').disabled = disabled || !canAct || session.status === 'restored';
  byId('check-session').disabled = !canCheck;
  const testPath = byId('test-path');
  const testDraft = record.testPath ?? checks.projectTests?.path ?? '';
  if (testPath.value !== testDraft) testPath.value = testDraft;
  testPath.disabled = !canCheck;
  byId('test-session').disabled = !canCheck || !testDraft.trim();
  byId('review-session').disabled = disabled || !canReview;
  byId('commit-session').disabled = disabled || !canReview || !record.review || Boolean(artifacts.commit) ||
    failedChecks(checks) || failedChecks(record.review?.checks) ||
    checkIdentity(record.review?.checks) !== checkIdentity(checks);
  byId('apply-session').disabled = disabled || !canApply || !artifacts.commit?.commit ||
    Boolean(artifacts.apply || artifacts.applyPending);
  byId('recover-apply').disabled = disabled || !canAct || Boolean(artifacts.apply) ||
    (detail?.artifacts && !artifacts.applyPending && !artifacts.recovery);
  const approvals = detail?.approvals?.approvals || [];
  const accepted = artifacts.commit?.commit;
  const viewAccepted = byId('load-accepted-review');
  viewAccepted.hidden = !accepted || record.acceptedReview?.commit === accepted;
  viewAccepted.disabled = disabled;
  renderWorkflow(nextStep({loaded, session, artifacts, busy: state.busy?.action, checksFailed: failedChecks(checks),
    canReview: !byId('review-session').disabled, canCommit: !byId('commit-session').disabled,
    canApply: !byId('apply-session').disabled, hasReview: Boolean(record.review), hasConflict: Boolean(record.applyConflicts?.length)}));
  renderStepper(session, artifacts, record, checks);
  renderApprovals(approvals, session, loaded);
  renderLedger(detail?.audit?.events || []);
  renderChecks(checks);
  renderResults(record, artifacts, canAct);
}

function selectSession(id, focus = false) {
  restoreSelection = false;
  const changed = state.selected !== id;
  if (changed) {
    state.detail = null;
    state.selected = id;
    state.filter = 'all';
    setFilterButtons();
    selectTab('changes');
  }
  try {
    if (id) localStorage.setItem(lastSessionKey, id);
    else localStorage.removeItem(lastSessionKey);
  } catch { /* The dashboard can also run without browser storage. */ }
  state.startingView = false;
  renderVisibility();
  renderSession();
  if (focus) byId(id ? 'session-title' : 'welcome-heading').focus();
  if (id && changed) void loadDetail(id);
}

async function loadDetail(id) {
  const generation = ++detailGeneration;
  try {
    const result = await api(sessionEndpoint(id));
    if (state.selected !== id || generation !== detailGeneration) return;
    state.detail = result;
    const record = localRecord(id);
    record.detailError = '';
    record.checks = result.checks || {status: 'not-run', files: [], projectTests: {status: 'not-run'}};
    state.detail.checks = record.checks;
    if (record.review && checkIdentity(record.review.checks) !== checkIdentity(checksFor(record))) record.review = null;
    if (result.session?.status === 'restored') record.review = null;
    if (result.artifacts && record.conflict &&
        !result.artifacts.recovery?.conflicts?.includes(record.conflict.path)) record.conflict = null;
    renderSession();
  } catch (error) {
    if (state.selected !== id || generation !== detailGeneration) return;
    localRecord(id).detailError = '세션 정보를 불러오지 못했습니다. ' + messageOf(error);
    renderSession();
  }
}

async function refresh() {
  if (refreshWork) return refreshWork;
  refreshWork = (async () => {
    try {
      if (!state.token) {
        const bootstrap = await api('/api/bootstrap');
        if (typeof bootstrap.csrfToken !== 'string' || !bootstrap.csrfToken) throw new Error('로컬 연결을 초기화할 수 없습니다.');
        state.token = bootstrap.csrfToken;
      }
      const list = await api('/api/sessions');
      state.sessions = list.sessions;
      if (state.selected && !state.sessions.some(session => session.sessionId === state.selected)) {
        state.selected = null;
        state.detail = null;
      }
      if (restoreSelection) {
        restoreSelection = false;
        let last;
        try { last = localStorage.getItem(lastSessionKey); } catch { /* Storage is optional. */ }
        if (last && state.sessions.some(session => session.sessionId === last)) state.selected = last;
      }
      setConnection('로컬 연결', 'success');
      notice('global-error', '');
      renderVisibility();
      if (!state.detail) renderSession();
      if (state.selected) await loadDetail(state.selected);
    } catch (error) {
      setConnection('연결 확인 필요', 'error');
      notice('global-error', messageOf(error), 'error');
      renderVisibility();
      renderSession();
    } finally {
      updateStartControls();
      void refreshManagement();
    }
  })();
  try { await refreshWork; }
  finally { refreshWork = null; }
}

function ask(title, message, label, files) {
  return new Promise(resolve => {
    put('confirmation-title', title);
    put('confirmation-copy', message);
    put('confirm-action', label || title);
    const effects = byId('confirmation-effects');
    effects.replaceChildren();
    effects.hidden = !files?.length;
    if (files?.length) effects.append(node('p', 'file-counts', fileSummary(files)), fileList(files));
    resolveConfirmation = resolve;
    view.dialog.showModal();
  });
}

function finishConfirmation(accepted) {
  const resolve = resolveConfirmation;
  resolveConfirmation = undefined;
  view.dialog.close();
  resolve?.(accepted);
}

function describeAction(action, dataset, record, artifacts) {
  const label = actionLabel[action];
  switch (action) {
    case 'approve':
    case 'deny': {
      const approval = state.detail?.approvals?.approvals?.find(item => item.approvalId === dataset.approvalId);
      if (!approval || approval.status !== 'pending') return null;
      const request = approval.request;
      const paths = request.path + (request.destination ? ' → ' + request.destination : '');
      return {body: {approvalId: approval.approvalId},
        confirm: [label, paths + '\n작업 사본에 대한 ' + (operationLabel[request.operation] || '파일 작업') + ' 요청을 ' + label + '합니다.']};
    }
    case 'stop': return {body: {}, confirm: [label, '진행 중인 작업을 중지하고 Codex 종료를 확인합니다.']};
    case 'restore': return {body: {}, confirm: [label, '작업 사본의 변경을 제거하고 세션 시작 상태로 돌아갑니다.']};
    case 'check': return {body: {}};
    case 'test': {
      const path = byId('test-path').value;
      if (!path.trim()) return null;
      return {body: {path}, confirm: [label + ' 실행', path +
        '\nNode 기본 테스트 실행기가 읽기 전용 작업 사본에서 선택한 프로젝트 코드를 실행합니다. 쓰기 작업은 별도 임시 폴더에서 수행합니다.']};
    }
    case 'review': return {body: {}};
    case 'commit':
      if (!record.review?.reviewId) return null;
      return {body: {reviewId: record.review.reviewId},
        confirm: [label, checkStatusFor(record.review.checks?.status || 'not-run')[0] + '\n' +
          projectStatusFor(record.review.checks?.projectTests?.status)[0] + '\n검토한 변경을 세션 내부 Git에만 확정합니다. 원본에는 이후 별도로 반영합니다.']};
    case 'commit-preview':
      return artifacts.commit?.commit ? {body: {commitId: artifacts.commit.commit}} : null;
    case 'apply':
      if (!artifacts.commit?.commit) return null;
      return {body: {commitId: artifacts.commit.commit},
        confirm: [label, '확정한 변경을 다음 원본 프로젝트에 반영합니다.\n' + state.detail.session.source]};
    case 'recover-apply': return {body: {}, confirm: [label, '중단된 원본 반영을 되돌립니다. 충돌이 있는 파일은 검토 목록에 남습니다.']};
    case 'review-conflict': return {body: {file: dataset.file}};
    case 'resolve-conflict': {
      if (!record.conflict?.reviewId || record.conflict.path !== dataset.file ||
          !record.conflict.choices.includes(dataset.choice)) return null;
      const choice = dataset.choice;
      const heading = choice === 'keep' ? '현재 내용 유지' : '반영 직전 복원';
      const copy = choice === 'keep' ? '현재 파일 내용을 유지합니다.' : '파일을 반영 직전 내용으로 복원합니다.';
      return {body: {file: dataset.file, choice, reviewId: record.conflict.reviewId},
        confirm: [heading, dataset.file + '\n' + copy]};
    }
    default: return null;
  }
}

function saveAction(action, result, record, id) {
  record.artifacts ||= {};
  switch (action) {
    case 'check':
    case 'test':
      record.checks = result;
      record.review = null;
      break;
    case 'review':
      if (typeof result.reviewId !== 'string' || typeof result.patch !== 'string') throw new Error('검토 결과를 읽을 수 없습니다.');
      record.review = result;
      record.reviewPath = null;
      if (result.checks) record.checks = result.checks;
      break;
    case 'commit':
      record.artifacts.commit = result;
      if (record.review?.reviewId === result.reviewId) record.acceptedReview = {...record.review, commit: result.commit};
      break;
    case 'commit-preview': record.acceptedReview = result;record.reviewPath = null;break;
    case 'apply': record.artifacts.apply = result;record.applyConflicts = null;break;
    case 'recover-apply':
    case 'resolve-conflict':
      record.artifacts.recovery = result;
      record.artifacts.applyPending = Boolean(result.conflicts?.length);
      record.conflict = null;
      break;
    case 'review-conflict': record.conflict = result; break;
    case 'restore': record.review = null; break;
  }
  if (state.selected !== id || !state.detail) return;
  if (action === 'check' || action === 'test' || (action === 'review' && result.checks)) state.detail.checks = record.checks;
  if (state.detail.artifacts) state.detail.artifacts = {...state.detail.artifacts, ...record.artifacts};
  if ((action === 'stop' || action === 'restore') && result.sessionId === id) state.detail.session = result;
}

async function acceptedChanges(id, commitId) {
  const preview = await api(sessionEndpoint(id, 'commit-preview'), {commitId});
  if (preview.commit !== commitId || typeof preview.patch !== 'string' || !Array.isArray(preview.files) || !preview.files.length ||
      preview.files.some(file => typeof file?.path !== 'string' || !Object.hasOwn(fileKindLabel, file.kind))) {
    throw new Error('확정한 커밋의 반영 파일을 확인할 수 없습니다. 세션 상태를 다시 확인하세요.');
  }
  return preview;
}

async function actionFrom(event) {
  const button = event.target.closest('button[data-action]');
  if (!button || button.disabled || state.busy || view.dialog.open || !state.selected) return;
  const id = state.selected;
  const action = button.dataset.action;
  const label = actionLabel[action];
  const record = localRecord(id);
  const supplied = describeAction(action, button.dataset, record, getArtifacts(record));
  if (!supplied) return;
  if (action !== 'apply' && supplied.confirm && !await ask(...supplied.confirm)) return;
  if (state.selected !== id) return;
  try {
    if (action === 'apply') {
      state.busy = {id, action: 'apply-preview'};
      renderSession();
      const preview = await acceptedChanges(id, supplied.body.commitId);
      if (state.selected !== id || getArtifacts(record).commit?.commit !== preview.commit) return;
      record.acceptedReview = preview;
      if (!await ask(...supplied.confirm, label, preview.files)) return;
    }
    state.busy = {id, action};
    if (action === 'check') record.review = null;
    record.feedback = [label + ' 처리 중입니다.'];
    renderSession();
    const result = action === 'commit-preview' ? await acceptedChanges(id, supplied.body.commitId)
      : await api(sessionEndpoint(id, action), supplied.body);
    saveAction(action, result, record, id);
    const remaining = ['recover-apply', 'resolve-conflict'].includes(action) && result.conflicts?.length;
    const success = remaining ? '검토할 충돌 ' + result.conflicts.length + '개가 남았습니다.' : label + ' 요청을 처리했습니다.';
    record.feedback = [success, remaining ? 'attention' : 'success'];
    if (action === 'commit') record.feedback = ['변경을 세션에 확정했습니다. 원본 반영은 별도로 선택할 수 있습니다.', 'success'];
    if (['review', 'commit-preview', 'apply'].includes(action) && state.selected === id) selectTab('changes');
    if (action === 'check') {
      const message = result.status === 'failed' ? '문법 검사에 실패한 변경은 확정할 수 없습니다.'
        : result.status === 'passed' ? '문법 검사를 통과했습니다. 최종 diff를 다시 검토하세요.'
        : result.status === 'unavailable' ? '검사를 완료하지 못했습니다. 결과를 확인한 뒤 최종 diff를 검토하세요.'
        : '검사할 JSON 또는 JavaScript 변경이 없습니다.';
      record.feedback = [message, result.status === 'failed' ? 'error' : result.status === 'passed' ? 'success' : 'attention'];
    }
    if (action === 'test') {
      const status = result.projectTests?.status;
      const message = status === 'failed' ? '실패한 프로젝트 테스트가 있어 변경을 확정할 수 없습니다.'
        : status === 'passed' ? '프로젝트 테스트를 통과했습니다. 최종 diff를 다시 검토하세요.'
        : '프로젝트 테스트를 확인할 수 없습니다. 검사 기록을 확인한 뒤 최종 diff를 검토하세요.';
      record.feedback = [message, status === 'failed' ? 'error' : status === 'passed' ? 'success' : 'attention'];
    }
  } catch (error) {
    if (action === 'commit' && /stale|changed/i.test(error.message)) record.review = null;
    if (action === 'resolve-conflict' && /stale|changed/i.test(error.message)) record.conflict = null;
    record.feedback = [messageOf(error), 'error'];
    if (error.code === 'APPLY_CONFLICT' && Array.isArray(error.details?.conflicts)) {
      record.applyConflicts = error.details.conflicts;
      record.feedback = ['원본 상태가 달라 반영을 중단했습니다. 충돌 파일을 확인하세요.', 'error'];
      if (state.selected === id) selectTab('changes');
    }
  } finally {
    state.busy = null;
    renderSession();
    if (state.selected) void loadDetail(state.selected);
    void refresh();
  }
}

function setFilterButtons() {
  for (const item of byId('audit-filters').querySelectorAll('button')) {
    item.setAttribute('aria-pressed', String(item.dataset.filter === state.filter));
  }
}

byId('new-session').addEventListener('click', openStart);
byId('open-start').addEventListener('click', openStart);
byId('open-home').addEventListener('click', () => selectSession(null, true));
byId('cancel-start').addEventListener('click', () => selectSession(state.selected, true));
byId('home-project-list').addEventListener('click', event => {
  const button = event.target.closest('.home-link');
  if (!button || state.starting || state.projectBusy) return;
  openStart();
  if (button.dataset.projectId) {
    byId('saved-project-select').value = button.dataset.projectId;
    useSavedProject();
  } else {
    view.source.value = button.dataset.projectSource;
    for (const id of ['protected-paths','excluded-paths','context-paths']) byId(id).value = '';
    invalidatePlan();
  }
  byId('preview-plan').focus();
});
byId('home-attention-list').addEventListener('click', event => {
  const button = event.target.closest('[data-home-session]');
  if (button) selectSession(button.dataset.homeSession, true);
});
byId('refresh-sessions').addEventListener('click', () => {void refresh();void refreshManagement(true);});
byId('refresh-storage').addEventListener('click', () => void refreshManagement(true));
byId('saved-project-select').addEventListener('change', updateProjectControls);
byId('use-saved-project').addEventListener('click', useSavedProject);
byId('save-project').addEventListener('click', () => void saveProjectDefaults());
byId('remove-saved-project').addEventListener('click', () => void removeSavedProject());
byId('preview-plan').addEventListener('click', () => void previewPlan());
view.form.addEventListener('submit', startSession);
view.form.addEventListener('input', () => {
  if (state.preview && state.preview.key !== planKey()) {
    state.preview = null;
    view.plan.hidden = true;
    put('plan-status', '변경된 작업 범위를 다시 확인하세요.');
  }
  updateStartControls();
});
view.list.addEventListener('click', event => {
  const button = event.target.closest('button[data-session-id]');
  if (button) selectSession(button.dataset.sessionId, true);
});
view.session.addEventListener('click', actionFrom);
byId('next-view').addEventListener('click', () => {
  const target = byId('next-view').dataset.target;
  if (target === 'conflict') {
    selectTab('changes');
    byId('apply-conflict').open = true;
    byId('apply-conflict').querySelector('summary').focus();
    byId('apply-conflict').scrollIntoView({block: 'nearest'});
  } else if (target === 'recovery') {
    selectTab('changes');
    byId('recovery-heading').focus();
    byId('recovery-panel').scrollIntoView({block: 'nearest'});
  } else if (target) selectTab(target, true);
});
const tabs = view.session.querySelector('[role="tablist"]');
tabs.addEventListener('click', event => {
  const button = event.target.closest('[data-session-tab]');
  if (button) selectTab(button.dataset.sessionTab);
});
tabs.addEventListener('keydown', event => {
  const buttons = [...tabs.querySelectorAll('[data-session-tab]')];
  const index = buttons.indexOf(event.target);
  if (index < 0) return;
  const navigation = {ArrowRight: (index + 1) % buttons.length, ArrowLeft: (index + buttons.length - 1) % buttons.length,
    Home: 0, End: buttons.length - 1};
  if (!Object.hasOwn(navigation, event.key)) return;
  event.preventDefault();
  selectTab(buttons[navigation[event.key]].dataset.sessionTab, true);
});
byId('review-output').addEventListener('click', event => {
  const button = event.target.closest('[data-review-file]');
  if (!button || !state.selected) return;
  localRecord().reviewPath = button.dataset.reviewFile;
  renderSession();
});
view.dialog.querySelector('form').addEventListener('submit', event => {
  event.preventDefault();
  finishConfirmation(event.submitter?.value === 'confirm');
});
view.dialog.addEventListener('cancel', event => {
  event.preventDefault();
  finishConfirmation(false);
});
byId('test-path').addEventListener('input', event => {
  if (!state.selected) return;
  localRecord().testPath = event.target.value;
  renderSession();
});
byId('audit-filters').addEventListener('click', event => {
  const button = event.target.closest('button[data-filter]');
  if (!button) return;
  state.filter = button.dataset.filter;
  setFilterButtons();
  renderLedger(state.detail?.audit?.events || []);
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });

function renderStepper(session, artifacts, record, checks) {
  const stepper = byId('session-stepper');
  if (!stepper) return;
  const states = {run: 'pending', review: 'pending', commit: 'pending', apply: 'pending'};
  const active = activeStates.has(session.status);
  const broken = ['failed', 'blocked', 'interrupted', 'recovery-pending', 'recovery_failed', 'checkpoint-invalid'].includes(session.status);
  if (active) {
    states.run = session.status === 'awaiting-approval' ? 'warning' : 'current';
  } else if (broken) {
    states.run = 'warning';
  } else if (session.status === 'completed' || session.status === 'restored' || session.status === 'stopped') {
    states.run = 'done';
    if (artifacts.apply) {
      states.review = 'done';
      states.commit = 'done';
      states.apply = 'done';
    } else if (artifacts.applyPending || record.applyConflicts?.length) {
      states.review = 'done';
      states.commit = 'done';
      states.apply = 'warning';
    } else if (artifacts.commit) {
      states.review = 'done';
      states.commit = 'done';
      states.apply = 'current';
    } else if (failedChecks(checks)) {
      states.review = 'warning';
    } else if (record.review) {
      states.review = 'done';
      states.commit = 'current';
    } else if (session.status === 'completed') {
      states.review = 'current';
    }
  }
  for (const item of stepper.querySelectorAll('li[data-step]')) {
    item.dataset.state = states[item.dataset.step] || 'pending';
  }
}

function showToast(message, tone = '') {
  const region = byId('toast-region');
  if (!region || !message) return;
  const toast = node('div', tone ? 'toast ' + tone : 'toast', message);
  region.append(toast);
  setTimeout(() => toast.remove(), 3400);
}

const themeKey = 'hookai.theme';
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const button = byId('toggle-theme');
  if (button) {
    button.setAttribute('aria-pressed', String(theme === 'dark'));
    button.title = theme === 'dark' ? '라이트 테마로 전환' : '다크 테마로 전환';
  }
}

function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem(themeKey); } catch {}
  const preferred = saved === 'dark' || saved === 'light'
    ? saved
    : (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  applyTheme(preferred);
}

let prunePreviewState = null;
async function previewPrune() {
  const days = Number(byId('prune-days')?.value || 0);
  const summary = byId('prune-summary');
  const runButton = byId('run-prune');
  if (!state.token) return;
  try {
    const result = await api('/api/storage/prune', {olderThanDays: days, dryRun: true});
    prunePreviewState = {olderThanDays: days, result};
    summary.hidden = false;
    summary.textContent = result.pruned.length
      ? `정리 대상 ${result.pruned.length}개 (${formatBytes(result.freedBytes)} 확보 예정) · 보호/유지 ${result.skipped.length + result.kept.length}개`
      : `정리할 수 있는 세션이 없습니다. (보호/유지 ${result.skipped.length + result.kept.length}개)`;
    runButton.hidden = result.pruned.length === 0;
  } catch (error) {
    notice('storage-feedback', messageOf(error), 'error');
  }
}

async function executePrune() {
  if (!prunePreviewState || !state.token) return;
  const {olderThanDays} = prunePreviewState;
  const runButton = byId('run-prune');
  runButton.disabled = true;
  try {
    const result = await api('/api/storage/prune', {olderThanDays, dryRun: false});
    prunePreviewState = null;
    runButton.hidden = true;
    const summary = byId('prune-summary');
    summary.hidden = false;
    summary.textContent = `세션 ${result.pruned.length}개를 정리해 ${formatBytes(result.freedBytes)}를 확보했습니다.`;
    showToast(`오래된 세션 ${result.pruned.length}개를 정리했습니다.`, 'success');
    await Promise.all([refresh(), refreshManagement(true)]);
  } catch (error) {
    notice('storage-feedback', messageOf(error), 'error');
  } finally {
    runButton.disabled = false;
  }
}

initTheme();
byId('toggle-theme')?.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  try { localStorage.setItem(themeKey, next); } catch {}
});
byId('preview-prune')?.addEventListener('click', () => void previewPrune());
byId('run-prune')?.addEventListener('click', () => void executePrune());
byId('prune-days')?.addEventListener('change', () => {
  prunePreviewState = null;
  const runButton = byId('run-prune');
  if (runButton) runButton.hidden = true;
});
byId('copy-session-id')?.addEventListener('click', async () => {
  const text = byId('session-id')?.textContent?.trim();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    showToast('세션 ID를 복사했습니다.', 'success');
  } catch {
    showToast('클립보드 복사에 실패했습니다.', 'error');
  }
});

async function poll() {
  await refresh();
  setTimeout(poll, document.hidden ? 12000 : 2400);
}

void poll();
