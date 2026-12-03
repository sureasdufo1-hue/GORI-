# 개발 스킬 운영 계획

## 의견

스킬은 개발 절차와 검토 품질을 돕는 지침이다. 제품에 포함할 실행 라이브러리, AI 연결 어댑터, 샌드박스 또는 복구 엔진을 대신하지 않는다. 스킬 수를 늘리는 것보다 실제 작업 시점에 맞게 사용하는 것이 중요하다.

프로젝트 전용 설치 경로: `.agents/skills/`. 전역에 이미 설치된 스킬과 별도로 이 프로젝트에서 참조할 공식 사본을 확보한다. 새 스킬은 다음 대화 턴부터 사용 가능하다.

## 다운로드 대상

출처: [OpenAI 공식 skills 저장소](https://github.com/openai/skills/tree/main/skills/.curated).

| 스킬 | 사용 시점 | 기대 산출물 |
|---|---|---|
| cli-creator | 코어 API를 CLI로 노출할 때 | 명령 계약, 일관된 출력·오류 처리 |
| security-threat-model | 실행 경계와 저장소 설계 검토 시 | 자산, 신뢰 경계, 공격 경로와 대응 |
| security-best-practices | 구현 언어 확정 후 보안 검토 시 | 언어별 보안 검토 및 수정 |
| playwright | 웹 기반 관리 화면 구현 후 | 승인·감사·복구 사용자 흐름 검증 |

설치 시점의 파일 해시를 `skills-manifest.json`에 기록한다. 해시는 로컬 사본 비교용이며 공급망 안전성을 증명하지 않는다. 사용한 upstream ref가 main이면 재다운로드 결과가 바뀔 수 있으므로 배포 준비 단계에서 검토된 commit SHA로 고정한다.

## 추가 조사 및 설치 — 2026-10-26

기존 4개는 유지하고 다음 3개를 프로젝트에 추가 설치했다. 출처는 커뮤니티 저장소 [obra/superpowers](https://github.com/obra/superpowers)이며 OpenAI 공식 스킬은 아니다. 설치 ref는 `2ce8aa15d05bd57213e6f746f953aafb7ded7a8b`로 고정했다.

| 추가 스킬 | 선정 이유 | 적용 범위 |
|---|---|---|
| systematic-debugging | 훅 누락·프로세스 종료·파일 복구 실패의 근본 원인 추적 | 재현, 경계별 증거 수집, 가설 검증 |
| test-driven-development | 파일 손실과 승인 우회에 대한 회귀 방지 | 복구·정책·상태 전이 등 핵심 동작의 실패 테스트부터 구현 |
| verification-before-completion | 근거 없이 복구·테스트 성공을 선언하지 않도록 검증 | 실행 결과 및 변경 내역 확인 후 완료 보고 |

검색 시 Skills CLI는 systematic-debugging의 설치 수를 약 308.1K로 표시했고 GitHub API는 저장소 stars를 305,241로 반환했다. 수치는 조회 시점의 참고 정보이며 품질이나 안전성 보증이 아니다. 세 SKILL.md 본문을 검토한 뒤 설치했다. 부속 실행 스크립트는 내려받기만 했으며 실행하지 않았다.

이 스킬들의 엄격한 테스트·승인·삭제 지침도 사용자 요청과 상위 실행 규칙보다 우선하지 않는다. 기존 코드를 자동 삭제하거나 단순 문서 수정마다 테스트를 강제하는 용도로 사용하지 않는다. 디버깅 문서의 `superpowers:` 접두 참조는 이 프로젝트에 설치된 동일 이름의 스킬로 해석한다.

추가 보류: 특정 AI의 훅 전용 스킬(연결 대상 미정), React/WinUI 전용 스킬(UI 미정), 클라우드 배포·DB 운영 스킬(MVP 범위 밖), 전체 워크플로 및 자동 위임 묶음(불필요한 절차 중복).

재설치 명령은 Codex skill-installer의 `install-skill-from-github.py --repo obra/superpowers --ref 2ce8aa15d05bd57213e6f746f953aafb7ded7a8b --path skills/systematic-debugging skills/test-driven-development skills/verification-before-completion --dest .agents/skills`다. 기존 대상 폴더가 있으면 설치기가 중단하므로 업데이트는 별도로 검토한다.

## 전역 스킬 재사용

openai-docs는 Codex를 연결 대상으로 선택했을 때 공식 연동 자료 확인에 사용한다. winui-app 또는 aspnet-core는 해당 기술 선택 시에만 적용한다. 지금은 UI나 서버 프레임워크를 정하지 않았으므로 추가 설치하지 않는다.

## 적용 원칙

작업에 맞는 SKILL.md를 읽고 적용한다. 실행 파일과 네트워크 동작을 포함한 스킬은 실행 전에 내용을 검토한다. 모든 스킬을 동시에 적용하거나 스킬 지침을 제품의 보안 정책으로 취급하지 않는다. 프로젝트별 추가 스킬 작성은 반복 작업과 검증된 절차가 생긴 뒤 진행한다.
