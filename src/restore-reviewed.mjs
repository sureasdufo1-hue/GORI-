import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';

// The release catalog is selected once per manager process. Published version folders
// are immutable and remain alongside the current release while sessions can use them.
const catalog=JSON.parse(fs.readFileSync(new URL('./write-helpers.json',import.meta.url),'utf8'));
export const currentHelperVersion=catalog.current;

export function requireHelper(version) {
  if(!['1','2','3','4','5'].includes(version) || !Object.hasOwn(catalog.releases,version)) {
    throw new Error('Unsupported write helper '+JSON.stringify(version)+'; install a compatible manager and helper');
  }
  const directory=fileURLToPath(new URL('./helpers/'+version+'/',import.meta.url));
  for(const name of ['restore-reviewed.ps1','ReviewedRestore.cs']) {
    const file=path.join(directory,name);
    let bytes;
    try { bytes=fs.readFileSync(file,'utf8'); }
    catch(error) { throw new Error('Required write helper '+version+' unavailable: '+file+' ('+error.code+')'); }
    const digest=createHash('sha256').update(bytes.replace(/\r\n/g,'\n')).digest('hex');
    if(digest!==catalog.releases[version][name]) throw new Error('Required write helper '+version+' failed integrity check: '+name);
  }
  return path.join(directory,'restore-reviewed.ps1');
}

// Called under the session lock. A surviving helper either holds this file
// open without delete sharing or must see that its nonce has been retired.
const ticketPath=(directory,workspace)=>path.join(directory,workspace?'workspace-write-ticket':'write-ticket');

export function retireWriteTicket(directory,{workspace=false}={}) {
  try { fs.unlinkSync(ticketPath(directory,workspace)); }
  catch(error) {
    if(error.code!=='ENOENT') throw error;
  }
}

export function restoreReviewed(file,identity,hash,next,directory,version=currentHelperVersion,guard,{workspace=false}={}) {
  if(version==='3' && (!guard?.root || !guard.rootIdentity || !Array.isArray(guard.parentIdentities))) {
    throw new Error('Missing guarded parent identities');
  }
  const ancestry=version==='3'?{root:path.toNamespacedPath(guard.root),rootIdentity:guard.rootIdentity,
    parentIdentities:guard.parentIdentities}:{};
  const receipt=runWriteHelper(directory,workspace,version,{...ancestry,file:path.toNamespacedPath(file),identity,hash,
    next:next?.toString('base64')??null});
  return next===null?null:receipt;
}

export function renameReviewed(source,destination,hash,directory) {
  if(!source?.identity || destination?.identity!==null || source.root!==destination.root ||
      source.rootIdentity!==destination.rootIdentity) throw new Error('Invalid guarded rename endpoints');
  return runWriteHelper(directory,true,'4',{
    root:path.toNamespacedPath(source.root),rootIdentity:source.rootIdentity,parentIdentities:source.parentIdentities,
    file:path.toNamespacedPath(source.file),identity:source.identity,hash,
    destination:path.toNamespacedPath(destination.file),destinationParentIdentities:destination.parentIdentities
  });
}

export function restoreWorkspaceDirectory(directory,guard) {
  const receipt=runWriteHelper(directory,true,'5',{
    root:path.toNamespacedPath(guard.root),rootIdentity:guard.rootIdentity,parentIdentities:guard.parentIdentities,
    file:path.toNamespacedPath(guard.file),identity:guard.identity
  });
  if(guard.identity===null && !/^\d+\/\d+$/.test(receipt)) throw new Error('Invalid recovered directory identity');
  return receipt;
}

function runWriteHelper(directory,workspace,version,request) {
  if(process.platform!=='win32') throw new Error('Guarded file writes require Windows');
  const helper=requireHelper(version);
  const shell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const ticket=ticketPath(directory,workspace), nonce=randomUUID();
  fs.writeFileSync(ticket,nonce,{flag:'wx'});
  try {
    const result=spawnSync(shell,['-NoProfile','-NonInteractive','-File',helper],{
      windowsHide:true,encoding:'utf8',
      input:JSON.stringify({protocol:version==='1'?undefined:Number(version),ticket,nonce,...request})
    });
    if(result.error) throw result.error;
    if(result.status!==0) throw new Error(result.stderr.trim() || 'Guarded restore interrupted');
    return result.stdout.trim();
  } finally { retireWriteTicket(directory,{workspace}); }
}
