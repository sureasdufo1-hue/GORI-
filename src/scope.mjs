const MAX_PATH_LENGTH=1024;
const MAX_SEGMENTS=32;
const MAX_RULES=128;
const generatedDirectories=new Set([
  'node_modules','.venv','venv','__pycache__','.pytest_cache','.mypy_cache',
  '.next','.nuxt','.cache','.turbo','dist','build','out','coverage','target'
]);
const credentialDirectories=new Set(['.ssh','.aws','.azure','.gnupg','.kube']);
const deviceName=/^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const unsafeCharacters=/[<>:"\\|?*\u0000-\u001f\u007f\p{Cf}\p{Cs}]/u;

// Callers keep the original path spelling. Validation never repairs a rejected path.
export function safeRelativePath(name) {
  if(typeof name!=='string' || !name || name.length>MAX_PATH_LENGTH || unsafeCharacters.test(name)) return false;
  const parts=name.split('/');
  return parts.length<=MAX_SEGMENTS && parts.every(part=>part && part!=='.' && part!=='..' &&
    part.length<=255 && !/[ .]$/.test(part) && part.toLowerCase()!=='.git' && !deviceName.test(part));
}

function scopePaths(paths) {
  if(!Array.isArray(paths)) throw new Error('Scope path rules must be arrays');
  if(paths.length>MAX_RULES) throw new Error('Scope path arrays exceed the 128 rule limit');
  for(const name of paths) if(!safeRelativePath(name)) throw new Error('Invalid literal scope path');
  return [...new Set(paths.map(name=>name.toLowerCase()))].sort();
}

export function normalizeScope(value={}) {
  if(!value || typeof value!=='object' || Array.isArray(value)) throw new Error('Scope must be an object');
  if(Object.keys(value).some(key=>!['version','protectedPaths','excludePaths','contextPaths'].includes(key)) ||
    (Object.hasOwn(value,'version') && value.version!=='scope/1')) throw new Error('Unsupported scope format');
  return {
    version:'scope/1',
    protectedPaths:scopePaths(Object.hasOwn(value,'protectedPaths')?value.protectedPaths:[]),
    excludePaths:scopePaths(Object.hasOwn(value,'excludePaths')?value.excludePaths:[]),
    ...(Object.hasOwn(value,'contextPaths') && {contextPaths:scopePaths(value.contextPaths)})
  };
}

function credentialPath(parts) {
  return parts.some(part=>credentialDirectories.has(part) || part==='.git' || part==='.env' ||
    part.startsWith('.env.') || part==='.envrc' || /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/.test(part) ||
    /\.(?:pem|key|pfx|p12|keystore)$/.test(part) || /^(?:credentials?|secrets?|passwords?|tokens?)(?:\.|$)/.test(part) ||
    ['.npmrc','.pypirc','.netrc','kubeconfig'].includes(part));
}

function matches(name,paths) {
  return paths.some(prefix=>name===prefix || name.startsWith(prefix+'/'));
}

export function mayReadContext(name,scope) {
  return scopeRule(name,scope)!=='excluded' && matches(name.toLowerCase(),scope?.contextPaths??[]);
}

// Exclusions are checked before callers inspect files or follow directories.
export function scopeRule(name,scope=normalizeScope()) {
  if(typeof name!=='string') return 'excluded';
  const folded=name.toLowerCase(),parts=folded.split('/');
  if(credentialPath(parts) || parts.some(part=>generatedDirectories.has(part)) || !safeRelativePath(name)) return 'excluded';
  if(matches(folded,scope.excludePaths)) return 'excluded';
  if(folded==='protected.txt' || matches(folded,scope.protectedPaths)) return 'protected';
  return 'editable';
}
