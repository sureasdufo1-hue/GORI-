import {
  badge, changeView, checkStatusFor, decisionLabel, eventLabel,
  formatDate, node, operationLabel, projectStatusFor, put, timeFormat
} from './labels.mjs';
import {projectEvidence} from './checks-view.mjs';

export function eventGroups(events) {
  const groups = new Map();
  for (const event of events) {
    const key = event.actionId ? 'action/' + event.actionId : 'event/' + event.sequence;
    if (!groups.has(key)) groups.set(key, {key, events: [], changes: []});
    const group = groups.get(key);
    group.events.push(event);
    group.latest = event;
    if (event.actionId && event.request && typeof event.request === 'object') group.request = event.request;
    if (event.policy?.rule) group.policy = event.policy.rule;
    if (Array.isArray(event.changes)) group.changes = event.changes;
  }
  return [...groups.values()].sort((left, right) => right.latest.sequence - left.latest.sequence);
}

export function groupOutcome(group) {
  const event = group.latest;
  switch (event.type) {
    case 'action.denied': return ['차단', 'error'];
    case 'action.approval_required': return ['승인 대기', 'warning'];
    case 'action.approval_decided': return [decisionLabel[event.outcome] || '승인 응답', 'warning'];
    case 'action.failed': return ['실패', 'error'];
    case 'action.executed': return [group.changes.length ? '변경 확인' : '실행 확인', 'success'];
    case 'action.allowed': return ['허용', 'active'];
    case 'action.requested': return ['요청', 'neutral'];
    case 'recovery.started': return ['복구 중', 'warning'];
    case 'recovery.verified': return ['복구 확인', 'success'];
    case 'session.started': return ['체크포인트', 'neutral'];
    case 'session.checked':
      if (event.checks?.status === 'failed' || !event.checks?.projectTests?.status ||
          event.checks.projectTests.status === 'not-run') return checkStatusFor(event.checks?.status);
      return projectStatusFor(event.checks.projectTests.status);
    default: return ['기록', 'neutral'];
  }
}

export function ledgerRow(group) {
  const {latest, policy, request} = group;
  const row = node('details', 'ledger-row');
  row.dataset.entry = group.key;
  const summary = node('summary', 'ledger-summary');
  const title = node('span', 'ledger-primary');
  const caption = request ? (operationLabel[request.operation] || request.operation || '파일 작업')
    : (eventLabel[latest.type] || latest.type);
  title.append(node('strong', '', caption));
  if (request?.path) title.append(node('code', '', request.path));
  if (request?.destination) title.append(node('span', '', '→'), node('code', '', request.destination));
  const outcome = node('span', 'ledger-outcome');
  outcome.append(badge(...groupOutcome(group)));
  if (policy) outcome.append(node('small', '', policy));
  const time = node('time', 'ledger-time', formatDate(latest.at, timeFormat));
  if (latest.at) time.dateTime = latest.at;
  summary.append(title, outcome, time);
  row.append(summary);
  const body = node('div', 'ledger-body');
  const trail = node('ol', 'event-trail');
  for (const event of group.events) {
    const titleText = eventLabel[event.type] || event.type;
    const outcomeText = decisionLabel[event.outcome] || event.reason || event.code;
    trail.append(node('li', '', outcomeText ? titleText + ' (' + outcomeText + ')' : titleText));
  }
  body.append(trail);
  if (typeof request?.preview === 'string' && request.preview) {
    const preview = request.preview === '[redacted]' ? '민감한 요청 내용을 숨겼습니다.' : request.preview;
    const requested = node('details', 'minor-details');
    requested.append(node('summary', '', '요청 내용'),
      node('p', 'request-preview', preview + (request.truncated ? '…' : '')));
    body.append(requested);
  }
  for (const change of group.changes) body.append(changeView(change));
  if (latest.read?.sha256) body.append(node('p', 'field-hint', '공유 파일 읽기 ' + latest.read.bytes + ' B'));
  if (!group.changes.length && latest.type === 'action.executed' && !latest.read) {
    body.append(node('p', 'field-hint', '이 작업으로 기록된 파일 변경은 없습니다.'));
  }
  if (latest.baselineHash) {
    const metadata = node('details', 'minor-details');
    metadata.append(node('summary', '', '체크포인트 SHA-256'), node('code', '', latest.baselineHash));
    body.append(metadata);
  }
  if (latest.checks) {
    body.append(node('p', 'field-hint', checkStatusFor(latest.checks.status)[0] +
      ' · 파일 ' + (latest.checks.files?.length || 0) + '개'));
    body.append(projectEvidence(latest.checks.projectTests));
  }
  row.append(body);
  return row;
}

export function renderLedgerView(ledgerElement, sessionId, filter, events) {
  const sameSession = ledgerElement.dataset.sessionId === sessionId;
  const open = new Set();
  const known = new Set();
  if (sameSession) {
    for (const entry of ledgerElement.querySelectorAll('.ledger-row')) {
      known.add(entry.dataset.entry);
      if (entry.open) open.add(entry.dataset.entry);
    }
  }
  ledgerElement.dataset.sessionId = sessionId;
  const all = eventGroups(events);
  const groups = all.filter(group => filter === 'all' ||
    (filter === 'changes' ? group.changes.length : group.latest.type === 'action.denied'));
  put('audit-count', String(all.length));
  if (!groups.length) {
    ledgerElement.replaceChildren(node('p', 'ledger-empty', events.length ? '표시할 항목이 없습니다.' : '감사 기록이 아직 없습니다.'));
    return;
  }
  const header = node('div', 'ledger-header');
  for (const label of ['작업 및 파일', '정책 및 결과', '시각']) header.append(node('span', '', label));
  const preferred = groups.find(group => group.changes.length)?.key;
  ledgerElement.replaceChildren(header, ...groups.map(group => {
    const row = ledgerRow(group);
    row.open = open.has(group.key) || (!known.has(group.key) && group.key === preferred);
    return row;
  }));
}
