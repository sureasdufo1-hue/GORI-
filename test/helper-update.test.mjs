import test from 'node:test';
import {probe} from '../scripts/apply-recovery-probe.mjs';
for(const scenario of ['update-during','update-restart']) {
  test(scenario,{skip:process.platform!=='win32'},t=>probe(false,t,scenario));
}
