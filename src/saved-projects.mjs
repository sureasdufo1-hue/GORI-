import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {dataRoot,defaultStorage,projectStorage} from './storage.mjs';
import {normalizeScope} from './scope.mjs';

export const defaultSavedProjectStorage=path.join(dataRoot,'saved-projects');
const MAX_BYTES=2*1024*1024,MAX_PROJECTS=256;
const idPattern=/^[a-f0-9]{64}$/;
const folded=value=>process.platform==='win32'?value.toLowerCase():value;
const contains=(parent,child)=>{
  const relative=path.relative(parent,child);
  return !relative || (!path.isAbsolute(relative) && relative!=='..' && !relative.startsWith('..'+path.sep));
};
const overlaps=(a,b)=>contains(a,b)||contains(b,a);
const problem=(message,code='SAVED_PROJECT_INVALID')=>Object.assign(new Error(message),{code});
const projectId=source=>createHash('sha256').update(folded(source)).digest('hex');

// Bookmark paths never confer execution permission. Session startup performs
// its normal fresh scope and operating-system boundary checks independently.
function canonicalDirectory(value,{missing=false}={}) {
  if(typeof value!=='string' || !value.trim() || value.length>32767 || value.includes('\0')) throw problem('Expected a project or registry directory');
  const lexical=path.resolve(value),parent=path.dirname(lexical);
  const realParent=parent!==lexical?canonicalDirectory(parent,{missing}):null;
  const stat=fs.lstatSync(lexical,{throwIfNoEntry:false});
  if(!stat) {
    if(!missing) throw problem('Project directory does not exist');
    return path.join(realParent,path.basename(lexical));
  }
  const real=fs.realpathSync.native(lexical);
  if(!stat.isDirectory() || stat.isSymbolicLink() || folded(real)!==folded(lexical)) throw problem('Directory aliases and links are unsupported');
  return real;
}
function writableRoot(value) {
  try { return fs.realpathSync.native(value); }
  catch(error) {
    if(error.code!=='ENOENT' || fs.lstatSync(value,{throwIfNoEntry:false})) throw error;
    const parent=path.dirname(value);if(parent===value) throw error;
    return path.join(writableRoot(parent),path.basename(value));
  }
}
function registryDirectory(storage) {
  const root=canonicalDirectory(storage,{missing:true}),managed=canonicalDirectory(dataRoot,{missing:true});
  if(root===managed || !contains(managed,root) || [defaultStorage,projectStorage].some(value=>overlaps(root,path.resolve(value)))) {
    throw problem('Saved project registry must use separate managed storage','SAVED_PROJECT_STORAGE_UNSAFE');
  }
  for(const candidate of [os.tmpdir(),process.env.TEMP,process.env.TMP,process.env.TMPDIR,
    ...(process.env.LOCALAPPDATA?[path.join(process.env.LOCALAPPDATA,'Temp')]:[])].filter(Boolean)) {
    if(!path.isAbsolute(candidate) || overlaps(root,writableRoot(candidate))) throw problem('Saved project registry overlaps an AI temporary write root','SAVED_PROJECT_STORAGE_UNSAFE');
  }
  for(let parent=root;parent!==managed;parent=path.dirname(parent)) {
    if(fs.existsSync(path.join(parent,'audit.jsonl')) && fs.existsSync(path.join(parent,'baseline.json'))) {
      throw problem('Saved project registry must not be inside a session','SAVED_PROJECT_STORAGE_UNSAFE');
    }
  }
  return root;
}
function regularFile(file,limit) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!stat) return null;
  if(!stat.isFile() || stat.isSymbolicLink() || stat.nlink!==1 || stat.size>limit || folded(fs.realpathSync.native(file))!==folded(file)) {
    throw problem('Unsupported saved project registry file','SAVED_PROJECT_CORRUPT');
  }
  return stat;
}
function validDate(value) { return typeof value==='string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value; }
function read(root) {
  const file=path.join(root,'registry.json');
  if(!regularFile(file,MAX_BYTES)) return [];
  try {
    const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(fs.readFileSync(file)));
    if(value?.format!=='saved-projects/1' || !Array.isArray(value.projects) || value.projects.length>MAX_PROJECTS) throw new Error();
    const ids=new Set();
    return value.projects.map(record=>{
      if(!record || typeof record!=='object' || Array.isArray(record) ||
          Object.keys(record).sort().join(',')!=='createdAt,id,scope,source,updatedAt' ||
          typeof record.source!=='string' || record.source.length>32767 || record.source.includes('\0') ||
          !path.isAbsolute(record.source) || path.resolve(record.source)!==record.source ||
          record.id!==projectId(record.source) || ids.has(record.id) || overlaps(root,record.source) ||
          !validDate(record.createdAt) || !validDate(record.updatedAt)) throw new Error();
      ids.add(record.id);
      return {...record,scope:normalizeScope(record.scope)};
    });
  } catch { throw problem('Saved project registry metadata is corrupt; existing records were preserved','SAVED_PROJECT_CORRUPT'); }
}
function publish(root,projects) {
  if(projects.length>MAX_PROJECTS) throw problem('Saved project registry limit is 256 projects');
  const bytes=Buffer.from(JSON.stringify({format:'saved-projects/1',projects})+'\n');
  if(bytes.length>MAX_BYTES) throw problem('Saved project registry exceeds its size limit');
  const file=path.join(root,'registry.json'),temporary=path.join(root,'.registry-'+randomUUID()+'.tmp');
  try { fs.writeFileSync(temporary,bytes,{flag:'wx',flush:true});fs.renameSync(temporary,file); }
  finally { fs.rmSync(temporary,{force:true}); }
}
function locked(root,action) {
  fs.mkdirSync(root,{recursive:true});canonicalDirectory(root);
  const file=path.join(root,'registry-lock.sqlite');regularFile(file,1024*1024);
  const lock=new DatabaseSync(path.toNamespacedPath(file));
  try {
    lock.exec('PRAGMA busy_timeout=5000');
    try { lock.exec('BEGIN EXCLUSIVE'); }
    catch { throw problem('Saved project registry is busy; retry after the current update','SAVED_PROJECT_BUSY'); }
    return action(read(root));
  } finally { lock.close(); }
}

export function listProjects(storage=defaultSavedProjectStorage) {
  const root=registryDirectory(storage);
  const projects=read(root).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)||a.source.localeCompare(b.source));
  return {projects};
}
export function saveProject(source,{scope,storage=defaultSavedProjectStorage}={}) {
  source=canonicalDirectory(source);
  const normalized=scope===undefined?undefined:normalizeScope(scope),root=registryDirectory(storage);
  if(overlaps(root,source)) throw problem('Saved project registry overlaps the source project','SAVED_PROJECT_STORAGE_UNSAFE');
  return locked(root,projects=>{
    const id=projectId(source),prior=projects.find(project=>project.id===id);
    const at=new Date(Math.max(Date.now(),Date.parse(prior?.updatedAt??0)||0)).toISOString();
    const project={id,source,scope:normalized??prior?.scope??normalizeScope(),createdAt:prior?.createdAt??at,updatedAt:at};
    publish(root,[...projects.filter(project=>project.id!==id),project]);
    return project;
  });
}
export function removeProject(id,{storage=defaultSavedProjectStorage}={}) {
  if(typeof id!=='string' || !idPattern.test(id)) throw problem('Expected the full saved project ID');
  const root=registryDirectory(storage);
  if(!fs.existsSync(root)) throw problem('Saved project was not found','SAVED_PROJECT_NOT_FOUND');
  return locked(root,projects=>{
    if(!projects.some(project=>project.id===id)) throw problem('Saved project was not found','SAVED_PROJECT_NOT_FOUND');
    publish(root,projects.filter(project=>project.id!==id));
    return {id,removed:true};
  });
}
