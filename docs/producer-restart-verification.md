# Windows 프로세스 종료와 재시작 복구

2026-12-02에 Windows 11에서 관리 CLI의 Codex 실행을 Job Object로 연결하고, 정상 중지와 관리 프로세스 강제 종료를 검증했다.

## 종료 판단

관리 프로그램은 실행 티켓, 고유 Job 이름, 프로토콜과 감독기 SHA-256을 세션에 저장한 뒤 Codex를 시작한다. 감독기는 관리 프로세스의 PID와 Windows 생성 시각으로 확보한 핸들을 확인하고, Codex 프로세스가 실행되기 전에 Job에 연결한다. 표준 입출력에 필요한 핸들만 넘기며 관리 프로세스의 종료를 감지하면 소유한 Job을 종료한다. [Windows 프로세스 생성 속성](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute) · [Windows Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)

새 관리 프로세스는 세션 잠금을 획득하고 실행 티켓을 폐기한 뒤 Job의 활성 프로세스 수를 조회한다. 이미 티켓을 잡은 감독기가 있으면 복구를 보류한다. 아직 시작하지 않은 감독자는 폐기된 티켓으로 실행할 수 없다. 조회할 수 없거나 저장된 감독기 무결성이 깨진 경우는 `CODEX_STOP_UNCONFIRMED`로 표시한다. 이 경로에서는 연결 로그의 마지막 행이 없거나 일부만 남아도 운영체제의 확인을 이용할 수 있다. 이전 방식의 세션은 기존 연결 기록을 사용한다.

## 검증 결과

| 시험 | 확인한 결과 |
|---|---|
| 살아 있는 자식 쓰기 프로세스 | 합성 프로세스가 분리된 표준 입출력으로 동작하는 자식에서 반복 쓰기를 했다. 관리 SQLite 잠금이 없어도 검토·복구가 차단됐다. 관리자만 종료하자 작업이 멈췄고, 손상된 연결 로그가 있는 세션도 새 CLI에서 복구됐다. |
| 지연 실행과 감독기 검증 | 복구가 먼저 실행 티켓을 폐기하면 지연 실행이 차단됐다. 감독기 파일을 변조한 상태에서는 확인된 종료를 나타내는 연결 로그를 만들어도 복구가 차단됐다. |
| 실제 Codex 강제 종료 | Codex가 `note.txt`를 수정하고 `remove.txt` 삭제 승인을 기다릴 때 관리 CLI만 강제 종료했다. 마지막 App Server 연결에는 종료 확인이 없었다. 새 CLI에서 작업 사본의 전체 체크포인트가 일치했고, 대기 중이던 승인 요청을 취소했다. 원본 HEAD, Git index 바이트, 스테이징 내용, 작업 파일과 미추적 파일이 보존됐다. [실행 기록](evidence/producer-restart-live.json) |
| 실제 Codex 정상 중지와 감사 오류 | 삭제 승인 대기 중 CLI 중지 후 `stopped`를 확인했다. 별도 실행에서 감사 기록에 일부 쓰기 오류를 주입한 뒤 체크포인트 복구도 확인했다. |

대상은 Windows 관리 CLI로 시작한 App Server와 해당 Job에 속한 프로세스다. 관리 계정이 호출하는 파일 쓰기 도우미의 별도 티켓도 복구 전에 확인한다. 서비스나 WMI가 독립적으로 시작한 프로세스와 전체 저장 장치 고갈은 이 실험 범위를 벗어난다. [Windows Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)

재현 명령은 `node --test test/process-job.test.mjs`, `node scripts/producer-restart-live-probe.mjs --live`, `node scripts/approval-live-probe.mjs --stop-only`다. [출시 점검표](release-readiness.md)
