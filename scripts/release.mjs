import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync } from 'node:fs';
import { dirname,join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const project=fileURLToPath(new URL('../',import.meta.url));
const digest=value=>createHash('sha256').update(value).digest('hex');
const publicFile=path=>/^(apps|packages|scripts|skills|deploy|guide|tests)\//.test(path)||/^(README\.md|LICENSE|NOTICE|SECURITY\.md|CONTRIBUTING\.md|Dockerfile|compose\.yaml|package(?:-lock)?\.json|tsconfig[^/]*\.json|vitest[^/]*\.ts|playwright\.config\.ts|eslint\.config\.mjs|\.node-version|\.npmrc|\.gitignore|\.dockerignore|\.env\.example)$/.test(path);
const forbidden=path=>path.split('/').some(part=>['.git','.local','.codex','.claude','.agents','backups','node_modules','dist','coverage','test-results','playwright-report','__pycache__'].includes(part))||/(^|\/)(?!\.env\.example$)[^/]*\.env(?:\.|$)|\.(?:pem|key|dump|log|pyc)$|\.DS_Store$|(^|\/)(?:AGENTS\.md|CLAUDE\.md|postgres-password|redis-password|bootstrap-password|deployment\.json|deployment\.lock|redis\.conf)$/i.test(path);
function sourceFile(root,path){
  if(path.includes('\\')||path.split('/').some(part=>!part||part==='.'||part==='..'))throw new Error('INVALID_RELEASE_PATH');
  let part=root;for(const component of path.split('/')){part=join(part,component);if(lstatSync(part).isSymbolicLink())throw new Error('NON_REGULAR_RELEASE_PATH: '+path);}
  if(!lstatSync(part).isFile())throw new Error('NON_REGULAR_RELEASE_FILE: '+path);
  return part;
}
function sourceJson(root,path){
  const text=readFileSync(sourceFile(root,path),'utf8');
  try{return JSON.parse(text);}catch{throw new Error('INVALID_RELEASE_JSON: '+path);}
}
/** 扫描结果只保留文件名与规则，不输出疑似凭据原文。 */
export function scanReleaseFiles(root,files){
  const issues=[];
  for(const path of files){
    const text=readFileSync(join(root,path),'utf8');
    if(/AKIA[A-Z0-9]{16}|(?<![A-Za-z0-9_-])sk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])|(?<![A-Za-z0-9_-])boss_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|BOSS_(?:BOOTSTRAP_PASSWORD|RUNTIME_DB_PASSWORD|AUTH_DB_PASSWORD|LLM_API_KEY|FEISHU_APP_SECRET|SMTP_PASS|REPORT_TOKEN)\s*=\s*["']?[A-Za-z0-9_-]{16,}/.test(text))issues.push({path,rule:'credential'});
    if(/\/Users\/(?!(?:dev|test|tester|worker|me|user)\/)[^/\s"'`]+\//.test(text))issues.push({path,rule:'private-path'});
  }
  return issues;
}
export function exportRelease({root=project,output=join(root,'.local/release')}={}){
  root=resolve(root);output=resolve(output);
  const version=sourceJson(root,'package.json').version;
  if(!/^\d+\.\d+\.\d+$/.test(version))throw new Error('INVALID_RELEASE_VERSION');
  let sourceFiles,expected;
  if(existsSync(join(root,'.git')))sourceFiles=execFileSync('git',['-C',root,'ls-files','-z'],{encoding:'utf8'}).split('\0').filter(Boolean);
  else{
    const manifest=sourceJson(root,'release-manifest.json');
    if(manifest.version!==version||!Array.isArray(manifest.files)||!manifest.files.every(f=>typeof f.path==='string'&&/^[a-f0-9]{64}$/.test(f.sha256)))throw new Error('INVALID_SOURCE_MANIFEST');
    sourceFiles=manifest.files.map(f=>f.path);expected=new Map(manifest.files.map(f=>[f.path,f.sha256]));
  }
  const installations=sourceFiles.filter(path=>path.endsWith('/deployment.json')).map(path=>path.slice(0,path.lastIndexOf('/')+1));
  const files=sourceFiles.filter(path=>path&&publicFile(path)&&!forbidden(path)&&!installations.some(dir=>path.startsWith(dir))).sort();
  for(const name of ['package.json','README.md','LICENSE','compose.yaml'])if(!files.includes(name))throw new Error('MISSING_RELEASE_FILE: '+name);
  for(const path of files){
    const part=sourceFile(root,path);
    if(expected&&digest(readFileSync(part))!==expected.get(path))throw new Error('SOURCE_MANIFEST_CHANGED: '+path);
  }
  const issues=scanReleaseFiles(root,files);if(issues.length)throw new Error('RELEASE_SCAN_FAILED: '+JSON.stringify(issues));
  mkdirSync(output,{recursive:true});const staging=mkdtempSync(join(output,'.source-'));const name='boss-ai-'+version;
  try{
    const tree=join(staging,name);mkdirSync(tree);
    const hashes=[];
    for(const path of files){const target=join(tree,path);mkdirSync(dirname(target),{recursive:true});copyFileSync(join(root,path),target);hashes.push({path,sha256:digest(readFileSync(target))});}
    writeFileSync(join(tree,'release-manifest.json'),JSON.stringify({name:'boss-ai',version,historyIncluded:false,files:hashes},null,2)+'\n');
    const archive=join(output,name+'-source.tgz');execFileSync('tar',['-czf',archive,'-C',staging,name]);const sha256=digest(readFileSync(archive));
    const checksums=join(output,'SHA256SUMS');writeFileSync(checksums,`${sha256}  ${name}-source.tgz\n`);
    return{archive,checksums,sha256,files:files.length,version};
  }finally{rmSync(staging,{recursive:true,force:true});}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{if(process.argv.length!==2)throw new Error('Usage: npm run release:prepare');process.stdout.write(JSON.stringify(exportRelease())+'\n');}
  catch(error){process.stderr.write(String(error.message)+'\n');process.exitCode=1;}
}
