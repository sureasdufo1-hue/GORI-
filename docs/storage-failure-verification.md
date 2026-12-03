# 저장 실패 후 차단과 복구 검증

2026-12-02에 Windows에서 새 세션 체크포인트와 행동 감사 파일에 저장 실패를 주입했다. 파일 쓰기 지점에서 일부 바이트를 실제로 기록하고 `ENOSPC`를 반환하거나, 완료 행을 쓴 뒤 저장 확인 실패를 반환했다.

## 시작 체크포인트

초기 사본, 체크포인트와 시작 감사 기록은 준비 디렉터리에서 검증한다. 모두 준비된 후에만 세션 이름으로 게시한다. 체크포인트가 일부만 써지거나 첫 로그 게시가 실패하면 새 세션이 목록에 나타나지 않았고 `session.created`도 출력되지 않았다. 먼저 만들어 둔 세션은 계속 조회·복구할 수 있었으며 체크포인트와 원본 Git 상태가 보존됐다.

## 실행 중 감사 실패

파일 변경 전에 실행 의도 기록을 저장한다. 실행 완료 감사와 필요한 승인 결과가 저장된 뒤에만 이 기록을 제거한다. 감사 쓰기가 실패한 경우 같은 파일에 후속 행을 쓰지 않는다. 마지막 감사 조각이나 실행 의도 기록이 남아 있으면 상태에 `recovery-pending`과 `AUDIT_INCOMPLETE`를 표시하고 변경 검토·확정과 신규 원본 반영을 차단한다.

명시적 복구는 잘린 마지막 행을 `audit-tail-<SHA-256>.bin`에 그대로 보존하고, 검증된 감사 기록과 체크포인트로 이어간다. 이전 버전에서 오류 행이 덧붙여져 손상된 마지막 줄도 같은 방식으로 보존된다. 이전 감사 형식에서 실패 행 직전 순번 하나가 비어 있는 경우는 명시적 복구를 허용하고 검토를 차단한다. 중간 행 손상은 세션을 `unavailable`로 표시하며 다른 세션 목록을 읽을 수 있다. 복구 완료 기록이 다시 일부만 써져도 새 프로세스에서 복구를 재시도할 수 있었다. 두 실패의 감사 조각과 원본 상태가 보존됐고, 시작 파일 목록과 해시가 일치한 뒤 `restored`를 표시했다.

## 실제 Codex 세션

정상 운영 CLI 경로로 시작한 Codex가 합성 Git 프로젝트의 격리 사본에서 `note.txt`를 수정했다. 완료 감사 행 338바이트를 쓴 뒤 `ENOSPC`를 주입했다. 도구는 실패를 응답했고, 관리 CLI 종료 코드 `1`, 감사 불완전 상태, 검토 차단과 App Server의 종료 확인이 기록됐다. 별도 CLI 프로세스에서 복구한 결과 사본의 작업 초안이 돌아왔고, 감사 조각도 바이트 단위로 보존됐다. 전 과정에서 원본 HEAD, Git index 바이트, 스테이징 내용, 작업 파일과 미추적 파일이 유지됐다. [실행 원자료](evidence/storage-failure-live.json)

재현 명령은 `node --test test/storage-failure.test.mjs`와 `node scripts/storage-failure-live-probe.mjs`다. 위 결과는 저장 오류를 주입해 얻었다. 2026-12-02 사용자 요청에 따라 이번 출시 검증에서 실제 저장 공간 고갈 절차를 생략했다. 이후 검증에서 종료 기록이 없어도 Windows Job Object로 종료를 확인해 관리 사본을 복구했다. 운영체제에서 종료를 확인할 수 없는 세션의 체크포인트 복구는 보류된다. [프로세스 종료 검증](producer-restart-verification.md) · [출시 점검](release-readiness.md)

초기 병렬 회귀 실행에서 환경 격리 확인과 MCP 비활성화 후 재시작 테스트가 시간 초과됐다. 두 프로토콜 테스트는 시간 소요가 큰 Windows 쓰기 도우미 대신 실제 관리 읽기 정책으로 호출을 검증하도록 바꿨다. 중첩 쓰기와 승인 삭제는 별도 통합 테스트와 실제 Codex 실험에서 확인한다.

## 실제 용량 고갈 재현 절차

아래는 별도 실험에서 실제 저장 공간 고갈 검증을 재현할 때 사용하는 절차다.

별도 Windows 시험 환경에 고정 크기 NTFS 시험 볼륨을 준비한다. 시험 볼륨의 고유 ID, 전체·여유 바이트와 운영체제 빌드를 기록한다. 시험 프로세스의 `LOCALAPPDATA`만 해당 볼륨의 새 폴더로 지정해 `HookAI/sessions`를 그곳에 저장한다. 설치한 실행기, 합성 원본, 진단 출력은 여유가 있는 다른 볼륨에 둔다. 합성 원본은 먼저 설치본의 `project inspect`로 보호 경계를 확인한다. 사용할 시험 볼륨이 시스템·사용자 데이터와 분리되어 있는지 식별자로 확인한다. [가상 디스크 연결 권한](https://learn.microsoft.com/en-us/windows/win32/api/virtdisk/nf-virtdisk-attachvirtualdisk)

1. **T03. 시작 체크포인트.** 정상 세션 하나를 생성하고 체크포인트와 시작 감사 해시를 남긴다. 별도 세션의 합성 원본에 충분히 큰 파일을 넣어 `baseline.json` 쓰기가 NTFS 데이터 클러스터를 새로 할당하도록 한다. `ready.json`의 `requestedBytes`가 할당 단위보다 큰지 확인하고 시험 볼륨의 여유 공간을 소진한다. 실제 쓰기 실패 위치와 운영체제 오류를 기록한다. `session.created`나 AI 실행 결과가 없고 이전 체크포인트의 해시가 일치하는지 확인한다. 공간을 반환한 뒤 이전 세션의 조회·복구와 새 세션 시작을 다시 확인한다.
2. **T04. 행동 완료 감사.** 정상 시작한 세션의 작업 사본에 Codex가 파일을 쓰고 `action.executed` 행을 저장하기 직전에 시험 볼륨의 여유 공간을 소진한다. 완료 행이 파일의 기존 할당 범위를 넘어서도록 합성 변경을 준비한다. 완료 감사 저장 지점에서 실제 오류가 나면, 필요한 공간을 반환한 뒤 새 설치 CLI에서 성공 완료가 없고 `AUDIT_INCOMPLETE`로 신규 변경·검토·확정·반영이 차단되는지 확인한다. 남은 감사 조각이 있으면 그 바이트를 기록하고, 조각 없이 실행 의도만 남으면 행동 ID를 확인한다. 같은 세션을 복구한 뒤 시작 manifest 일치와 원본 HEAD·index·스테이징·작업 파일 보존을 확인한다. [Windows 파일 할당 크기와 EOF](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_standard_info)

두 시나리오에는 실행한 ZIP 해시, 시험 볼륨 ID와 여유 바이트, 오류가 발생한 쓰기 위치와 반환 코드, 재실행 전후 상태를 남긴다. Win32의 `ERROR_DISK_FULL`은 코드 112이며, 호출이 반환한 실제 코드를 함께 기록한다. [Windows 오류 코드](https://learn.microsoft.com/en-us/windows/win32/debug/system-error-codes--0-499-)

### 설치본 쓰기의 시작 시점 맞추기

두 시나리오는 소스 저장소의 시험용 preload를 검증된 설치 CLI에만 붙여 실행할 수 있다. PowerShell에서 `$TrialLocal`은 전용 시험 볼륨의 합성 사용자 프로필 경로, `$Sessions`는 그 안의 기존 정규 세션 디렉터리, `$Control`은 여유가 있는 다른 볼륨의 비어 있는 정규 디렉터리로 지정한다. 각 시험마다 제어 디렉터리를 새로 만들고 단계에 따라 `T03` 또는 `T04`를 선택한다. `$InstalledCli`는 검증된 설치본의 `scripts/hook-ai.mjs` 경로다.

```powershell
$env:LOCALAPPDATA = $TrialLocal
$env:HOOKAI_STORAGE_GATE = @{phase='T03'; storage=$Sessions; control=$Control; timeoutMs=120000} | ConvertTo-Json -Compress
node --import ./scripts/storage-exhaustion-gate.mjs $InstalledCli session start $Source --request-file $Request --storage $Sessions
```

다른 셸에서 `ready.json`에 적힌 대상 경로와 호출 종류를 확인한다. `beforeBytes`는 쓰기 전 논리 크기, `requestedBytes`는 쓰려는 바이트 수다. T04에서는 이 값과 실제 파일의 할당 크기를 대조한다. 전용 시험 볼륨의 여유 바이트를 기록한 뒤 다음처럼 동일한 nonce를 전달하면 기존 파일시스템 호출이 실행된다. 같은 nonce가 담긴 `result.json`에서 원래 호출의 결과를 확인한다.

```powershell
$ready = Get-Content -LiteralPath (Join-Path $Control 'ready.json') -Raw | ConvertFrom-Json
[IO.File]::WriteAllText((Join-Path $Control 'release'), $ready.nonce)
```

시험용 preload는 대상 쓰기 한 건의 시점을 맞추고 실제 호출 결과를 기록한다. `node --test test/storage-exhaustion-gate.test.mjs`에서 두 쓰기의 재개, 원래 파일시스템 오류 기록 및 제한 시간 만료를 확인할 수 있다. [시험 도구](../scripts/storage-exhaustion-gate.mjs)

릴리스 `0.1.0-d87d837f9715b5b7f942380a705a4a4c600adc800f0025f3797d63caf3e4222f`에서 충분한 저장 공간으로 두 일시 정지 지점을 확인했다. T03은 재개 전 새 세션을 게시하지 않았고 재개 후 체크포인트를 저장했다. T04는 재개 전 작업 사본 변경과 실행 의도가 있었고 재개 후 감사 행을 정확히 추가한 뒤 실행 의도를 정리했다. 기존 체크포인트·감사와 합성 원본의 Git 상태가 유지됐다. [설치본 동기화 증거](evidence/storage-exhaustion-gate-dry-run.json)

경로 마스킹 수정 설치본에서는 14,336바이트의 합성 `case.txt`를 사용했다. 호스트에서 T03의 체크포인트 쓰기는 19,248바이트였다. T04에서 같은 파일을 24바이트로 교체하니 완료 감사가 15,403바이트였고, 추가 뒤 파일 길이는 직전 할당 크기를 12,967바이트 넘었다. 두 쓰기는 정상 여유 공간에서 재개했다. [시험 데이터 크기 측정](evidence/storage-exhaustion-sizing-90d086d9.json)

### VMware 시험 게스트 준비

VMware Workstation Pro 17.5.2에서 `HookAI-Windows-Storage-Test`를 새로 생성했다. 2 vCPU, 6GiB RAM, 64GiB 증가형 OS 디스크, UEFI Secure Boot, 가상 TPM, NAT를 사용하며 공유 폴더는 비활성화했다. Windows 11 Enterprise LTSC 2024 x64 평가판 ISO는 Microsoft에서 받아 5,112,850,432바이트와 SHA-256 `67cec5865eaa037a72ddc633a717a10a2bed50778862267223ddb9c60ef5da68`을 확인했다. [Microsoft 평가판](https://www.microsoft.com/en-us/evalcenter/evaluate-windows-11-enterprise) · [VMware Windows 11 구성](https://knowledge.broadcom.com/external/article/315650)

고갈 시험용 256MiB VMDK는 OS 디스크와 별도로 만들었다. EFI 부팅 메뉴의 설치 CD로 부팅한 뒤 사용자가 Windows 설치 화면을 확인했다. Windows 설치를 마친 뒤 게스트에 시험 디스크를 추가하고, 게스트에서만 디스크 식별자와 NTFS 볼륨을 확인한다.

읽기 전용 `HookAI-guest-provisioning-90d086d9-trial.iso`의 SHA-256은 `773e7d7fc09df64c7ca66420c6678ff2f5d42da0d827bca039487cccc55a5105`이다. 설치 ZIP, Node.js, MinGit, 저장 시험 일시 정지 도구, 준비·예약·조정 스크립트의 목록과 해시를 오프라인으로 대조했다. 준비 스크립트는 구성 파일을 검증한 뒤 게스트의 `C:\HookAI-Lab`에 배치한다.

게스트에서는 일시 정지 도구와 동일한 `$Control`, `$Sessions`를 조정 스크립트에 전달한다. `$DiskUniqueId`는 전용 NTFS 시험 디스크에서 조회한 값이고 `$InstallPath`는 여유가 있는 게스트 OS 볼륨의 설치 경로다.

```powershell
& C:\HookAI-Lab\Invoke-StorageGateTrial.ps1 -Phase T03 -ControlDirectory $Control `
  -StorageRoot $Sessions -DiskUniqueId $DiskUniqueId -InstallPath $InstallPath
```

조정 스크립트는 쓰기 대상이 지정한 시험 볼륨에 있고 추가 할당이 필요한지 확인한다. 예약 파일을 만든 뒤 볼륨의 여유 바이트와 Win32 오류를 확인하고, `reservation-receipt.json`을 저장한 뒤 일시 정지를 해제한다. HookAI가 반환한 `ENOSPC`와 예약 파일 해제 결과는 `trial-proof.json`에 남는다. 호스트 모의 검증 11개에서 기록 순서, 할당이 불필요한 경우의 중단, 오류 발생 시 소유한 예약 파일의 해제를 확인했다. 실제 원본 보존과 복구는 게스트의 후속 CLI 결과로 확인한다.

### 현재 Windows에서 VHDX 사용

현재 Windows의 고정 크기 256MiB VHDX에서도 같은 두 쓰기 지점을 시험하도록 준비했다. 초기화 도구는 새 VHDX의 식별자와 연결된 장치 경로를 대조하고, 시험 이미지에만 4,096바이트 할당 단위의 NTFS 볼륨을 만든다. 일반 권한에서 실행하는 시험 도구는 초기화 기록의 SHA-256과 Windows가 반환한 디스크·볼륨 식별자가 모두 일치할 때만 공간을 예약한다. 설치본과 시험 원본, 결과 기록은 호스트 시스템 볼륨에 두며, 실험 프로세스의 `LOCALAPPDATA`를 시험 볼륨으로 지정한다. [Windows 가상 디스크 연결 권한](https://learn.microsoft.com/en-us/windows/win32/api/virtdisk/nf-virtdisk-attachvirtualdisk)

Windows 빌드 26100에서 일반 권한 사전 검사, 초기화 도구의 경계 검증 21개, 시험 대상 검증 17개와 쓰기 조정 모의 검증 11개를 확인했다. 설치본 시험 실행기의 모의 검증은 쓰기 시점, 다른 볼륨의 작업 중단, 무관한 오류와 다른 요청 결과의 거부를 확인했다. 첫 관리자 승인 요청은 취소로 끝났고 시험 이미지와 초기화 기록은 생성되지 않았다.
