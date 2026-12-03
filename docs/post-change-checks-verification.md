# 변경 후 구문 검사 검증

세션이 끝난 뒤 관리 화면의 **변경 검사 실행** 또는 CLI의 `session check`로 세션 시작 이후 새로 추가됐거나 바뀐 JSON과 JavaScript 파일을 검사한다. 검증된 작업 사본의 파일 내용을 읽어 구문을 검사하며 JavaScript는 Node 파서의 구문 검사 모드로 처리한다. 검사 결과에는 파일 경로, 종류, 상태, 행동 ID와 정해진 오류 코드가 담긴다. 파일 본문과 파서의 원시 오류 출력은 검사 기록에서 제외한다.

결과는 성공, 실패, 미실행, 검증 불가로 표시한다. 프로젝트 테스트는 별도 단계이며, 실행하기 전에는 `미실행`으로 표시한다. 새 검사 기록은 이전 검토 ID를 무효화한다. 검사에 실패한 상태에서는 새 검토 ID로도 확정이 차단되며, 통과한 검사 뒤 확정한 커밋은 같은 검사 ID를 보존한다. 작업 사본이 바뀌어 감사를 다시 입증할 수 없으면 화면에 검증 불가를 표시하고 확정을 중단한다. [프로젝트 테스트 격리 검증](project-test-isolation-verification.md)

## 실제 Codex 2회 검증

2026-12-02에 Windows 합성 Git 프로젝트에서 실제 관리 Codex 세션 두 개를 실행했다. 둘 다 종료 확인과 Windows Job의 프로세스 종료를 검증했다.

| 시험 | 확인한 결과 |
|---|---|
| 유효한 JavaScript와 JSON 변경 | 두 파일이 구문 검사를 통과했다. 실행 시 예외를 던질 JavaScript도 구문 검사에서만 처리했다. 파일별 결과는 해당 Codex 작업 ID와 연결됐다. |
| 검사 전·후 검토 | 검사 전 검토에는 `미실행`이 표시됐다. 검사 후 이전 검토 ID로 확정하면 거부됐고, 새 검토로 생성한 커밋의 diff는 검토한 diff와 바이트 단위로 같았다. |
| 잘못된 JSON 변경 | `syntax-error`로 검사에 실패했다. 가장 최근 검토 ID로도 확정이 차단됐고 세션 커밋이 생성되지 않았다. |
| 원본 및 감사 보존 | 원본 Git HEAD, index 바이트, 스테이징 상태, 작업 중 파일과 미추적 작업이 유지됐다. 검사 이벤트는 검사 ID와 행동 ID를 담았다. |
| Chrome 관리 화면 | 별도 합성 세션에서 검사 실행, 결과 표시, 재검토 후 확정, 검사 실패 시 확정 버튼 비활성화를 실제 서버에 연결해 확인했다. |

자동 테스트는 `검증 불가`와 `실패`의 구분, 명시적인 프로젝트 테스트 미실행, 검사 중 관리 잠금 유지, 외부 편집 뒤 이전 검사 결과에 의한 확정 거부를 추가로 확인한다. [검증 결과 JSON](evidence/session-checks-live.json)

```powershell
node scripts/hook-ai.mjs session check "<세션 폴더>"
node --test test/static-checks.test.mjs test/session-checks.test.mjs test/dashboard.test.mjs
node scripts/session-checks-live-probe.mjs --live
```
