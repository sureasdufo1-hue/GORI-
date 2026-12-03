# Windows 프로젝트 테스트 격리 검증

프로젝트 테스트는 세션의 포함 파일을 복제한 뒤 사용자가 지정한 JavaScript 파일 하나를 Node 내장 테스트 실행기로 실행한다. 실행기에는 복제한 프로젝트를 읽을 권한과 별도 임시 작업 폴더를 수정할 권한을 준다. 실행 결과는 구문 검사와 별도로 기록한다.

## 실행 경계 예비 시험

2026-12-02에 합성 프로젝트와 임시 AppContainer 프로필을 만들어 확인했다. LPAC에서는 이 컴퓨터의 Node가 Winsock 초기화 단계에서 종료됐다. 별도의 시험에서 네트워크 기능을 부여하지 않은 일반 AppContainer는 Node 테스트를 실행할 수 있었다. 테스트는 지정한 파일을 정확히 골라 실행했다. [Windows AppContainer 격리](https://learn.microsoft.com/en-us/windows/win32/secauthz/appcontainer-isolation) · [Node 내장 테스트 실행기](https://nodejs.org/download/release/v22.13.0/docs/api/test.html)

| 시험 | 관측 결과 |
|---|---|
| 복제한 작업 사본 | 파일 읽기는 성공했고, 쓰기와 삭제는 차단됐다. |
| 보호 파일 | 합성 원본, 감사 로그, 시작 체크포인트와 비밀 파일의 읽기·쓰기·삭제·교체가 차단됐다. |
| 임시 작업 폴더 | 파일 생성·교체·삭제가 가능했다. 상위 관리 프로세스의 시험용 비밀 환경 변수는 전달되지 않았다. |
| 로컬 네트워크 | 시험용 서비스에 연결되지 않았다. 서비스가 수신한 연결은 0건이었다. |
| 종료 | Job에 남은 프로세스가 없었고, 시험을 위해 새로 만든 프로필을 제거했다. |

이 결과는 설치본 통합에 앞서 실행 경계 자체를 확인한 기록이다. [격리 경계 실행 기록](evidence/project-test-container-boundary.json)

## 실제 Codex 변경과 관리 화면

실제 Codex가 합성 Git 프로젝트의 JSON을 수정한 뒤 세션의 종료와 Job 비움을 확인했다. 관리 CLI에서 유효한 단언이 있는 테스트와 실패하는 테스트를 각각 실행했다. 성공한 테스트는 사본의 JSON 값과 작업 폴더를 확인하고, 복제한 프로젝트에는 쓸 수 없고 별도 보호 파일은 읽을 수 없음을 검사했다. 원본 Git HEAD, index 바이트, 스테이징, 작업 파일, 미추적 파일과 체크포인트 바이트는 동일했다.

테스트마다 실행 결과와 행동 ID를 감사에 기록했다. 실패한 테스트와 별개로 통과한 테스트를 다시 실행해도 같은 세션의 전체 프로젝트 테스트 상태는 실패로 유지됐고 확정이 차단됐다. 검사 전의 검토 ID도 사용할 수 없었다. 테스트의 원시 출력과 진단은 감사 기록에서 제외했다. 로컬 Chrome을 실제 관리 서버에 연결해 테스트 통과와 실패 표시, 검토 ID의 갱신, 실패 상태의 확정 비활성화를 확인했다. [실제 실행과 화면 검증](evidence/project-tests-live.json)

Windows 실행기는 프로필과 실행 ID, 낮은 무결성 수준, 네트워크 기능이 없는 AppContainer 토큰을 확인한 뒤 Node를 실행한다. 실행 결과를 성공 또는 실패로 표시하려면 Job 종료와 새로 만든 프로필의 삭제를 확인한다. 확인할 수 없으면 실행을 검증 불가로 기록하고 진단에 필요한 전용 실행 폴더를 보존한다.

## 관리 프로세스 강제 종료

시험용 테스트가 자식 프로세스를 띄우고 임시 폴더에 반복해서 기록하는 동안 해당 관리 프로세스를 강제 종료했다. 감독기는 Job의 프로세스가 모두 종료될 때까지 기다린 뒤 새 프로필을 제거했다. 그 이후 파일 기록 횟수가 증가하지 않았고 프로필이 없어졌음을 다시 확인했다. 이 실행의 결과는 `manager-exited`와 검증 불가로 기록됐다. [프로젝트 테스트 강제 종료 기록](evidence/project-test-manager-kill.json)

```powershell
node scripts/hook-ai.mjs session test "<세션 폴더>" "test/example.test.mjs"
node --test test/project-tests.test.mjs
node scripts/project-tests-live-probe.mjs --live
```
