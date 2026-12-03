import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {verifyExternalGit} from './external-project.mjs';

export function sourceState(source,{external=false}={}) {
  const stat=fs.statSync(source,{bigint:true});
  const state={path:source,device:String(stat.dev),inode:String(stat.ino),index:null};
  if(external) verifyExternalGit(source);
  if (!fs.existsSync(path.join(source,'.git'))) return state;
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
  const gitRoot=external?['--git-dir='+path.join(source,'.git'),'--work-tree='+source,'-c','core.fsmonitor=false']:[];
  if(external) Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL'});
  const listing=execFileSync('git',['--no-optional-locks','-C',source,...gitRoot,'ls-files','--stage','-z'],{env,maxBuffer:32*1024*1024});
  state.index=Object.create(null);
  for (const entry of listing.toString('utf8').split('\0').filter(Boolean)) {
    const tab=entry.indexOf('\t'), name=entry.slice(tab+1);
    (state.index[name] ??= []).push(entry.slice(0,tab));
  }
  return state;
}
