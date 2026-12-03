# 아키텍처 및 기술 결정 초안

## 2026-11-18 시제품 결정

첫 어댑터는 Codex CLI 0.149.1 App Server의 stdio JSON-RPC다. 실험적 `dynamicTools`와 `item/tool/call`로 파일 작업 제안을 전달받아 프로그램이 실행한다. `initialize`에서 experimentalApi를 켜며 설치 CLI에서 생성한 schema와 [공식 App Server 문서](https://developers.openai.com/codex/app-server)를 함께 참조했다.

시제품은 Node.js ESM, JSON 스냅샷, JSONL 감사로 구성한다. 외부 런타임 의존성, SQLite, UI, 범용 어댑터는 아직 추가하지 않는다. 요청한 read-only sandbox와 승인 거절만으로 모든 AI 행동의 강제 통제가 검증됐다고 보지 않는다. 지원된 동적 파일 도구 경로만 실행 게이트웨이가 소유한다.

아래 구조와 모델은 후속 제품 설계다. 현재 구현은 ready/blocked/recovering/restored/recovery_failed 상태와 메모리 중복 요청 방지, 시작 시점 복구를 제공한다. 재시작 복구 journal과 영속 중복 방지는 후속 작업이다.

## 구성

```text
UI / CLI → 로컬 세션 서비스 → AI 어댑터
                  ↑            ↓ 행동 요청
                  └── 실행 게이트웨이
                         ↓ 정책 검사
                    체크포인트 저장
                         ↓
                  격리 작업 공간 실행
                         ↓
                    감사·결과 검증
                         ↓
                 변경 확정 / 중지·복구
```

훅은 이벤트 연결 수단이다. 강제 통제는 실제 실행을 소유하는 게이트웨이와 실행 환경이 담당한다. 어댑터가 알림만 제공하거나 직접 실행 우회가 가능하면 이를 '관찰 모드'로 표시하며 '강제 통제 모드'로 제공하지 않는다.

## 기술 제안 — 아직 확정하지 않음

| 항목 | 제안 | 검증할 사항 |
|---|---|---|
| 실행 서비스·CLI | TypeScript / Node.js | Windows 프로세스 트리 종료, 파일 잠금, AI SDK 연결 |
| 이력 저장 | SQLite | 중단 시 트랜잭션 복구, writer 직렬화 |
| 파일 상태 | 내용 주소 기반 스냅샷 + manifest | 대용량 파일, 이름 변경, 링크, 디스크 부족 |
| 변경 확정 | 세션 내부 Git | 원본 index와 미커밋 상태 비변경 |
| 초기 인터페이스 | CLI, 이후 로컬 웹 UI | 필요한 조작 흐름 검증 후 UI 기술 결정 |
| 실행 격리 | 별도 작업 공간 + 검증된 실행 제한 | 디렉터리 분리만으로 쓰기·네트워크 접근은 차단되지 않음 |

임의 셸 실행을 강하게 통제할 수 있는 환경이 확보되기 전에는 지원된 파일 도구 등 제한된 행동만 허용한다. Git worktree는 변경 격리에 도움이 되지만 OS 보안 경계가 아니다.

## 데이터 모델

- Session: id, request, sourcePath, workspacePath, adapterVersion, policyVersion, mode, status, baselineId.
- Action: id, sessionId, sequence, tool, sanitizedArgs, scope, requestHash, status, checkpointId.
- Decision: actionId, verdict, ruleIds, policyVersion, decidedAt.
- Approval: actionId, requestHash, checkpointId, approver, expiresAt, consumedAt.
- Checkpoint: id, sessionId, manifestPath, manifestHash, scopeVersion, verifiedAt.
- AuditEvent: id, sessionId, actionId, sequence, eventType, time, redactedPayload.
- Verification: actionId, checks, exitCodes, result, evidencePaths.
- Recovery: id, sessionId, targetCheckpointId, rescueCheckpointId, status, verificationResult.

큰 파일 내용은 메타데이터 DB 밖에 보관한다. 감사 로그와 체크포인트는 AI 작업 공간 밖에 두고 AI 프로세스의 접근 제한을 검증한다. 로컬 관리자까지 막는 변조 방지는 MVP 범위 밖이다.

## 실행 계약

행동 요청은 sessionId, actionId, tool, args, declaredScope를 포함한다. 응답은 allow / deny / approval_required 중 하나다. 승인 토큰은 요청 내용과 기준 상태에 묶고 한 번만 소비한다. 내용이나 파일 상태가 바뀌면 다시 판정한다.

실행 전 이벤트 → 판정 → 체크포인트 검증 → 실행 시작 → 실행 종료 → 사후 감사 순서를 저장한다. 중복 이벤트는 actionId와 이벤트 순번으로 중복 처리하지 않는다. 결과가 없는 실행은 성공으로 간주하지 않는다.

## 상태

세션: preparing → ready → running → reviewing → completed.
분기: awaiting_approval, stopping, recovering, recovery_failed, blocked.

행동: requested → denied / awaiting_approval / checkpointing → executing → auditing → accepted / failed.

동일 세션의 변경 행동은 직렬 실행한다. 복구 잠금 동안 신규 실행을 금지한다. 서비스 재시작 시 executing 상태를 재실행하지 않고 프로세스와 파일 상태를 확인한 뒤 blocked 또는 reviewing으로 전환한다.

## 첫 기술 검증 산출물

첫 도구의 연결·차단·복구 실험 결과는 `07-prototype-validation.md`에 기록한다. 다른 AI 도구는 첫 통합 후 비교하며, 공통 어댑터는 두 번째 연결에서 필요성이 확인될 때 추출한다.
