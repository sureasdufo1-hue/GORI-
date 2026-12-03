# 고리

고리는 AI의 작업을 세션으로 연결하고, 실행 전 정책 검사와 실행 후 감사를 거쳐 변경을 확정하거나 작업 전 상태로 복구하는 로컬 개발 도구입니다.

Windows 버전은 제한된 파일 도구 경로에서 분리된 세션, 감사, 명시적 확정, 원본 반영과 복구를 제공한다.

고리의 공식 앱 아이콘은 남색 바탕에 아이보리색 `Gori` 글자와 인디고색 고리 획을 넣은 워드마크입니다. [공식 아이콘 PNG](assets/mascot/gori-wordmark-icon.png)

## Windows 사용자별 설치

1. 배포 ZIP의 SHA-256을 확인하고 압축을 푼다.
2. 압축을 푼 폴더에서 **`HookAI-Setup.cmd`**를 두 번 눌러 설치하고 대시보드를 연다.
3. 다음부터는 Windows 시작 메뉴에서 **HookAI**를 검색해 연다. 시작 메뉴로 연 관리 프로그램이 실행 중이면 같은 대시보드를 연다.

설치에는 Node.js 22.13 이상이 필요하다. 실제 세션을 시작하려면 Git과 로그인된 Codex 실행 파일, Windows 샌드박스 설정이 필요하다. 실행 단계에서 준비가 필요한 항목을 안내한다. [설치 및 업그레이드 검증](docs/installed-dashboard-verification.md)

명령으로 설치하고 시작할 때는 아래 경로를 사용한다.

```powershell
node scripts/install.mjs
node "$env:LOCALAPPDATA\Programs\HookAI\launch-installed.mjs"
```

명령 실행기는 로컬 주소를 표시한다. 앱은 `%LOCALAPPDATA%\Programs\HookAI`에 설치하고 감사·체크포인트·복구 기록은 `%LOCALAPPDATA%\HookAI`에 유지한다. 새 배포본에서 설치를 다시 실행하면 검증을 통과한 버전이 다음 실행에 선택된다. 설치본의 파일과 활성 버전을 확인하려면 실행기에 `--verify-only`를 붙인다.

작업 세션의 App Server 실행 파일은 `CODEX_BIN`으로 지정할 수 있다. 지정하지 않으면 `CODEX_APP_RUNTIME_CLI_PATH`, `PATH`의 `codex` 순서로 사용한다. App Server의 필수 기능 설정을 확인한 뒤 작업을 시작한다. 일반 Git 프로젝트의 Windows 샌드박스 권한 검사에 쓰는 실행 파일은 `CODEX_SANDBOX_BIN`으로 지정할 수 있다.

배포 ZIP은 소스 폴더에서 `node scripts/build-release.mjs`로 만든다. 명령은 `.local/artifacts`에 압축 파일을 저장하고 릴리스 ID와 ZIP SHA-256을 출력한다. 받은 ZIP은 SHA-256을 확인한 뒤 압축을 풀고, 안의 `SETUP.md`에 따라 설치한다. [최종 설치본 검증](docs/final-installed-verification.md)

## 로컬 관리 화면

```powershell
node scripts/dashboard.mjs
```

개발 버전은 터미널에 출력된 `http://127.0.0.1:<포트>` 주소에서 연다. 프로젝트 홈에서 저장한 프로젝트를 열거나 **새 작업 시작**을 누른다. 원본 폴더를 선택하거나 경로를 입력하고 보호 범위를 확인한 다음 Codex 요청을 작성한다. 세션의 **변경 파일**에서 파일별 diff를 검토하고, **감사 기록**과 **검사 결과**에서 근거를 확인한다. 세션에 변경을 확정한 뒤 **원본에 반영**에서 대상 프로젝트와 파일 목록을 확인한다. 복구 문제는 같은 세션의 **복구** 영역에서 확인한다. [관리 화면 검증](docs/dashboard-verification.md)

관리 화면은 현재 컴퓨터에서 실행되며 CLI와 같은 세션 저장소를 사용한다. 브라우저를 닫아도 실행 중인 Codex 세션은 계속된다. 세션을 중지하려면 화면의 중지 버튼을 사용하고 종료 상태를 확인한다. 개발 버전은 터미널에서 실행한 관리 프로세스를 사용하는 방식이다. 사용할 포트를 지정하려면 `node scripts/dashboard.mjs --port 47180`으로 실행한다.

새 작업 화면에서 프로젝트 폴더와 기본 범위를 등록하면 프로젝트 홈에서 다시 열 수 있다. 대시보드 위쪽의 **저장 공간**은 관리 세션 파일의 논리 크기와 볼륨의 남은 공간을 표시한다. 순회 한도나 링크 때문에 전체를 집계할 수 없으면 부분 집계로 표시한다.

## 운영 CLI

Windows에서 UTF-8 작업 요청 파일로 세션을 시작한다. 세션마다 별도 작업 사본과 시작 체크포인트를 관리 계정의 `%LOCALAPPDATA%/HookAI` 아래에 저장한다. 일반 Git 프로젝트는 `project inspect`에서 원본 보호 권한을 먼저 확인할 수 있다. 관리 파일 도구는 기존 디렉터리 아래의 상대 경로에서 최대 64 KiB UTF-8 텍스트 읽기·쓰기와 승인된 일반 파일 삭제·이동을 지원한다. 처음 연결할 때에는 합성 프로젝트로 실행을 확인한다.

```powershell
node scripts/hook-ai.mjs --help
node scripts/hook-ai.mjs project inspect "<일반 Git 프로젝트 폴더>"
node scripts/hook-ai.mjs session start "<원본 폴더>" --request-file "<요청 파일>"
node scripts/hook-ai.mjs session list
node scripts/hook-ai.mjs session status "<세션 폴더>"
node scripts/hook-ai.mjs session audit "<세션 폴더>"
```

자주 사용하는 프로젝트의 폴더와 기본 범위를 등록할 수 있다. 저장한 프로젝트는 다음 세션을 준비할 때 불러온다. 등록 정보는 `%LOCALAPPDATA%\HookAI\saved-projects`에 저장하며, 등록을 삭제해도 기존 세션 기록은 보존된다. 실제 세션 시작 때는 해당 프로젝트의 보호 조건을 다시 검사한다.

```powershell
node scripts/hook-ai.mjs project save "<원본 폴더>" --scope-file "<범위 파일>"
node scripts/hook-ai.mjs project list
node scripts/hook-ai.mjs project remove "<등록 ID>"
```

HookAI 밖의 원본은 로컬 NTFS와 일반 `.git` 구조가 필요하다. 원본과 상위 폴더의 기존 권한을 검사하고, 쓰기·삭제 권한이 있거나 확인할 수 없으면 시작을 차단한다. 실제 실행 계정 검사에는 독립 실행형 Codex CLI를 사용하며 `CODEX_SANDBOX_BIN`을 지정하거나 `PATH`의 `codex`를 사용한다. [일반 Windows 프로젝트 검증](docs/external-project-verification.md)

`start`는 세션이 끝날 때까지 대기한다. 시작 시 stderr의 `session.created`에 세션 폴더가 출력된다. 중지하려면 Ctrl+C를 누르거나 다른 터미널에서 `session stop "<세션 폴더>"`를 실행한다. 종료를 확인한 뒤 `session restore "<세션 폴더>"`로 작업 공간을 시작 상태로 되돌릴 수 있다. 새 Windows 관리 세션은 App Server의 Job Object에 속한 프로세스가 모두 종료된 것을 확인한다. 연결 로그에 종료 기록이 없어도 이 확인을 사용할 수 있다. [프로세스 종료와 재시작 검증](docs/producer-restart-verification.md)

범위를 설정한 세션의 복구는 포함된 파일을 체크포인트와 대조한다. 세션 시작 후 작업 사본에 생긴 제외 파일과 제외 junction은 그대로 두고 구조 백업에 담지 않는다. 제외 항목을 담고 있는 상위 폴더도 유지한다. 기존 복구 기록에 이미 제외 내용이 들어간 상태로 중단된 세션은 구조 백업을 보존하고 수동 확인을 요청한다. [범위 복구 검증](docs/workspace-scope-recovery-verification.md)

```powershell
node scripts/hook-ai.mjs session check "<세션 폴더>"
node scripts/hook-ai.mjs session test "<세션 폴더>" "test/example.test.mjs"
node scripts/hook-ai.mjs session review "<세션 폴더>"
node scripts/hook-ai.mjs session commit "<세션 폴더>" "<출력의 reviewId>"
node scripts/hook-ai.mjs session apply "<세션 폴더>" "<출력의 commit>"
```

`session check`와 관리 화면의 **변경 검사 실행**은 바뀐 JSON과 JavaScript의 구문을 검사한다. 결과의 `status`에 통과·실패·미실행·검증 불가를 표시한다. 검사 결과가 실패이면 커밋을 확정할 수 없다. 새 검사를 실행한 뒤에는 최신 diff와 결과를 다시 검토한다. 프로젝트 테스트 상태는 별도로 표시된다. [변경 후 검사 검증](docs/post-change-checks-verification.md)

`session test`와 관리 화면의 **프로젝트 테스트 실행**은 세션에 포함된 테스트 파일 하나를 지정해 Node 내장 테스트 실행기로 실행한다. 파일은 `/`로 구분한 프로젝트 상대 경로로 입력한다. Windows의 제한 토큰으로 읽기 전용 사본에서 실행하며 테스트용 임시 작업 폴더를 제공한다. 프로젝트 테스트 결과는 구문 검사와 구분해 표시하며, 실패한 테스트가 남아 있으면 다른 테스트가 통과해도 확정을 차단한다. [프로젝트 테스트 격리 검증](docs/project-test-isolation-verification.md)

변경 diff에는 원본 파일 코드가 포함될 수 있다. 작업 요청은 Codex로 전달되고 로컬 감사에는 길이를 제한한 요약이 기록된다. 사용자가 승인한 원본 반영과 복구에 관한 기존 실험은 아래에서 재현할 수 있다. [운영 CLI 검증](docs/operator-workflow-verification.md) · [출시 검증 최종 기록](docs/release-readiness.md)

관리 세션에서 파일 삭제가 요청되면 상태가 `awaiting-approval`로 바뀐다. 다른 터미널에서 대상 경로·기준 해시·만료 시각을 확인한 후 요청별로 선택한다.

```powershell
node scripts/hook-ai.mjs session approvals "<세션 폴더>"
node scripts/hook-ai.mjs session approve "<세션 폴더>" "<approvalId>"
node scripts/hook-ai.mjs session deny "<세션 폴더>" "<approvalId>"
```

`approve`는 결정을 기록한다. 같은 세션이 요청 해시·체크포인트·작업 공간·대상 파일 식별 정보를 확인하고 승인 기록을 한 번 소비한 뒤 격리 사본을 수정한다. 원본 반영은 위의 별도 명령으로 진행한다. 요청 만료, 상태 변경, 중지가 발생하면 삭제를 차단한다. 결정 이후의 결과는 `session approvals`와 `session audit`로 확인한다.

파일 이동 요청도 같은 승인 절차를 사용한다. `session approvals`에서 출발지 `path`와 목적지 `destination`을 함께 확인한다. 두 경로가 편집 가능하고 목적지가 비어 있어야 한다. 승인 뒤 출발지나 목적지가 바뀌면 이동을 멈춘다. `session audit`는 하나의 이동과 양쪽 파일 diff를 연결한다. [파일 이동 검증](docs/file-rename-verification.md)

감사 저장이 완결되지 않은 변경은 `recovery-pending`과 `AUDIT_INCOMPLETE`로 표시하고 검토·확정·원본 반영을 차단한다. Codex 종료가 확인된 뒤 `session restore`를 실행하면 감사 파일의 손상 조각을 보존하고 시작 체크포인트로 복구한다. [저장 실패 검증](docs/storage-failure-verification.md)

시작 체크포인트가 바뀌거나 누락된 세션은 CLI와 관리 화면에서 체크포인트 오류를 표시한다. 감사 기록은 조회할 수 있고, 실행 중인 세션은 중지할 수 있다. [설치본 상태 검증](docs/final-installed-verification.md#체크포인트-상태-표시-수정본)

### 세션 범위 미리보기

선택적 JSON 범위 파일에 `protectedPaths`, `excludePaths`, `contextPaths` 배열을 지정한다. 각 값은 `/`로 구분한 프로젝트 상대 경로이며 디렉터리에 지정한 규칙은 하위 경로에도 적용된다. 경로 비교에는 대소문자를 구분하지 않는다. 예시는 `{"protectedPaths":["config"],"excludePaths":["vendor"],"contextPaths":["config/settings.txt"]}`다.

```powershell
node scripts/hook-ai.mjs session plan "<원본 폴더>" --scope-file "<범위 파일>"
node scripts/hook-ai.mjs session start "<원본 폴더>" --request-file "<요청 파일>" --scope-file "<범위 파일>" --plan-id "<미리보기의 planId>"
```

미리보기는 경로, 접근 분류, 크기와 Codex 본문 공유 여부(`contextRead`)를 표시한다. `--plan-id`를 지정하면 정규화한 설정, 포함된 시작 파일 내용이나 제외 경로 목록이 달라진 경우 세션 생성 전에 중단한다. `.git`, `.env` 계열, 일반 자격 증명 경로와 알려진 빌드·의존성 디렉터리는 기본 제외 범위다. 제외 경로는 시작 시 작업 사본에 복사하지 않으며 보호 파일의 쓰기와 삭제는 차단한다. 관리 도구는 `contextPaths`에 포함된 파일의 본문만 Codex에 보낸다. 제외 규칙이 우선하고, 읽기 감사에는 바이트 수와 해시를 기록한다. [관리 세션 범위 검증](docs/managed-scope-verification.md)

## 실행

Node.js 22.13 이상과 Git이 필요하다. 외부 npm 패키지는 없다. Windows 관리 세션의 감독기는 시스템의 64비트 .NET Framework C# 컴파일러를 사용하며, Codex 실행 파일은 Windows `.exe`로 지정한다.

```powershell
node --test test/*.test.mjs
node scripts/demo.mjs
node scripts/demo.mjs --live
node scripts/crash-probe.mjs --live
```

실제 AI 실험은 로그인된 Codex CLI가 필요하며 계정 사용량이 발생할 수 있다. `CODEX_BIN` 환경 변수로 실행 파일 경로를 지정할 수 있다. 합성 파일 두 개만 사용하며 사용자 프로젝트를 AI에 전달하지 않는다. 보고서는 `.local/offline-report.json`과 `.local/live-report.json`, 감사·스냅샷은 보고서에 표시된 세션 폴더에 남는다. 자동 삭제하지 않는다.

스냅샷은 일반 파일의 경로·내용 및 디렉터리 구조만 다룬다. Git 메타데이터는 복사하지 않고 원본 index는 수정하지 않는다. 링크와 hard link는 거부한다. 시작 체크포인트의 보호 범위는 일반 파일의 내용과 경로다. ACL과 NTFS 대체 데이터 스트림은 체크포인트 보호 범위 밖이다. 동시 편집 및 프로세스 강제 종료 실험은 아래에서 설명한다.

## 문서

강제 종료 실험은 Git index에 `STAGED`, 작업 파일에 `USER_DRAFT`를 저장한 뒤 세션 사본을 변경한다. 복구 작업자가 첫 파일을 다시 쓴 직후 강제 종료되고, 별도 Node 프로세스가 세션 폴더의 복구 기록과 스냅샷을 확인해 전체 작업 폴더를 복원한다. `--live`를 생략하면 동일한 장애를 오프라인에서 재현한다. 수동 재개 명령은 `node scripts/resume-recovery.mjs <세션폴더>`다. 종료된 작업자의 신뢰할 수 있는 세션 폴더에서 한 번에 한 복구 프로세스만 실행한다. 검증 범위는 프로세스 종료이며 전원 장애와 동시 복구는 별도 과제다.

1. [제품 요구사항](docs/01-product-requirements.md): 대상 사용자, 범위, 기능, 성공 기준
2. [아키텍처와 기술 검증](docs/02-architecture.md): 통제 경로, 데이터, 상태, 기술 선택
3. [정책·감사·복구 명세](docs/03-control-and-recovery.md): 승인, 체크포인트, 복구 절차
4. [사용자 흐름](docs/04-user-flows.md): 화면과 주요 작업 흐름
5. [개발 계획과 검증](docs/05-development-and-validation.md): 단계별 산출물과 출시 조건
6. [스킬 운영 계획](docs/06-skills.md): 다운로드 대상, 사용 시점, 제약
7. [시제품 검증 결과](docs/07-prototype-validation.md): 실제 실험, 제한사항, 다음 작업

## 합의된 방향과 미확정 사항

- 합의된 방향: 세션 기반 관리, 사전·사후 감사, AI 작업 이전 상태 복구.
- 초기 제안: Windows의 로컬 Git 프로젝트, AI 도구 한 종류, 세션별 격리 작업 공간.
- 최초 연결: Codex App Server의 동적 파일 도구 요청. 전체 실행 격리 방식과 UI 프레임워크는 후속 검증 후 결정.
- 보장하지 않는 범위: 외부 서비스 변경, 임의 명령의 모든 부작용, OS 관리자 권한 공격 방어.

먼저 실제 AI 도구의 실행 경로를 검증하고, 파일 복구를 증명한 뒤 UI와 지원 도구 수를 늘린다.

[Windows 실행 권한 경계 실험과 재현 방법](docs/08-permission-boundary.md)
Windows 기본 세션 저장소는 %LOCALAPPDATA%\HookAI\sessions이다. 원본이나 세션 저장 데이터가 알려진 AI 쓰기 허용 경로와 겹치면 시작을 차단한다. Windows 연결 시 관리 사용자와 Codex 셸 계정을 분리하고 보호 경로 및 부모 폴더의 삭제 권한을 검사한다. HookAI 아래의 관리 대상 경로에서 실제 셸의 생성·삭제·교체를 검증한 결과는 위 실험 기록의 마지막 절에 있다.



## 세션 감사 조회

데모 실행 결과의 directory 값을 사용해 `node scripts/audit.mjs "<세션 폴더>"`를 실행한다. 관리 도구 controlled_file을 통해 전달된 각 요청의 파일명·동작, 쓰기 내용의 미리보기와 바이트 수, 정책 규칙과 버전, 실행 결과, 파일별 diff가 표시된다. 실행 전후의 실제 파일 내용을 비교하므로 요청한 내용과 관측된 결과를 구분할 수 있다. 차단한 요청은 실행 전 차단으로, 동일 내용 쓰기는 변경 없음으로 표시한다. 종료 이벤트가 없으면 결과 미확인으로 표시한다.

요청 미리보기는 160자, 파일별 diff는 16,384자까지 저장한다. 바이너리나 64 KiB 초과 파일의 본문은 생략한다. 지원 자격 증명 파일명이나 비밀 값 형식을 감지하면 본문 대신 해시 등 메타데이터를 남긴다. 자격 증명 값 형태가 들어간 파일 경로와 이동 대상 경로는 승인·실행 전에 차단한다. CLI와 관리 화면은 이전 감사 및 승인 기록의 지원 형식도 조회 시 가린다. 기존 기록 파일은 보존된다. 패턴 검사가 모든 민감한 내용을 식별하지는 못하므로 감사 로그에도 소스에 준하는 접근 권한이 필요하다. [설치본 감사 마스킹 검증](docs/final-installed-verification.md#감사-기록) · [파일 경로 마스킹 검증](docs/final-installed-verification.md#파일-경로-감사-마스킹-수정본)

[실제 Codex 세션의 조회 화면](docs/evidence/session-audit-view.txt) · [감사 원본](docs/evidence/session-audit.jsonl) · [호출 ID와 파일 상태 검증 결과](docs/evidence/session-audit-live.json)

## 시작 상태와 최종 변경 검토 및 확정

실제 예제는 `node scripts/demo.mjs --live --keep-for-review`로 실행한다. 출력의 directory 값을 아래 명령에 사용한다. 세션의 AI 작업이 끝난 상태에서 실행한다.

```powershell
node scripts/session-git.mjs review "<세션 폴더>"
node scripts/session-git.mjs commit "<세션 폴더>" "<방금 출력된 Review ID>"
node scripts/audit.mjs "<세션 폴더>"
```

review는 시작 체크포인트와 최종 파일의 Git 패치를 stdout에, 검토 ID를 stderr에 출력한다. 여러 번 편집한 파일도 최종 차이 한 번으로 표시한다. 파일 내용은 로컬 패치에 그대로 포함될 수 있다. 확정은 세션의 review.git 안에서 시작 스냅샷 커밋을 부모로 하는 session 브랜치를 만든다. 원본 저장소로 반영하는 단계는 별도다.

감사된 controlled_file 요청과 파일별 전후 해시로 최종 파일 상태를 재구성한다. 기록 밖 변경, 미완료·실패 행동, 복구된 세션, 순변경이 없는 세션은 확정 대상에서 제외한다. 다른 감사 행동이나 파일 변경으로 검토 ID가 달라지면 다시 검토해야 한다. 감사 근거가 없는 외부 변경은 단순 재검토로 승인할 수 없다. 이전 형식으로 생성된 파일별 증거 없는 세션은 새 세션으로 작업해야 한다. 커밋에는 일반 파일의 경로와 바이트를 담는다. Git은 빈 디렉터리를 추적하지 않는다. 최종 공개에는 캡처한 Git 트리를 사용하며 확정 직전에 파일 상태를 재검사한다. 외부 프로세스의 동시 파일 쓰기 잠금은 제공하지 않는다.

2026-11-18 실제 Codex 세션에서 원본 HEAD, index, 작업 파일에 각각 HEAD_CONTENT, STAGED, USER_DRAFT를 준비했다. 보호 파일 쓰기는 차단되고 note.txt만 AI_CHANGED로 바뀌었다. 검토 후 임의 수정을 추가하자 확정이 중단되고 확정 ref가 없음을 확인했다. 수정 복원 후 다시 검토·확정했을 때 커밋 부모의 note.txt는 USER_DRAFT였고 최종 값은 AI_CHANGED였다. 독립적으로 추출한 커밋 패치와 검토 출력이 바이트 단위로 일치했고 원본 HEAD, index 바이트 해시, 작업 내용과 미추적 파일 상태가 보존됐다.

재현 명령은 `node scripts/review-probe.mjs --live`다. [실제 검토 패치](docs/evidence/review-commit-live.patch) · [Codex 호출과 차단·확정 검증 기록](docs/evidence/review-commit-live.json)

## 확정 커밋을 원본에 반영

세션 생성 시 기록한 원본 프로젝트에 확정 커밋을 반영한다. commit 명령의 결과에서 전체 commit ID를 사용한다.

```powershell
node scripts/session-git.mjs apply "<세션 폴더>" "<확정 커밋 ID>"
```

관리 프로그램이 확정 기록, 세션 Git ref, 부모 체크포인트와 패치 해시를 검증하고, 부모와 커밋이 다른 파일만 선택한다. 일반 파일의 추가·수정·삭제를 지원한다. 모든 대상의 원본 바이트 또는 부재 여부와 Git 프로젝트 루트의 대상별 스테이징 항목을 먼저 검사한다. 어느 한 대상이라도 세션 시작 상태와 다르면 충돌 경로를 출력하고 종료한다. 관련 없는 파일의 변경은 허용한다. 원본의 HEAD·index는 유지하며 반영 결과는 원본 작업 트리의 변경으로 남는다.

성공 시 세션의 apply-audit.json에 커밋 ID와 대상 목록을 남긴다. 원본 바인딩이 없는 이전 세션은 적용할 수 없다. Windows에서는 각 파일을 쓸 때 배타적 핸들을 사용한다. 여러 파일은 차례로 반영하므로 중간 상태가 보일 수 있다. 여러 파일을 쓰다 일반 오류가 발생하면 이미 반영한 파일의 내용을 확인해 롤백을 시도한다. 프로세스 강제 종료 또는 롤백 실패로 apply-pending.json이 남으면 아래 복구 명령을 실행한다.

2026-11-18에 `node scripts/review-probe.mjs --live --apply`로 검증했다. 원본의 스테이징 값 STAGED와 작업 값 USER_DRAFT를 준비했다. Codex가 세션에서 note.txt를 AI_CHANGED로 수정한 뒤 원본에 CONCURRENT_USER_EDIT를 넣었을 때 충돌로 차단됐다. 실험용 충돌을 제거한 뒤 같은 확정 커밋을 반영했을 때 note.txt만 AI_CHANGED가 됐다. HEAD·index 파일의 SHA-256·스테이징 값·세션 도중 수정한 미추적 파일 NEW_USER_WORK가 유지됐다. 자동 테스트는 다중 파일 충돌의 사전 차단, 스테이징만 달라진 경우, 추가할 파일명 충돌, 추가·삭제·수정의 일괄 반영도 검증한다. [실제 Codex 정상 반영 및 충돌 검증 기록](docs/evidence/apply-commit-live.json)

### 원본 반영 중 강제 종료 복구

```powershell
node scripts/session-git.mjs recover-apply "<세션 폴더>"
```

관리 프로그램은 확정 커밋과 원본 프로젝트의 식별 정보를 재검증하고, 반영 완료를 기록한 파일을 역순으로 복원한다. 파일 내용과 파일 식별·변경 시각이 반영 직후의 기록과 일치할 때만 되돌린다. 이미 반영 직전 내용인 파일은 그대로 둔다. 관리 프로그램의 반영·복구 명령은 세션별 SQLite 잠금을 공유하며 프로세스 종료 시 운영체제가 잠금을 해제한다.

종료 코드 0은 복구 완료, 2는 사용자 확인이 필요한 파일이 남았다는 뜻이다. JSON 결과의 `restored`는 복원한 경로, `conflicts`는 보존한 충돌 경로다. 충돌이 있어도 다른 복구 가능 파일은 복원한다. 마지막 결과는 세션의 `apply-recovery.json`에 기록한다. 충돌이 남으면 `apply-pending.json`을 유지하고 재반영을 차단한다. 사용자가 충돌 파일을 반영 전 내용으로 정리한 뒤 같은 복구 명령을 다시 실행하면 나머지 기록을 마무리한다.

파일 쓰기 도중 또는 완료 기록 직전에 종료되어 쓰기 결과를 판별할 수 없는 파일은 충돌로 남긴다. 이전 형식의 저널에는 파일별 진행 기록이 없어 수동 확인이 필요하다. 복구 범위는 일반 파일의 내용과 존재 여부다. 복구 쓰기도 대상 파일의 배타적 핸들에서 수행한다. 파일 ACL·타임스탬프 복원과 전원 장애 복구는 별도 범위다.

실험은 `node scripts/apply-recovery-probe.mjs --live`로 재현한다. Codex가 세션에서 세 파일을 수정·삭제·추가하도록 요청한 뒤, 관리 프로그램이 앞의 두 파일을 원본에 반영한 시점에 반영 프로세스를 두 차례 강제 종료했다. 첫 복구는 작업 파일과 삭제된 미추적 파일을 복원했다. 두 번째 복구는 종료 후 편집된 파일을 충돌로 보고하고 삭제된 파일만 복원했다. 아직 반영되지 않은 경로에 사용자가 AI와 같은 내용으로 만든 파일도 유지됐다. 두 실험에서 HEAD, Git index의 SHA-256, 스테이징 값과 관련 없는 작업 파일이 보존됐다. [실제 Codex 검증 기록](docs/evidence/apply-recovery-live.json)

### 남은 충돌을 파일별로 검토하고 해결하기

먼저 `recover-apply` 결과의 `conflicts`에서 파일을 고른다. `review-conflict`는 현재 내용에서 반영 직전 상태로 돌아갈 때의 diff와 파일별 `reviewId`를 출력한다. diff의 `-`는 복원하면 사라질 현재 내용이고 `+`는 복원될 내용이다. 민감한 파일과 바이너리에는 본문 대신 크기와 해시를 표시한다.

```powershell
node scripts/session-git.mjs review-conflict "<세션 폴더>" "a.txt"
node scripts/session-git.mjs resolve-conflict "<세션 폴더>" "a.txt" keep "<a.txt의 reviewId>"

node scripts/session-git.mjs review-conflict "<세션 폴더>" "b.txt"
node scripts/session-git.mjs resolve-conflict "<세션 폴더>" "b.txt" restore "<b.txt의 reviewId>"
```

`keep`은 현재 내용이나 파일이 없는 상태를 유지한다. `restore`는 선택한 일반 파일을 반영 직전의 바이트 또는 부재 상태로 되돌린다. 링크나 디렉터리로 바뀐 경로에서는 `keep`만 제공한다. 두 선택 모두 처리 직전에 작업 파일의 해시와 식별·변경 정보를 검토 ID와 대조한다. 검토 결과가 달라지면 종료 코드 1로 중단하므로 다시 검토해야 한다. 관리 명령 간에는 잠금을 공유한다. Windows에서 파일을 변경하는 `restore`는 아래의 배타적 파일 핸들로 대상 파일도 보호한다.

선택한 파일이 처리되면 종료 코드는 0이다. 출력의 `conflicts`에서 남은 파일을 확인하고, `resolutions`에서 파일별 선택과 검토 ID를 확인할 수 있다. 마지막 파일을 처리하면 세션의 `apply-recovery.json`에 최종 결과를 남기고 보류 저널을 정리한다.

재현 명령은 `node scripts/apply-recovery-probe.mjs --live --resolve`다. [실제 Codex 세션의 파일별 검토·해결 기록](docs/evidence/conflict-resolution-live.json)

실제 세션에서는 `a.txt`를 검토한 뒤 내용을 다시 편집했다. 이전 검토 ID로 실행한 두 선택이 모두 종료 코드 1로 차단됐다. 새 검토 ID로 `keep`을 선택하자 최신 편집이 유지됐고, `b.txt`의 기존 검토 ID로 `restore`를 선택하자 작업 내용만 `B_WORKING_DRAFT`로 복원됐다. 처리 전후 Git index의 SHA-256, 두 파일의 스테이징 값 `STAGED`·`B_STAGED`, 원본 HEAD가 일치했다.

### 충돌 복원 직전의 외부 편집

Windows에서 `resolve-conflict … restore`는 공유 모드 0으로 대상 파일을 열고, 그 핸들에서 파일 ID, 변경·수정 시각, 링크 수와 종류, SHA-256을 확인한다. 검증을 통과하면 같은 핸들로 내용을 쓰거나 삭제를 표시한다. 부재 상태로 검토한 파일을 새로 만들 때에는 `CREATE_NEW`를 사용한다. 외부 저장이 먼저 끝나거나 다른 프로세스가 파일을 쓰기용으로 열고 있으면 복원을 중단하고 충돌을 보류한다. 복원 핸들이 먼저 열리면 닫힐 때까지 다른 프로세스의 일반 파일 쓰기·교체가 Windows 공유 규칙에 의해 차단된다. [Windows 파일 열기와 공유 규칙](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew)

이 파일 보호는 Windows의 원본 반영, 자동 롤백, 강제 종료 후 복구, 파일별 충돌 복원에 적용된다. 다른 OS에서 원본 쓰기가 필요한 작업은 중단된다. 복원 도중 전원 장애에 대한 원자성은 별도 범위다.

실험은 `node scripts/apply-recovery-probe.mjs --live --race`로 재현한다. 실제 Codex 세션에서 확정한 커밋을 일부 반영한 후 충돌 두 개를 준비했다. 실험용 CLI 프로세스에서 검토 ID 검사가 끝나고 Windows 복원 도우미가 시작되기 직전에 별도 Node 프로세스의 저장 완료를 기다렸다. 한 프로세스는 `a.txt`를 직접 수정했고 다른 프로세스는 새 파일을 `b.txt`로 교체했다. 각 복원은 종료 코드 1로 중단됐으며 최신 내용, 보류 중인 두 충돌, 원본 HEAD, 스테이징 값과 Git index의 SHA-256이 보존됐다. 이후 새 검토 ID로 요청한 `a.txt` 복원은 성공했다. [실제 Codex 세션 기록](docs/evidence/guarded-restore-live.json)

### 원본 반영·자동 복구 쓰기 직전의 외부 편집

`apply`는 전체 대상의 사전 검사에서 확인한 파일 식별 정보와 예상 내용의 SHA-256을 배타적 핸들에서 다시 확인한다. 새 파일은 경로가 비어 있을 때만 만들고, 수정·삭제는 확인한 핸들로 수행한다. 반영 완료 저널에는 같은 핸들에서 얻은 쓰기 직후의 식별 정보를 남긴다. 반영 오류 직후의 롤백과 강제 종료 후의 `recover-apply`는 이 기록과 확정 커밋의 내용을 기준으로 각 파일을 복원한다.

반영이 중단되면 `apply`는 종료 코드 1을 반환하고 앞서 쓴 파일의 롤백을 시도한다. 복구 중 외부 저장을 발견하면 해당 파일을 보존하고 안전하게 복원할 수 있는 다른 파일은 계속 처리한다. `recover-apply`의 종료 코드 2와 `conflicts` 목록은 파일별 검토가 필요한 상태를 뜻한다. 원본 Git index에는 쓰지 않는다.

재현 명령은 `node scripts/apply-recovery-probe.mjs --live --apply-race`다. 실제 Codex가 파일 수정·삭제·추가를 요청한 뒤 확정한 커밋을 사용한다. 실험용 외부 프로세스의 저장을 파일 보호 도우미 시작 직전에 완료시켜 직접 수정과 새 파일 교체를 각 명령에서 따로 검사한다. [실제 Codex 검증 기록](docs/evidence/guarded-apply-recovery-live.json)

네 실험에서 `apply`는 삭제 예정이던 `b.txt`에 외부 저장이 끝나자 중단하고 앞서 쓴 `a.txt`를 복원했다. 강제 종료 후 `recover-apply`는 `b.txt`를 복원한 뒤 외부에서 수정되거나 교체된 `a.txt`를 충돌로 남겼다. 네 번 모두 외부 저장 내용, 관련 없는 작업 파일, 원본 HEAD, Git index의 SHA-256, 스테이징 값 `STAGED`와 `B_STAGED`가 보존됐다.

2026-11-19에 독립된 실제 Codex 세션 두 개에서 자동 복구를 반복했다. 현행 요청 8회에서 b.txt는 모두 복원됐으며, 구버전 요청 형식 대조군 4회에서 같은 보류 증상을 재현했다. [최초 실패 시각, 파일별 오류 비교와 재현 방법](docs/recovery-deferral-investigation.md)

### 관리 프로그램 업데이트와 복구 호환성

관리 프로세스는 시작할 때 `src/write-helpers.json`을 한 번 읽는다. 새 반영 저널(형식 3)에는 선택한 `helperVersion`이 남는다. 이후 자동 롤백, 재시작 복구, 충돌 파일의 수동 복원도 그 버전을 사용한다. 복구할 때 스크립트와 C# 파일을 모두 찾을 수 있고 배포 목록에 기록된 SHA-256과 일치해야 한다. 해시는 텍스트 줄바꿈을 LF로 통일해 계산한다.

기존 형식 2의 파일별 진행 저널은 도우미 1로 해석한다. 복구 진행을 저장할 때 형식 3과 버전 고정 정보를 함께 기록한다. 진행 정보가 없는 초기 저널과 알 수 없는 형식은 수동 확인 대상이다. 도우미가 없으면 오류에 나온 버전을 같은 위치에 복원한 후 기존 세션에서 `recover-apply`를 다시 실행한다.

배포 시에는 관리자 설치 경로의 `src/helpers/<버전>/`에 새 버전의 두 파일을 먼저 준비하고, 준비가 끝난 디렉터리를 게시한 뒤 같은 파일시스템에서 배포 목록을 원자적으로 교체한다. 이미 게시한 버전의 파일은 그대로 보관한다. 구버전 프로세스와 보류 저널이 참조할 수 있기 때문이다. 버전 고정 기능 도입 이전에 시작한 프로세스를 위해 기존 `src/restore-reviewed.ps1`과 `src/ReviewedRestore.cs`도 보존한다. 배포 목록과 도우미 디렉터리는 관리자가 통제하는 설치 파일이다.

새 릴리스 사본에서 다음 배포 명령을 실행한다. 인수는 버전별 저널을 지원하는 관리 프로그램의 설치 경로다.

```powershell
node scripts/publish-write-helpers.mjs "<설치된 관리 프로그램의 src 폴더>"
```

이 명령은 누락된 버전 디렉터리 또는 그 안의 개별 파일을 복원하고 파일 검증 후 배포 목록을 교체한다. 이미 설치된 같은 버전의 내용이 다르면 경로를 표시하고 중단한다. 복구 오류에 필요한 버전이 표시되면 그 버전을 포함하는 릴리스에서 이 명령을 실행한 뒤 같은 세션으로 재시도한다. 데스크톱에서 실제 Codex 검증은 앱에 포함된 CLI를 사용하며 `CODEX_BIN`으로 실행 파일을 명시할 수 있다.

재현은 별도 실험용 설치 디렉터리에서 진행한다.

```powershell
node scripts/apply-recovery-probe.mjs --live --update-during
node scripts/apply-recovery-probe.mjs --live --update-restart
```

2026-11-23 Windows 실험에서 도우미 1로 시작한 반영은 `a.txt` 완료 직후 기본 버전을 2로 전환한 뒤에도 세 파일 모두 버전 1을 사용했다. 별도 세션에서는 두 파일 반영 후 프로세스를 강제 종료하고 기본 버전을 2로 올렸다. 저널에서 요구하는 버전 1을 실험용 설치 디렉터리에서 치우자 종료 코드 1과 필요한 경로가 표시됐고, 원본 쓰기 호출은 0건이며 보류 저널의 바이트도 보존됐다. 배포 명령으로 버전 1을 재설치한 뒤 같은 세션으로 복구하자 `b.txt`는 `B_WORKING_DRAFT`로 돌아왔고, 종료 후 사용자가 편집한 `a.txt`는 충돌로 남았다. HEAD, Git index 해시, 두 파일의 스테이징 값과 관련 없는 작업 파일은 보존됐다. 같은 실험에서 이전 형식 2로 재구성한 저널도 동일한 결과를 냈다. [반영 중 배포 기록](docs/evidence/helper-update-during-live.json) · [강제 종료·누락·재개 기록](docs/evidence/helper-update-restart-live.json)

### 같은 프로젝트의 여러 AI 세션 반영과 복구

같은 원본 디렉터리를 사용하는 관리 명령은 `%LOCALAPPDATA%/HookAI/projects`의 프로젝트 잠금을 공유한다. 원본의 device·inode 식별 정보로 키를 만들므로 세션 저장소가 달라도 같은 프로젝트를 조정한다. 세션의 AI 작업과 diff 검토는 병행할 수 있다. 원본의 반영, 자동 복구, 충돌 검토·해결은 프로젝트 잠금 다음 세션 잠금을 얻어 순서대로 수행한다.

다른 관리 프로세스가 실행 중이면 종료 코드 1과 `Project busy`를 표시한다. 일부 반영이 남아 있는 경우에는 종료 코드 1과 `Pending project recovery`, 소유 세션 ID, `recover-apply` 명령을 표시하고 원본을 쓰기 전에 중단한다. 소유권은 원본 쓰기에 앞서 별도 파일에 보존한다. 강제 종료로 운영체제 잠금이 풀려도 이 기록과 복구 저널이 남아 다음 세션을 막는다. 복구의 `conflicts`가 비거나 마지막 파일을 해결하면 소유권을 정리한다. 다음 세션은 대상 파일과 스테이징 상태를 자신의 시작 시점과 다시 대조한다.

소유권 저장 직후 첫 진행 저널을 만들기 전에 종료된 경우와, 최종 반영 영수증을 저장한 뒤 소유권 정리 전에 종료된 경우에는 다음 명령이 이전 세션의 쓰기 티켓을 폐기한 뒤 소유권을 정리한다. 소유 세션의 감사 기록이 없어졌으면 그 세션의 경로를 표시하고 중단한다. 보류 중인 세션 디렉터리를 보관해야 복구할 수 있다.

등록된 기존 세션의 pending도 탐색한다. 등록 전의 세션은 기본 저장소와 호출한 세션과 같은 사용자 지정 저장소에서 찾아 채택한다. 다른 임의의 사용자 지정 경로에 보관된 구형 세션은 해당 세션으로 `recover-apply`를 실행해 먼저 확인해야 한다. 조정 범위는 동일한 관리 계정과 공통 HookAI 데이터 루트를 쓰는 관리 프로그램이다. 프로젝트 잠금을 지원하기 전의 관리 프로세스는 작업을 끝내고 새 버전으로 전환해야 한다.

재현 명령은 다음과 같다. 세 시나리오 각각 별도 원본 프로젝트와 독립된 실제 Codex 세션 두 개를 사용한다.

```powershell
node scripts/project-coordination-probe.mjs --live
```

개별 시나리오는 `--scenario=concurrent`, `--scenario=recover`, `--scenario=recover-user`로 선택한다. [검증 결과와 원자료](docs/project-coordination-verification.md)

2026-11-24에 서로 다른 실제 Codex 세션 6개로 세 시나리오를 검증했다. B는 실행 중인 A 또는 A의 미완료 반영 때문에 원본 쓰기 도우미 호출 0건으로 차단됐다. A 복구 후 B는 정상 반영됐으며, 사용자 편집이 있으면 재시도도 충돌로 중단됐다. 원본 HEAD·Git index·스테이징 값과 관련 없는 작업 파일이 보존됐다.

전체 자동 테스트는 `npm test`에서 39개가 통과했다.
