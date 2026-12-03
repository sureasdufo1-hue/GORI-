import fs from 'node:fs';
import path from 'node:path';
import {readSessionAudit} from '../src/audit-log.mjs';
import {auditEventsForDisplay} from '../src/audit.mjs';
import {pendingAction} from '../src/action-intent.mjs';

if (!process.argv[2]) throw new Error('Usage: node scripts/audit.mjs <session-directory>');
const directory = process.argv[2];
const {events:storedEvents,tail}=readSessionAudit(directory);
const events=auditEventsForDisplay(storedEvents);
const intent=pendingAction(directory);
const uncertain=new Set(events.filter(event=>event.type==='recovery.verified').map(event=>event.uncertainActionId));
if(intent) uncertain.add(intent.actionId);
const actions = new Map();
const session = [];
for (const event of events) {
  if (!event.type.startsWith('action.')) { session.push(event); continue; }
  if (!actions.has(event.actionId)) actions.set(event.actionId,[]);
  actions.get(event.actionId).push(event);
}
const clean = value => String(value).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
const print = value => console.log(clean(value));
print('세션 ' + events[0].sessionId);
if(tail || intent) print('감사 상태  미확인 변경 있음. 세션 복구 필요.');
for (const [id,history] of actions) {
  const first = history[0], request = first.request;
  print('\n' + first.at + '  ' + id);
  print(request ? '요청  ' + JSON.stringify(request) : '요청 세부 정보 없음 (이전 형식)');
  const decision = history.find(e=>e.type==='action.allowed'||e.type==='action.denied');
  print('판정  ' + (decision ? (decision.type==='action.allowed'?'허용':'차단') + '  ' + (decision.policy?.rule || '규칙 미기록') + '  ' + (decision.policy?.version || '') : '기록 없음'));
  const approval = history.find(e=>e.type==='action.approval_required');
  const decisionEvent = history.find(e=>e.type==='action.approval_decided');
  if (approval) print('Approval  ' + approval.approvalId + '  ' + (decisionEvent?.outcome || 'pending') + '  expires ' + approval.expiresAt);
  const result = history.at(-1);
  if(uncertain.has(id)) { print('결과  미확인 (완료 저장 확인 없음)'); continue; }
  if (result.type === 'action.denied') { print('결과  실행 전 차단'); continue; }
  if (result.type === 'action.failed') print('결과  실패  ' + result.code);
  else if (result.type === 'action.executed') print('결과  실행 완료');
  else { print('결과  미확인 (종료 기록 없음)'); continue; }
  if(result.move) print('이동  '+JSON.stringify(result.move.from)+' → '+JSON.stringify(result.move.to));
  if (!Array.isArray(result.changes)) { print('파일 변경 근거 없음'); continue; }
  if (!result.changes.length) print('실제 파일 변경 없음');
  for (const change of result.changes) {
    print(change.kind + '  ' + JSON.stringify(change.path));
    print(change.diff ?? ('본문 생략 (' + change.omitted + ') ' + JSON.stringify({before:change.before,after:change.after})));
    if (change.truncated) print('… diff 표시 한도 초과');
  }
}
for (const event of session.filter(e=>e.type.startsWith('recovery.'))) print('\n' + event.at + '  ' + event.type);
for (const event of session.filter(e=>e.type==='session.checked'&&e.checks)) {
  const {checkId,status,files,projectTests}=event.checks;
  print('\n' + event.at + '  구문 검사  ' + status + '  ' + checkId);
  print('프로젝트 테스트  '+(projectTests?.status??'not-run')+(projectTests?.path?'  '+JSON.stringify(projectTests.path):''));
  for(const result of projectTests?.results??[]) print('  '+JSON.stringify(result.path)+'  '+result.status);
  for(const file of files??[]) print('  '+JSON.stringify(file.path)+'  '+file.kind+'  '+file.status+'  '+JSON.stringify(file.actionIds));
}

const acceptedPath = path.join(directory,'commit-audit.json');
if (fs.existsSync(acceptedPath)) {
  const accepted = JSON.parse(fs.readFileSync(acceptedPath,'utf8'));
  print('확정 커밋  ' + accepted.commit + '  검토 ID  ' + accepted.reviewId);
  if(accepted.checksId) print('확정에 연결된 검사  ' + accepted.checksId);
}
