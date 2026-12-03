import {fileKindLabel} from './workflow.mjs';

export const statusLabel = {
  ready: ['준비됨', 'neutral'], running: ['실행 중', 'active'],
  'awaiting-approval': ['승인 대기', 'warning'], completed: ['실행 완료', 'success'],
  stopped: ['중지됨', 'neutral'], restored: ['복구 완료', 'success'],
  interrupted: ['실행 중단', 'warning'], 'recovery-pending': ['복구 필요', 'warning'],
  recovery_failed: ['복구 실패', 'error'], failed: ['실행 실패', 'error'],
  blocked: ['차단됨', 'error'], unavailable: ['조회 불가', 'error'],
  'checkpoint-invalid': ['체크포인트 오류', 'error']
};

export const operationLabel = {read: '읽기', write: '쓰기', patch: '부분 수정', delete: '삭제', rename: '이름 변경'};

export const eventLabel = {
  'session.started': '시작 체크포인트',
  'action.requested': '요청 접수', 'action.allowed': '정책 허용', 'action.denied': '정책 차단',
  'action.approval_required': '승인 요청', 'action.approval_decided': '승인 응답',
  'action.executed': '실행 확인', 'action.failed': '실행 실패',
  'session.checked': '변경 검사',
  'recovery.started': '작업 사본 복구 시작', 'recovery.verified': '작업 사본 복구 검증'
};

export const decisionLabel = {
  pending: '승인 대기', approved: '승인됨', denied: '거절됨', cancelled: '취소됨',
  stale: '상태 변경', expired: '만료됨', consumed: '적용 중', executed: '실행 완료', failed: '실행 실패'
};

export const omittedLabel = {
  sensitive: '민감 정보가 포함되어 diff를 숨겼습니다.', binary: '바이너리 파일입니다.',
  'size-limit': '파일 크기가 diff 표시 한도를 초과했습니다.', 'unsupported file type': '이 파일 형식은 복원할 수 없습니다.'
};

export const scopeLabel = {editable: '수정 가능', protected: '보호', excluded: '제외'};

export const checkStatusLabel = {
  passed: ['문법 검사 통과', 'success'], failed: ['문법 검사 실패', 'error'],
  'not-run': ['문법 검사 미실행', 'neutral'], unavailable: ['문법 검사 확인 불가', 'warning']
};

export const projectStatusLabel = {
  passed: ['프로젝트 테스트 통과', 'success'], failed: ['프로젝트 테스트 실패', 'error'],
  'not-run': ['프로젝트 테스트 미실행', 'neutral'], unavailable: ['프로젝트 테스트 확인 불가', 'warning']
};

export const checkKindLabel = {
  'json-syntax': 'JSON 문법',
  'javascript-syntax': 'JavaScript 문법',
  'typescript-syntax': 'TypeScript 문법',
  'python-syntax': 'Python 문법'
};

export const checkReasonLabel = {
  'syntax-error': '문법 오류가 있습니다.', 'invalid-utf8': 'UTF-8 텍스트로 읽을 수 없습니다.',
  'size-limit': '파일이 검사 크기 한도를 초과했습니다.', 'invalid-snapshot-content': '파일 상태를 확인할 수 없습니다.',
  'invalid-package-config': 'JavaScript 문법 형식을 결정할 package.json을 읽을 수 없습니다.',
  'checker-start-failed': '검사 도구를 시작하지 못했습니다.', 'checker-unavailable': '이 언어의 검사 도구가 시스템에 설치되어 있지 않습니다.', 'checker-timeout': '검사 시간이 초과됐습니다.',
  'checker-input-failed': '검사 도구에 파일을 전달하지 못했습니다.',
  'checker-exit-unconfirmed': '검사 도구의 종료 결과를 확인하지 못했습니다.', 'check-limit': '이번 검사의 실행 한도에 도달했습니다.',
  'workspace-unverified': '작업 사본을 확인할 수 없습니다. 복구 상태와 감사 기록을 확인하세요.'
};

export const actionLabel = {
  approve: '승인', deny: '거절', stop: '세션 중지', restore: '작업 사본을 세션 시작으로 복구',
  check: '문법 검사', test: '프로젝트 테스트',
  review: '최종 diff 검토', commit: '세션에 변경 확정', apply: '원본에 반영',
  'commit-preview': '확정한 변경 보기', 'recover-apply': '중단된 원본 반영 복구',
  'review-conflict': '충돌 검토', 'resolve-conflict': '충돌 해결'
};

export const activeStates = new Set(['running', 'awaiting-approval']);
export const timeFormat = new Intl.DateTimeFormat('ko-KR', {hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
export const dateFormat = new Intl.DateTimeFormat('ko-KR', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

export const byId = id => document.getElementById(id);

export function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

export function put(id, text) {
  const element = byId(id);
  if (element.textContent !== text) element.textContent = text;
}

export function notice(id, message, tone = '') {
  const element = byId(id);
  element.hidden = !message;
  element.className = tone ? 'notice ' + tone : 'notice';
  put(id, message || '');
}

export function formatDate(value, formatter = dateFormat) {
  const date = new Date(value || '');
  return Number.isNaN(date.getTime()) ? '—' : formatter.format(date);
}

export function formatBytes(value) {
  if (!Number.isFinite(value) || value < 0) return '확인 불가';
  const units = ['B','KB','MB','GB','TB'];let index = 0;
  while (value >= 1024 && index < units.length - 1) { value /= 1024;index++; }
  return new Intl.NumberFormat('ko-KR', {maximumFractionDigits: 1}).format(value) + ' ' + units[index];
}

export function statusFor(session) {
  const value = session.errorCode === 'BASELINE_INTEGRITY' ? 'checkpoint-invalid' : session.status;
  return Object.hasOwn(statusLabel, value) ? statusLabel[value] : [value || '상태 확인 중', 'neutral'];
}

export function checkStatusFor(value) {
  return checkStatusLabel[value] || ['검사 상태 확인 필요', 'warning'];
}

export function projectStatusFor(value = 'not-run') {
  return Object.hasOwn(projectStatusLabel, value) ? projectStatusLabel[value] : projectStatusLabel.unavailable;
}

export function badge(label, tone = 'neutral') {
  const element = node('span', 'badge', label);
  element.dataset.tone = tone;
  return element;
}

export function projectName(session) {
  return session?.source?.split(/[\\/]+/).filter(Boolean).at(-1) || session?.sessionId?.slice(0, 8) || '세션';
}

export function messageOf(error) {
  if (error instanceof TypeError) return '로컬 서버에 연결할 수 없습니다. HookAI를 열고 다시 시도하세요.';
  if (error.code === 'EXTERNAL_PROJECT_UNSAFE') return '이 폴더의 보호 권한을 확인할 수 없습니다. 지원되는 로컬 Git 프로젝트를 선택하거나 프로젝트 권한을 확인하세요.';
  if (error.code === 'BASELINE_INTEGRITY') return '세션 시작 상태의 무결성을 확인할 수 없습니다. 감사 기록에서 세션 상태를 확인하세요.';
  if (error.code === 'ORIGINAL_WORKER_UNAVAILABLE') return '원본 작업이 중단됐습니다. 세션 상태를 새로고침해 복구가 필요한지 확인하세요.';
  return error.message || '요청을 처리하지 못했습니다.';
}

export function actionButton(action, text, fields = {}, disabled = false, style = '') {
  const button = node('button', 'button small' + (style ? ' ' + style : ''), text);
  button.type = 'button';
  button.disabled = disabled;
  button.dataset.action = action;
  Object.assign(button.dataset, fields);
  return button;
}

export function resultLine(label, value) {
  const line = node('p', 'result-line', label + ' ');
  line.append(node('code', '', value));
  return line;
}

export function fileList(files) {
  const list = node('ul', 'effect-files');
  for (const file of files) {
    const row = node('li');
    row.append(node('code', '', file.path), node('span', 'file-kind', fileKindLabel[file.kind] || '변경'));
    list.append(row);
  }
  return list;
}

export function fileSummary(files) {
  const counts = {added: 0, modified: 0, deleted: 0};
  for (const {kind} of files) if (Object.hasOwn(counts, kind)) counts[kind]++;
  return `${files.length}개 파일 · 추가 ${counts.added} · 수정 ${counts.modified} · 삭제 ${counts.deleted}`;
}

export function diffView(patch, label) {
  const lines = patch.split('\n');
  const frame = node('div', 'diff-frame');
  const pre = node('pre', 'diff');
  pre.tabIndex = 0;
  pre.setAttribute('aria-label', label);
  const code = node('code');
  pre.append(code);
  if (lines.length > 5000) {
    code.className = 'plain';
    code.textContent = patch;
    frame.append(pre);
    return frame;
  }
  let added = 0, deleted = 0, oldLine = null, newLine = null;
  const fragments = document.createDocumentFragment();
  for (const [index, line] of lines.entries()) {
    if (!line && index === lines.length - 1) continue;
    let kind = '', leftNum = '', rightNum = '';
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      kind = ' meta';
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
    } else if (/^(diff |index |--- |\+\+\+ |\\ No newline)/.test(line)) {
      kind = ' meta';
    } else if (line.startsWith('+')) {
      kind = ' added';
      added++;
      if (newLine !== null) rightNum = String(newLine++);
    } else if (line.startsWith('-')) {
      kind = ' deleted';
      deleted++;
      if (oldLine !== null) leftNum = String(oldLine++);
    } else {
      if (oldLine !== null) leftNum = String(oldLine++);
      if (newLine !== null) rightNum = String(newLine++);
    }
    const row = node('span', 'diff-row' + kind);
    row.append(
      node('span', 'diff-gutter', leftNum),
      node('span', 'diff-gutter', rightNum),
      node('span', 'diff-text diff-line' + kind, line)
    );
    fragments.append(row);
    if (index < lines.length - 1) fragments.append(document.createTextNode('\n'));
  }
  if (added || deleted) {
    const toolbar = node('div', 'diff-toolbar');
    const stats = node('span', 'diff-stats');
    stats.append(node('span', 'diff-stat-add', '+' + added), node('span', 'diff-stat-del', '-' + deleted));
    toolbar.append(node('span', 'field-hint', label), stats);
    frame.append(toolbar);
  }
  code.append(fragments);
  frame.append(pre);
  return frame;
}

export function changeView(change) {
  const item = node('div', 'change');
  const heading = node('div', 'change-heading');
  const label = {added: '추가', deleted: '삭제', modified: '수정'}[change.kind];
  if (label) heading.append(badge(label, change.kind === 'deleted' ? 'error' : 'success'));
  if (change.path) heading.append(node('code', '', change.path));
  if (change.before || change.after) {
    const sizes = (change.before ? change.before.bytes + ' B' : '없음') + ' → ' +
      (change.after ? change.after.bytes + ' B' : '없음');
    heading.append(node('span', 'field-hint', sizes));
  }
  if (heading.childNodes.length) item.append(heading);
  if (typeof change.diff === 'string') item.append(diffView(change.diff, (change.path || '파일') + ' diff'));
  else if (change.omitted) item.append(node('p', 'change-omit', omittedLabel[change.omitted] || change.omitted));
  if (change.truncated) item.append(node('p', 'change-truncated', '행동 감사의 diff는 표시 한도까지 제공됩니다.'));
  if (change.before?.sha256 || change.after?.sha256) {
    const metadata = node('details', 'minor-details');
    metadata.append(node('summary', '', '파일 SHA-256'));
    if (change.before?.sha256) metadata.append(node('div', '', '변경 전 '), node('code', '', change.before.sha256));
    if (change.after?.sha256) metadata.append(node('div', '', '변경 후 '), node('code', '', change.after.sha256));
    item.append(metadata);
  }
  return item;
}

export function actionIdDetails(actionIds) {
  if (!Array.isArray(actionIds) || !actionIds.length) return null;
  const details = node('details', 'check-actions');
  details.append(node('summary', '', '관련 요청 ID ' + actionIds.length + '개'));
  const list = node('ul');
  for (const id of actionIds) {
    const entry = node('li');
    entry.append(node('code', '', id));
    list.append(entry);
  }
  details.append(list);
  return details;
}
