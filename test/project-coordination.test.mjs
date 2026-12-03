import test from 'node:test';
import {projectProbe} from '../scripts/project-coordination-probe.mjs';
for(const scenario of ['concurrent','recover','recover-user']){
  test('project coordination '+scenario,{skip:process.platform!=='win32'},t=>projectProbe(false,scenario,t));
}
