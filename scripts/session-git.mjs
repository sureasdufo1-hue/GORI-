import {applyCommit,recoverApply,reviewConflict,resolveConflict} from '../src/apply.mjs';
import {reviewOrCommit} from '../src/review.mjs';

const [command,directory,id,...rest]=process.argv.slice(2);
const usage='Usage: node scripts/session-git.mjs review <session-dir> | commit <session-dir> <review-id> | apply <session-dir> <commit-id> | recover-apply <session-dir> | review-conflict <session-dir> <file> | resolve-conflict <session-dir> <file> <keep|restore> <review-id>';
try {
  if (!directory || (command!=='resolve-conflict' && rest.length)) throw new Error(usage);
  if (command==='review' && id===undefined) {
    const {patch,reviewId,checks}=reviewOrCommit(directory);
    process.stdout.write(patch);
    console.error('Review ID: '+reviewId);
    if(checks.checkId) console.error('Check ID: '+checks.checkId+' ('+checks.status+')');
  } else if (command==='commit' && /^[a-f0-9]{64}$/.test(id||'')) {
    console.log(JSON.stringify(reviewOrCommit(directory,id),null,2));
  } else if (command==='recover-apply' && id===undefined) {
    const report=recoverApply(directory);
    console.log(JSON.stringify(report,null,2));
    if(report.conflicts.length) process.exitCode=2;
  } else if (command==='review-conflict' && id) {
    console.log(JSON.stringify(reviewConflict(directory,id),null,2));
  } else if (command==='resolve-conflict' && id && rest.length===2 && /^[a-f0-9]{64}$/.test(rest[1])) {
    console.log(JSON.stringify(resolveConflict(directory,id,rest[0],rest[1]),null,2));
  } else if (command==='apply' && id) {
    console.log(JSON.stringify(applyCommit(directory,id),null,2));
  } else throw new Error(usage);
} catch(error) { console.error(error.message); process.exitCode=1; }
