import test from 'node:test';
import {probe} from '../scripts/apply-recovery-probe.mjs';
test('interrupted apply restores only its own writes and preserves subsequent edits',t=>probe(false,t));
test('reviewed resolutions reject stale decisions, keep or restore only the selected conflict',t=>probe(false,t,'resolve'));
test('external edit and replacement before guarded restore preserve user bytes and index',{skip:process.platform!=='win32'},t=>probe(false,t,'race'));
test('apply and automatic recovery preserve racing saves and staged versions',{skip:process.platform!=='win32'},t=>probe(false,t,'apply-race'));
