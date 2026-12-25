#!/usr/bin/env node
import {execFileSync} from 'node:child_process';

// Inspect the candidate index, never working files or blob contents. In CI the
// checkout index represents the checked-out candidate; locally it may differ.
const cap=512*1024;
const generated=new Set(['node_modules','dist','dist-evaluation','coverage','playwright-report','test-results','.vercel','.worktrees','graphify-out','work','.superpowers','.codesight','.vite']);
const templates=new Set(['.env.example','.env.sample','.env.template']);
const git=(args,options={})=>execFileSync('git',args,{encoding:'utf8',maxBuffer:64*1024*1024,stdio:['pipe','pipe','pipe'],...options});

function check(){
 const cwd=git(['rev-parse','--show-toplevel']).replace(/\r?\n$/,'');
 const entries=git(['ls-files','--stage','--full-name','-z'],{cwd}).split('\0').filter(Boolean).map(record=>{
  const match=/^(\d{6}) ([a-f0-9]+) ([0-3])\t([\s\S]+)$/.exec(record);
  if(!match)throw new Error('Invalid Git index metadata');
  return {mode:match[1],oid:match[2],stage:match[3],path:match[4]};
 });
 const errors=[];
 for(const entry of entries){
  const path=JSON.stringify(entry.path),parts=entry.path.split('/');
  if(entry.stage!=='0')errors.push(`Unmerged index entry: ${path} (stage ${entry.stage})`);
  if(parts.some(part=>generated.has(part)))errors.push(`Forbidden generated/local path: ${path}`);
  if(parts.some(part=>/^\.env(?:\.|$)/i.test(part)&&!templates.has(part)))errors.push(`Forbidden environment path: ${path}`);
  if(parts.some(part=>/\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$|\.(?:wal|shm)$/i.test(part)))errors.push(`Forbidden runtime database/journal path: ${path}`);
  if(entry.mode==='120000')errors.push(`Forbidden symlink in index: ${path}`);
  else if(!['100644','100755'].includes(entry.mode))errors.push(`Unsupported index mode ${entry.mode}: ${path}`);
 }
 const oids=[...new Set(entries.filter(entry=>['100644','100755','120000'].includes(entry.mode)).map(entry=>entry.oid))];
 const sizes=new Map();
 if(oids.length){
  // batch-check returns only object identity, type and size, not file contents.
  const rows=git(['cat-file','--batch-check=%(objectname) %(objecttype) %(objectsize)'],{cwd,input:oids.join('\n')+'\n'}).trim().split('\n');
  if(rows.length!==oids.length)throw new Error('Incomplete Git object metadata');
  rows.forEach((row,index)=>{
   const match=/^([a-f0-9]+) blob (\d+)$/.exec(row);
   if(!match||match[1]!==oids[index]||!Number.isSafeInteger(Number(match[2])))throw new Error('Missing or invalid indexed blob metadata');
   sizes.set(match[1],Number(match[2]));
  });
 }
 const files=entries.filter(entry=>entry.stage==='0'&&sizes.has(entry.oid)).map(entry=>({...entry,size:sizes.get(entry.oid)}));
 for(const file of files)if(file.size>=cap)errors.push(`Indexed file is at least 512 KiB: ${JSON.stringify(file.path)} (${file.size} bytes)`);
 const total=files.reduce((sum,file)=>sum+file.size,0);
 console.log(`Repository payload ${errors.length?'failed':'passed'}: ${files.length} indexed files, total ${total} bytes (${(total/1024/1024).toFixed(2)} MiB).`);
 console.log('Largest index paths (up to 5):');
 for(const file of [...files].sort((a,b)=>b.size-a.size||(a.path<b.path?-1:a.path>b.path?1:0)).slice(0,5))console.log(`  ${file.size} bytes ${JSON.stringify(file.path)}`);
 for(const error of errors)console.error(error);
 return errors.length?1:0;
}

try{process.exitCode=check();}
catch{
 console.error('Repository payload failed: unable to inspect Git index/object metadata. Check repository access, index conflicts and object availability.');
 process.exitCode=1;
}
