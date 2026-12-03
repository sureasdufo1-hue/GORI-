import { resumeRecovery } from '../src/session.mjs';
if (process.argv.length !== 3) throw new Error('Usage: node scripts/resume-recovery.mjs <session-directory>');
resumeRecovery(process.argv[2]);
console.log('Restored and verified');
