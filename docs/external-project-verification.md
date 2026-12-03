# 일반 Windows Git 프로젝트 연결 검증

HookAI 관리 폴더 밖의 로컬 Git 프로젝트를 선택할 수 있다. 세션 사본, 체크포인트, 감사 파일은 기존 HookAI 저장소에 둔다. 원본 프로젝트와 상위 폴더의 권한은 현재 설정으로 검사하며, 원본에 권한을 설치하는 단계는 관리 소유 프로젝트에만 적용된다.

```powershell
node scripts/hook-ai.mjs project inspect "C:\path\to\project"
node scripts/hook-ai.mjs session plan "C:\path\to\project"
node scripts/hook-ai.mjs session start "C:\path\to\project" --request-file "C:\path\to\request.txt"
```

## 시작 전 경계

- 검사 대상은 고정 로컬 NTFS의 일반 Git 루트다. `.git`은 원본 아래의 실제 디렉터리여야 한다. 외부 `.git` 경로, Git 설정 포함 파일, 재분석 지점과 파일 하드 링크는 검증에서 거부된다. 원본과 앵커에 필요한 상위 경로까지 최대 16,384개 객체를 확인한다. [Git 저장소 구조](https://git-scm.com/docs/gitrepository-layout)
- 관리 프로세스가 소유자와 DACL을 읽는다. 관리 계정과 정해진 Windows 관리 주체 이외에 변경 권한을 부여한 ACE가 있으면 시작을 차단한다. 일반 파일·폴더의 쓰기·삭제·권한 변경과 각 부모의 하위 항목 삭제 권한을 함께 확인한다. [Windows 파일 권한](https://learn.microsoft.com/en-us/windows/win32/fileio/file-access-rights-constants) · [Windows 삭제 권한](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-deletefilew)
- 독립 실행형 Codex CLI의 Windows 샌드박스로 오프라인·온라인 실행 계정을 각각 확인한다. 고정된 검사기는 쓰기 권한을 요청한 핸들을 열었다 닫을 뿐 파일을 쓰지 않는다. 실제 쓰기 권한이 있는 전용 대조 파일의 핸들이 열리는지 먼저 검사한다. 원본에서 권한이 허용되거나 접근 거부 외의 오류가 발생한 경로는 미확인으로 처리한다. 독립 실행형 CLI는 `CODEX_SANDBOX_BIN` 또는 `PATH`의 `codex`를 사용한다. [Windows 파일 열기](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew)
- 검사기와 대조 파일은 HookAI의 전용 경로에 둔다. 프로필에서 읽기·쓰기를 허용하는 경로는 이 전용 경로로 한정한다. 두 실행 계정과 ACL 해시는 세션 시작 감사에 남긴다. Codex 턴을 보내기 전에 원본 경로 식별자와 ACL 해시를 다시 확인한다.

## 검증 결과

Windows 11에서 독립 실행형 Codex CLI 0.149.1로 두 실행 계정의 경계를 확인했다. 사용자 프로필 아래에 만든 일반 Git 프로젝트에서 원본과 상위 경로 32개를 검사했다. 실제 관리 Codex 세션은 격리 사본의 `note.txt`만 변경했다. 검토한 diff와 확정 커밋 diff가 일치했다. 원본에서 그 파일을 따로 편집한 뒤 반영을 시도하자 충돌로 중단했고 새 편집을 보존했다. 반영 전 작업본을 다시 준비한 뒤 명시적 원본 반영에 성공했으며 Git HEAD, index 바이트, 스테이징 값과 미추적 작업 파일이 보존됐다. 원본과 상위 폴더의 소유자·그룹·DACL 바이너리는 검사 전후, 실제 작업·충돌 차단·반영 이후 모두 일치했다. [실제 실행 기록](evidence/external-project-live.json)

자동 테스트는 쓰기 권한이 있는 자식 파일이나 상위 폴더의 하위 삭제 권한을 발견하면 세션 게시 전에 중단함을 확인했다. `.git` 파일·junction과 Git 루트가 아닌 디렉터리도 차단했다. 이미 안전 판정을 받은 파일에 읽기 권한만 추가해도 기존 ACL 증거를 재사용할 수 없었다.

최종 회귀 실행에서 검사가 끝난 뒤 임시 디렉터리를 정리할 때 Windows `EPERM`이 발생했다. 실제 두 Windows 샌드박스 검사 뒤 별도 프로세스가 시험 작업 디렉터리를 잠시 점유하도록 해 같은 오류를 재현했다. 수정 후에는 동일한 관리 디렉터리인지 확인하면서 일시적인 삭제 오류만 제한 시간 안에서 재시도한다. 같은 재현에서 디렉터리가 정리됐고, 원본 파일·ACL·Git index가 유지됐다. 다른 디렉터리로 바뀌거나 제한 시간 안에 정리되지 않으면 검사를 중단한다.

초기의 넓은 읽기 프로필은 설치된 Windows 샌드박스가 검사 폴더 바깥에 읽기 ACE를 추가하는 문제를 일으켰다. 경로를 전용 검사 폴더로 좁히고 원본·상위 폴더의 정확한 보안 설명자를 비교했다. 현재 보장은 시작 직전에 검증한 경로·ACL과 두 실행 계정에 적용된다. 이후 관리자가 권한을 바꾸거나 외부 폴더에서 파일을 옮겨 넣으면 Windows 권한이 바뀔 수 있다. Codex App Server는 관리 프로그램 계정에서 실행되고 자체 파일 실행 환경은 비활성화한다. [출시 점검표](release-readiness.md)

재현 명령은 `node --test test/external-project.test.mjs`와 `node scripts/external-project-live-probe.mjs --live`다.
