export const fileKindLabel = {added: '추가', modified: '수정', deleted: '삭제'};

export function reviewSections(patch, files) {
  if (typeof patch !== 'string' || !Array.isArray(files)) return [];
  const starts = [...patch.matchAll(/^diff --git /gm)].map(match => match.index);
  if (starts.length !== files.length || starts[0] !== 0) return [];
  return files.map(({path, kind}, index) => ({path, kind, patch: patch.slice(starts[index], starts[index + 1])}));
}

export function attentionFor(session) {
  if (session.attention === 'apply-recovery') return ['반영 복구 필요', 0];
  if (session.status === 'awaiting-approval') return ['승인 대기', 1];
  if (session.attention === 'review') return ['변경 검토 필요', 2];
  if (['interrupted', 'recovery-pending', 'recovery_failed'].includes(session.status)) return ['작업 사본 확인 필요', 0];
  if (session.status === 'checkpoint-invalid' || session.errorCode === 'BASELINE_INTEGRITY') return ['체크포인트 오류', 0];
  return null;
}

export function nextStep({loaded, session, artifacts, busy, canReview, canCommit, canApply, checksFailed, hasReview, hasConflict}) {
  if (!loaded) return {title: '세션 상태 확인 중'};
  if (session.status === 'unavailable') return {title: '세션 상태를 확인할 수 없습니다'};
  if (busy || artifacts.applyOperation) {
    const action = artifacts.applyOperation || busy;
    const title = {review: '변경 검토 중', commit: '세션에 변경을 확정하는 중', 'commit-preview': '확정한 변경을 불러오는 중',
      'apply-preview': '원본에 반영할 파일을 확인하는 중',
      apply: '원본 반영 중', 'recover-apply': '원본 반영 복구 중'}[action];
    const mascot = ['restore', 'recover-apply', 'resolve-conflict'].includes(action) ? 'recovery' : 'working';
    return {title: title || '요청 처리 중', mascot};
  }
  if (session.status === 'awaiting-approval') {
    return {title: '파일 작업의 승인이 필요합니다', hint: '대상 파일과 적용 범위를 확인한 뒤 결정하세요.', mascot: 'approval'};
  }
  if (session.status === 'running') {
    return {title: 'Codex가 작업 중입니다', hint: '파일 변경은 감사 기록에서 확인할 수 있습니다.', mascot: 'working'};
  }
  if (session.status === 'checkpoint-invalid' || session.errorCode === 'BASELINE_INTEGRITY') {
    return {title: '시작 상태를 검증할 수 없습니다', target: 'audit', label: '감사 기록 보기', mascot: 'recovery'};
  }
  if (artifacts.applyPending || artifacts.recovery?.conflicts?.length) {
    return {title: '중단된 원본 반영을 확인하세요', hint: '반영 직전 상태로 복구하고 남은 충돌을 검토할 수 있습니다.',
      target: 'recovery', label: '복구 옵션 보기', mascot: 'recovery'};
  }
  if (['interrupted', 'recovery-pending', 'recovery_failed'].includes(session.status)) {
    return {title: '작업 사본을 확인하세요', hint: '감사 기록을 확인하거나 작업 사본을 세션 시작 상태로 복구할 수 있습니다.',
      target: 'recovery', label: '복구 옵션 보기', mascot: 'recovery'};
  }
  if (hasConflict) return {title: '원본 변경과 충돌했습니다', hint: '충돌 파일을 확인한 뒤 다음 작업을 결정하세요.',
    target: 'conflict', label: '충돌 파일 보기', mascot: 'recovery'};
  if (artifacts.apply) {
    return {title: '원본 반영 완료', hint: '반영 대상은 아래 변경 파일에서 확인할 수 있습니다.', mascot: 'applied'};
  }
  if (canApply) {
    return {title: '세션에 변경을 확정했습니다', hint: '이 변경을 실제 프로젝트에 반영할지 선택하세요.', action: 'apply', mascot: 'review'};
  }
  if (checksFailed) return {title: '검사 결과를 확인하세요', hint: '실패한 검사를 해결한 다음 변경을 다시 검토할 수 있습니다.',
    target: 'checks', label: '검사 결과 보기', mascot: 'review'};
  if (canCommit) return {title: '검토한 변경을 확정할 수 있습니다', hint: '확정한 변경은 세션 내부 Git에 저장됩니다.',
    action: 'commit', mascot: 'review'};
  if (canReview) return {title: hasReview ? '변경을 다시 검토하세요' : '변경 파일을 확인하세요',
    hint: '파일별 diff를 확인한 뒤 변경을 확정할 수 있습니다.', action: 'review', mascot: 'review'};
  if (session.status === 'restored') return {title: '작업 사본을 복구했습니다', mascot: 'idle'};
  const mascot = ['ready', 'stopped'].includes(session.status) ? 'idle' : undefined;
  return {title: '세션 기록을 확인하세요', target: 'audit', label: '감사 기록 보기', mascot};
}
