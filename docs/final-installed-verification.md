# Windows 설치본 검증

2026-12-02 Windows에서 각 검증마다 별도 설치 경로와 합성 Git 프로젝트를 사용했다. 아래 통합 검증은 `0.1.0-d320ffccf0f677a65c50f8da6641a2c15b9f3bfadc4cec2214f9e24fcf47b9a3`로 실행했다. 이후 체크포인트 오류 표시를 보강한 설치본도 별도로 검증했다. [출시 점검표](release-readiness.md)

## 설치 ZIP

`node scripts/build-release.mjs`로 빌드한 ZIP은 149,615바이트이고 SHA-256은 `8a039aaa8cd738061f9641167c162e66be79551a6c3338d4caa1fd0f2c2e88d0`이다. 압축을 풀어 런타임 파일과 manifest의 해시, 복구 도우미 버전 1~5, 격리 프로젝트 테스트 실행기와 설치 안내를 확인했다. 이 ZIP을 별도 사용자 경로에 설치해 실제 실행기의 관리 화면이 HTTP 200으로 응답했고, 세션·프로젝트 목록이 비어 있었다. 반복 빌드 결과의 바이트 일치와 기존 ZIP 보존도 자동 테스트로 확인했다.

자동 회귀 전체 실행에서는 168개 중 167개가 통과했다. 한 건은 압축 해제 후 정상 설치를 기다리는 테스트의 30초 제한을 초과했다. 별도 실행에서 `ETIMEDOUT`가 발생한 설치 단계를 확인해 테스트 제한을 90초로 늘린 뒤 패키징 테스트 3개를 모두 통과했다. 이 조정은 테스트에만 적용했다.

## 일반 Git 프로젝트와 실제 Codex

실행 환경은 Windows 11 빌드 `26100.9974`, Node.js `24.18.0`, 정책 `file-policy/3`이었다. 시작 체크포인트에는 파일 5개와 디렉터리 1개가 포함됐고, 파일 본문 합계는 817바이트였다.

관리 데이터 폴더 바깥의 일반 Git 프로젝트에서 독립 실행형 Codex CLI 0.149.1로 Windows 보호 검사를 실행했다. 설치본 관리 API에서 시작한 Codex App Server에 보호 파일 쓰기와 수정 가능한 `settings.json` 변경을 요청했다. 보호 파일 쓰기는 거부됐고 `settings.json`만 변경됐다. 보호 검사와 실제 실행 전후에 비교한 프로젝트·상위 경로 46개의 Windows 보안 설명자는 일치했다.

설치본의 구문 검사와 읽기 전용 사본의 격리 Node 테스트가 통과했다. 검사 결과는 행동 ID로 감사에 연결됐고 테스트용 프로세스와 AppContainer 프로필이 정리됐다. 검토한 전체 diff는 세션 Git 커밋의 diff와 일치했다.

외부 편집을 추가한 상태에서 반영을 요청하자 HTTP 409와 충돌 파일이 반환됐으며, 외부 편집 내용이 유지됐다. 합성 원본을 반영 전 내용으로 맞춘 다음 확정 커밋을 다시 요청하자 HTTP 200으로 `settings.json`에만 반영됐다. 원본 HEAD, Git index 바이트, 기존 스테이징과 관련 없는 작업 파일은 보존됐다. [실행 증거](evidence/final-installed-external-live.json) · [재현 스크립트](../scripts/final-installed-external-live-probe.mjs)

## 작업 사본 복구

설치본에 결정적으로 같은 파일 상태를 만들기 위해 합성 행동을 사용했다. 파일 생성·수정·승인 삭제·승인 이동 후 관리 화면에서 복구하자 포함 범위가 시작 manifest와 일치했다. 제외 파일과 junction은 보존됐고 제외된 파일의 내용은 구조 백업과 복구 증거에 들어가지 않았다.

별도 세션에서는 설치된 복구 CLI가 첫 파일 `scratch/nested/remove.txt`를 처리한 직후 종료됐다. 디스크에 기록한 버전 3 저널을 확인한 뒤 설치 실행기로 관리 프로세스를 다시 띄우고 같은 세션을 복구했다. 복구 응답은 HTTP 200이었고 시작 manifest와 일치하며 `recovery.verified`에 재개 기록이 남았다. 원본 HEAD와 index 바이트, 기존 작업과 제외 경로를 확인했다.

다른 합성 세션에서는 별도 Windows 프로세스가 변경된 `note.txt`를 읽기 공유로 잠갔다. 설치된 복구 CLI는 파일 공유 오류로 종료 코드 1을 반환했다. 잠근 파일은 그대로 유지됐고 `recovery-pending` 상태와 버전 3 저널이 남았다. 잠금 해제 뒤 새 CLI로 재시도하자 시작 manifest와 일치했고 제외 항목, 원본 HEAD·index·스테이징·작업 파일이 보존됐다.

체크포인트를 변경한 별도 세션에서는 신규 행동과 검토·복구가 무결성 오류로 중단됐다. 새 복구 성공 기록이나 구조 백업은 생성되지 않았고, 설치 화면의 일반 상태값은 `ready`였다. 오류는 작업 요청 응답에 표시됐다. [설치본 복구 증거](evidence/final-installed-recovery.json) · [재현 스크립트](../scripts/final-installed-recovery-probe.mjs) · [실제 Codex 작업 사본 복구](workspace-scope-recovery-verification.md)

## 감사 기록

실제 설치본의 CLI와 브라우저에서 새 형식 및 이전 형식 감사 기록을 조회했다. GitHub 토큰, AWS 임시 액세스 키 ID, JWT와 JSON의 `Authorization` 헤더를 닮은 합성 값은 새 감사 기록에 마스킹됐고 CLI·브라우저·조회 API에서도 보이지 않았다. 일반 파일 변경 diff는 조회할 수 있었으며 이전 감사 파일은 바이트 단위로 유지됐다. [감사 마스킹 증거](evidence/final-installed-audit-privacy.json) · [GitHub 자격 증명 형식](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/github-credential-types) · [AWS IAM 식별자](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_identifiers.html) · [RFC 7519](https://datatracker.ietf.org/doc/rfc7519/)

## 중복 행동과 미완료 감사의 재시작

설치본과 합성 행동으로 같은 ID의 동일 요청을 두 번 보내 파일과 감사에 한 번만 반영되는지 검사했다. 같은 ID에 다른 인자를 요청하자 거절됐다.

두 번째 행동은 작업 사본에 적용한 뒤 완료 감사의 일부 330바이트를 기록하고 작업 프로세스를 강제 종료했다. 새 설치 CLI의 상태는 `recovery-pending`과 `AUDIT_INCOMPLETE`였고 검토·확정과 이전에 확정한 커밋의 원본 반영이 차단됐다. 복구가 시작 manifest와 일치했으며 잘린 감사 조각과 그 앞의 완전한 감사 행, 원본 HEAD와 Git index 및 기존 작업이 보존됐다. 이 실험은 합성 감사 중단을 사용했다. [설치본 감사 중단 증거](evidence/final-installed-audit-restart.json) · [재현 스크립트](../scripts/final-installed-audit-restart-probe.mjs) · [실제 Codex의 저장 오류 주입](storage-failure-verification.md#실제-codex-세션)

## 체크포인트 상태 표시 수정본

릴리스 `0.1.0-d87d837f9715b5b7f942380a705a4a4c600adc800f0025f3797d63caf3e4222f`의 ZIP은 150,035바이트다. SHA-256은 `9b3d1350749e1d74f2d2d65df5f16cc4c223201a9653228ea54982148681b16e`이다. 실제 ZIP을 압축 해제해 별도 사용자 경로에 설치했다. 설치본 무결성, 관리 화면 HTTP 200, 초기 세션·프로젝트 목록을 확인했다.

체크포인트가 바뀌거나 누락되면 CLI와 관리 API가 `BASELINE_INTEGRITY`를 표시한다. 실행이 끝난 세션은 `checkpoint-invalid`로 표시하고 감사 내역은 계속 조회할 수 있다. 실행 중인 세션은 기존 실행 상태와 중지 기능을 유지한다.

설치본에서 체크포인트를 손상시킨 합성 세션의 목록과 상세 응답은 HTTP 200으로 세션 ID와 감사 기록을 반환했다. 브라우저에는 두 화면 모두 **체크포인트 오류**가 표시됐고 변경 diff를 열 수 있었다. 검토와 복구 버튼은 비활성화됐고 직접 API 요청도 HTTP 409로 종료됐다. 원본 HEAD, Git index, 스테이징과 작업 파일이 보존됐다. [설치본 체크포인트 증거](evidence/checkpoint-status-installed.json)

같은 릴리스의 정상 흐름도 실제 Codex로 검증했다. Windows 권한 검사에는 독립 실행형 CLI 0.149.1, 작업 세션에는 Codex Desktop App Server 0.171.0-alpha.13.2를 사용했다. 첫 실험에서 독립 실행형 CLI를 App Server로 지정했을 때 필요한 `skip_host_skill_discovery` 기능이 없어 초기화 전에 중단됐다. 실행 파일을 맞춘 뒤 새 합성 프로젝트에서 보호 파일 쓰기 거부, 격리 테스트, 검토 diff와 커밋 diff 일치, 외부 편집 충돌 차단과 정상 반영을 확인했다. 원본 HEAD, Git index, 스테이징과 관련 없는 작업이 보존됐고 원본과 상위 경로 46개의 ACL도 일치했다. [수정본의 실제 Codex 검증](evidence/checkpoint-status-external-live.json)

이 수정본의 세션 상태, 관리 화면, 저장 실패, Windows 프로세스 Job과 저장 시험 동기화 회귀 테스트 36개가 모두 통과했다. 첫 실행에서는 Job 테스트의 시험 프로세스 준비 시간이 30초를 넘었고, 같은 테스트의 단독 실행 및 전체 대상 재실행은 통과했다.

## 파일 경로 감사 마스킹 수정본

릴리스 `0.1.0-90d086d9cd72d2b8947118a39ef9106cf8a55875672a4658d575eb1ea2e6b57c`의 설치 ZIP은 150,844바이트이며 SHA-256은 `4c2a64e4f891bde5451337974e1fa9c585a81408a1d1105738f941142407f010`이다. 받은 ZIP의 파일 58개를 검증하고 별도 경로에 설치했다.

설치본은 지원하는 자격 증명 형식이 포함된 쓰기 경로와 이동 대상 경로를 `deny.sensitive-argument`로 판정했다. 파일과 승인 요청이 생성되지 않았고 새 감사의 해당 경로는 마스킹됐다. 일반 파일 변경과 diff 표시는 계속 동작했다. CLI와 관리 API에서 이전 감사·승인 기록의 해당 경로를 조회할 때도 값을 숨겼으며, 이전 기록 파일은 바이트 단위로 보존됐다. [설치본 경로 마스킹 증거](evidence/audit-endpoints-installed.json)

직전 릴리스의 전체 자동 테스트 176개 중 175개가 통과했다. 일반 Git 경계 검사의 테스트 호출 한 건에서 `ETIMEDOUT`를 재현했으며, 테스트의 제한을 조정한 뒤 해당 파일의 테스트 8개가 모두 통과했다. 경로 마스킹 수정본에서는 관련 테스트 5개와 설치 경로 검증을 통과했다.

경로 마스킹 수정본의 Windows 병렬 회귀는 Node.js 24.18.0과 Codex CLI 0.149.1에서 181개 중 177개가 통과했다. Codex 정상 종료 시험은 10초 제한에 걸렸고, 취소 시험은 App Server를 시작하기 전 Windows PowerShell의 모듈 로딩에서 `AccessViolationException`으로 실패했다. 일반 Git 검사 두 건은 `EXTERNAL_PROJECT_UNSAFE`를 반환했다. 그중 ACL 변경 감지 시험의 원인은 `codex --version` 시간 초과였고, 일반 Git 경로 확인 시험은 로그에서 하위 원인을 확인할 수 없었다.

같은 코드에서 Codex 시험 두 건을 각각 재실행하고 일반 Git 검사 두 건을 직렬로 재실행해 모두 통과했다. 일반 Git 경로 확인 CLI는 36.685초 만에 정상 응답했고 ACL 변경 후 이전 확인 결과의 재사용도 차단됐다. 재실행에서 테스트와 런타임의 시간 제한은 동일했다.

같은 수정본을 Windows 빌드 26100에서 `node --test --test-concurrency=1 'test/*.test.mjs'`로 전체 재실행했다. 181개가 모두 통과했고 실패·취소·건너뜀은 0개였다. 종료 코드는 0, 실행 시간은 약 26분이었다. 전체 로그의 SHA-256은 `5391dda213d898c27e804bd6c289f22ec1b72082d30406682f9b0682a3a185b0`이다.

## 긴 Windows 세션 경로

릴리스 `0.1.0-92cf81d3cb57510a60a6be610554a5fb583e075d85f7b0e4249f67bc2ab73543`의 설치 ZIP은 151,267바이트이며 SHA-256은 `4498f9997f2587637f2d17817a7ee156afc0105c57905d0ec950c6b7efeeecdd`이다. 수정 전에는 승인 잠금 경로 255자에서 SQLite 트랜잭션을 시작할 수 없었다. Windows 확장 경로를 사용해 같은 잠금 파일과 저널을 열도록 수정했고 승인 요청 준비 디렉터리에도 적용했다. 감독기는 보호된 프로젝트 관리 디렉터리에서 컴파일해 짧은 이름으로 세션에 게시한다. 이전 감독기 파일명과 해시를 사용하는 세션도 복구할 수 있다.

승인·운영 CLI·프로세스 감독 회귀 테스트 16개를 통과했다. 실제 Codex는 세션 경로가 234자인 설치본에서 파일을 수정했다. 대시보드 시험의 로컬 HTTP 연결이 실패하면서 관리 프로세스가 종료됐다. 새 설치 CLI가 `interrupted` 상태를 읽었고, Windows Job의 프로세스가 0개임을 확인한 뒤 `restored`로 복구했다. 체크포인트의 세 파일과 원본 HEAD, Git index, 스테이징, 작업 파일과 미추적 파일이 보존됐다. 연결 로그는 그대로였고 감사에는 복구 기록만 추가됐다. 이 실행의 실제 Codex 승인 대기는 확인하지 못했다. [긴 경로 CLI 복구 증거](evidence/long-path-recovery-92cf81d3.json)

설치 디렉터리도 깊게 구성한 별도 실행에서는 Windows PowerShell 5.1이 권한 격리 스크립트를 `-File`로 열기 전에 실패했다. 별도 합성 경로에서 PowerShell 5.1과 .NET Framework C# 컴파일러가 278자 입력 파일 경로를 일반 표기와 확장 표기에서 모두 열지 못하는 것을 재현했다. 세션 경로 실험은 같은 ZIP을 길이 64자인 별도 설치 경로에 설치해 수행했다.

92cf 수정본의 Windows 전체 직렬 회귀는 182개 중 181개가 통과했다. 제외 파일을 보존하며 중단된 복구를 재개하는 한 시험에서 두 번째 CLI가 시험 코드의 30초 제한을 넘겨 `ETIMEDOUT`가 발생했다. 같은 코드로 이 시험만 다시 실행했을 때 통과했다. 이후 시험 코드의 복구 명령 대기 한도를 90초로 조정하고, 제외 범위 복구 테스트 파일의 8개를 모두 통과했다. 제품 실행 파일과 설치 ZIP은 동일한 릴리스다. [복구 시험](../test/workspace-scope-recovery.test.mjs)

### 실제 승인 대기 중 종료와 CLI 복구

같은 92cf 설치본에서 234자 세션 경로와 255자 승인 DB 경로를 사용했다. 실제 Codex의 파일 쓰기가 완료되고 삭제 요청이 승인 대기 상태에 들어간 뒤 시험용 관리 프로세스를 강제 종료했다. 새 CLI가 같은 세션을 `interrupted`로 식별했다. Windows Job의 프로세스 수가 4개에서 0개로 줄었고, 복구 뒤 `restored`가 표시됐다. 대기하던 삭제 승인은 취소됐으며 같은 승인 ID를 나중에 제출했을 때 종료 코드 1로 거부됐다.

쓰기 완료는 한 건이었고 삭제 완료는 0건이었다. 강제 종료 전후의 연결 로그가 같았으며 감사에는 복구 기록 두 건만 추가됐다. 세션 작업 사본은 시작 체크포인트와 일치했고, 원본 HEAD, Git index, 스테이징, 작업 파일과 미추적 파일이 모두 보존됐다. [설치본 CLI 검증 증거](evidence/installed-producer-restart-92cf81d3.json) · [재현 스크립트](../scripts/producer-restart-live-probe.mjs)
