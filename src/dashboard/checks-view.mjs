import {
  actionIdDetails, badge, byId, checkKindLabel, checkReasonLabel,
  checkStatusFor, node, projectStatusFor, resultLine
} from './labels.mjs';

export function checkIdentity(checks) {
  return typeof checks?.checkId === 'string' ? checks.checkId : null;
}

export function failedChecks(checks) {
  return checks?.status === 'failed' || checks?.files?.some(file => file.status === 'failed') ||
    checks?.projectTests?.status === 'failed' || checks?.projectTests?.results?.some(file => file.status === 'failed');
}

export function appendProjectDetails(container, evidence, latest = false) {
  if (Number.isInteger(evidence.exitCode)) container.append(resultLine(latest ? '마지막 시도 종료 코드' : '종료 코드', evidence.exitCode));
  if (evidence.reason) container.append(resultLine('확인 정보', evidence.reason));
  const facts = [];
  if (typeof evidence.processTreeStopped === 'boolean') {
    facts.push(evidence.processTreeStopped ? '실행 프로세스 없음 확인' : '프로세스 트리 종료 미확인');
  }
  if (typeof evidence.lowPrivilege === 'boolean') facts.push(evidence.lowPrivilege ? '제한된 실행 권한 확인' : '제한된 실행 권한 미확인');
  if (facts.length) container.append(node('p', 'field-hint', facts.join(' · ')));
  const actions = actionIdDetails(evidence.actionIds);
  if (actions) container.append(actions);
}

export function projectEvidence(evidence = {status: 'not-run'}) {
  const box = node('div', 'project-result');
  box.append(badge(...projectStatusFor(evidence.status)));
  if (evidence.attemptStatus) {
    const attempt = node('p', 'last-test-attempt', '마지막 시도 ');
    attempt.append(badge(...projectStatusFor(evidence.attemptStatus)));
    box.append(attempt);
  }
  const results = Array.isArray(evidence.results) ? evidence.results : [];
  if (evidence.path) box.append(resultLine('마지막 시도 파일', evidence.path));
  appendProjectDetails(box, evidence, true);
  if (results.length) {
    const list = node('ul', 'project-test-files');
    for (const result of results) {
      const row = node('li');
      const heading = node('div', 'check-file-heading');
      heading.append(node('code', '', result.path), badge(...projectStatusFor(result.status)));
      row.append(heading);
      appendProjectDetails(row, result);
      list.append(row);
    }
    box.append(list);
  }
  return box;
}

export function renderChecksView(checks) {
  const result = byId('check-result');
  const summary = node('div', 'check-summary');
  summary.append(badge(...checkStatusFor(checks.status)));
  const files = Array.isArray(checks.files) ? checks.files : [];
  summary.append(node('p', '', '검사한 파일 ' + files.length + '개'));
  result.replaceChildren(summary);
  byId('check-tests-status').replaceChildren(projectEvidence(checks.projectTests));
  if (checks.stale) result.append(node('p', 'field-hint', '작업 사본이 바뀌었습니다. 검사 또는 테스트를 다시 실행하세요.'));
  if (checks.reason) result.append(node('p', 'field-hint', checkReasonLabel[checks.reason] || checks.reason));
  if (!files.length) {
    result.append(node('p', 'field-hint', checks.checkId && checks.status !== 'not-run' ? '표시할 파일별 문법 검사 결과가 없습니다.'
      : '현재 변경에 대한 문법 검사 파일 기록이 없습니다.'));
  } else {
    const list = node('ul', 'check-files');
    for (const file of files) {
      const item = node('li', 'check-file');
      const heading = node('div', 'check-file-heading');
      heading.append(node('code', '', file.path), badge(...checkStatusFor(file.status)));
      item.append(heading, node('p', 'field-hint', checkKindLabel[file.kind] || file.kind));
      if (file.reason) item.append(node('p', 'field-hint', checkReasonLabel[file.reason] || file.reason));
      const actions = actionIdDetails(file.actionIds);
      if (actions) item.append(actions);
      list.append(item);
    }
    result.append(list);
  }
  if (checks.checkId) {
    const metadata = node('details', 'minor-details');
    metadata.append(node('summary', '', '검사 기록 ID'), node('code', '', checks.checkId));
    result.append(metadata);
  }
}
