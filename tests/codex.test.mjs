import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';

async function fixture(run, { old = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'vm-'));
  const calls = [];
  const server = createServer((req, res) => {
    let body = ''; req.on('data', c => body += c);
    req.on('end', () => { calls.push([req.url, body]); res.end(JSON.stringify(old && req.url.startsWith('/mute') ? {ok:false,error:'unknown path'} : {ok:true,sentences:1})); });   // old: a 0.5.7 daemon, which has no /mute
  });
  await new Promise(r => server.listen(join(home, 'codex.sock'), r));
  const narrator = join(home, 'narrator');
  writeFileSync(narrator, `#!/usr/bin/env node
let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{
require('fs').writeFileSync(${JSON.stringify(join(home,'request.json'))},JSON.stringify({args:process.argv.slice(2),input}));
if(process.env.TEST_FAIL) process.exit(1);
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'The change is complete. All checks passed.'}}));
});`, { mode:0o755 });
  const env = {...process.env, VOICE_MODE_HOME:home, VOICE_MODE_NARRATOR:narrator};
  const hook = (e, extra={}) => new Promise((done,reject) => {
    const child=spawn(process.execPath,[resolve('codex/hook.mjs')],{env:{...env,...extra},stdio:['pipe','pipe','pipe']});
    child.on('error',reject);child.on('exit',code=>code ? reject(new Error(`exit ${code}`)):done());
    child.stdin.end(JSON.stringify({session_id:'test',turn_id:'turn',...e}));
  });
  try { await run({home,calls,hook}); } finally { await new Promise(r=>server.close(r)); rmSync(home,{recursive:true,force:true}); }
}

test('voice defaults on; final summary is queued before Stop exits', async()=>fixture(async({home,calls,hook})=>{
  await hook({hook_event_name:'UserPromptSubmit',prompt:'Fix the issue'});
  await hook({hook_event_name:'Stop',last_assistant_message:'The change is complete. All checks passed.'});
  assert(calls.some(([path,text])=>path.startsWith('/say?bare=1') && text.includes('The change is complete')));
  assert(readFileSync(join(home,'codex-narrator.log'),'utf8').includes('delivery=queued'));
  const request=JSON.parse(readFileSync(join(home,'request.json'),'utf8'));
  assert(request.args.includes('gpt-6-luna'));
  assert(request.args.includes('--ignore-user-config'));
  assert(request.args.includes('hooks'));
  assert(!request.args.includes('haiku'));
}));

test('narrator failure still queues a fallback final answer',async()=>fixture(async({home,calls,hook})=>{
  await hook({hook_event_name:'UserPromptSubmit',prompt:'Fix it'});
  await hook({hook_event_name:'Stop',last_assistant_message:'Fixed the sound. Checks passed.'},{TEST_FAIL:'1'});
  assert(calls.some(([path,text])=>path.startsWith('/say?bare=1')&&text==='Fixed the sound. Checks passed.'));
  assert(readFileSync(join(home,'codex-narrator.log'),'utf8').includes('FAILED'));
}));

test('duplicate Stop does not repeat the summary',async()=>fixture(async({calls,hook})=>{
  await hook({hook_event_name:'UserPromptSubmit',prompt:'Fix it'});
  const stop={hook_event_name:'Stop',last_assistant_message:'Done.'};
  await hook(stop);await hook(stop);
  assert.equal(calls.filter(([path,text])=>path.startsWith('/say?bare=1')&&text.includes('The change is complete')).length,1);
}));

test('muted voice makes no audio requests',async()=>fixture(async({home,calls,hook})=>{
  writeFileSync(join(home,'codex-off'),'');
  await hook({hook_event_name:'UserPromptSubmit',prompt:'Hello'});
  assert.equal(calls.length,0);
}));

test('narrator sees what it already said in earlier turns',async()=>fixture(async({home,hook})=>{
  await hook({hook_event_name:'UserPromptSubmit',prompt:'Run the eval'});
  await hook({hook_event_name:'Stop',last_assistant_message:'Eval started.'});
  const first=JSON.parse(readFileSync(join(home,'request.json'),'utf8'));
  assert(!first.input.includes('already said'));
  await hook({hook_event_name:'UserPromptSubmit',prompt:'How is it going?',turn_id:'turn2'});
  await hook({hook_event_name:'Stop',last_assistant_message:'Still running.',turn_id:'turn2'});
  const second=JSON.parse(readFileSync(join(home,'request.json'),'utf8'));
  assert(second.input.includes('already said'));
  assert(second.input.includes('- The change is complete. All checks passed.'));
}));

test('speech and stop are tagged with the session and project',async()=>fixture(async({calls,hook})=>{
  await hook({hook_event_name:'UserPromptSubmit',prompt:'Fix it',cwd:'/work/my-app'});
  const stop=calls.find(([path])=>path.startsWith('/stop'));
  assert.equal(stop[0],'/stop?session=test&label=my-app');
  const ack=calls.find(([path])=>path.startsWith('/say'));
  assert(ack[0].includes('session=test')&&ack[0].includes('label=my-app'));
  await hook({hook_event_name:'Stop',last_assistant_message:'Done.',cwd:'/work/my-app'});
  assert(calls.some(([path])=>path.startsWith('/say?bare=1&session=test&label=my-app')));
}));

test('"stop talking" turns the voice off; "you can talk again" turns it back on',async()=>fixture(async({home,calls,hook})=>{
  await hook({hook_event_name:'UserPromptSubmit',prompt:'Stop talking, just work.'});
  assert(existsSync(join(home,'codex-off')));
  assert.deepEqual(calls.map(([path])=>path),['/mute?click=1']);
  calls.length=0;
  await hook({hook_event_name:'UserPromptSubmit',prompt:'Next task'});
  assert.equal(calls.length,0);
  await hook({hook_event_name:'UserPromptSubmit',prompt:'You can talk again. Next task',turn_id:'t3'});
  assert(!existsSync(join(home,'codex-off')));
  assert(calls.some(([path])=>path.startsWith('/say')));
}));

test('"stop talking" silences a daemon from 0.5.7 too, which has no /mute',async()=>fixture(async({calls,hook})=>{
  await hook({hook_event_name:'UserPromptSubmit',prompt:'Stop talking.'});
  assert.deepEqual(calls.map(([path])=>path),['/mute?click=1','/stop','/wait/stop','/hum/off','/say?bare=1']);
  assert.equal(calls.at(-1)[1],'[click]');
},{old:true}));

test('a long step ends with a thunk, sent before the hook exits',async()=>fixture(async({home,calls,hook})=>{
  await hook({hook_event_name:'UserPromptSubmit',prompt:'Run the build'});
  await hook({hook_event_name:'PreToolUse',tool_name:'Bash',tool_use_id:'c1',tool_input:{command:'make'}});
  const file=join(home,'codex-turn-test.json'), turn=JSON.parse(readFileSync(file,'utf8'));
  turn.calls.c1-=31000; writeFileSync(file,JSON.stringify(turn));   // the step started 31 s ago
  await hook({hook_event_name:'PostToolUse',tool_name:'Bash',tool_use_id:'c1',tool_input:{command:'make'},tool_response:{exit_code:0}});
  assert(calls.some(([path,text])=>path.startsWith('/say?bare=1')&&text==='[thunk]'));
}));

// Issue #12: two hooks writing the turn file at once left it unreadable, and Stop then never stopped the sounds.
test('Stop stops the working sounds even when the turn file cannot be read',async()=>fixture(async({home,calls,hook})=>{
  await hook({hook_event_name:'UserPromptSubmit',prompt:'Fix it',transcript_path:'/x/rollout.jsonl'});
  assert(calls.some(([path])=>path.startsWith('/hum/on?transcript=%2Fx%2Frollout.jsonl')&&path.includes('session=test')));
  const file=join(home,'codex-turn-test.json');
  writeFileSync(file,readFileSync(file,'utf8')+'"}');             // what two writes at once left behind
  calls.length=0;
  await hook({hook_event_name:'Stop',last_assistant_message:'Done.'});
  assert(calls.some(([path])=>path.startsWith('/hum/off')&&path.includes('session=test')));
}));

test('hooks running at the same time leave a readable turn file',async()=>fixture(async({home,hook})=>{
  await hook({hook_event_name:'UserPromptSubmit',prompt:'Fix it'});
  await Promise.all(Array.from({length:12},(_,i)=>hook({hook_event_name:i%2?'PostToolUse':'PreToolUse',tool_name:'Bash',tool_use_id:`t${i>>1}`,tool_input:{command:'x'.repeat(50*i)}})));
  JSON.parse(readFileSync(join(home,'codex-turn-test.json'),'utf8'));
}));

test('a wait is ended even if another hook saved the turn over it',async()=>fixture(async({home,calls,hook})=>{
  await hook({hook_event_name:'UserPromptSubmit',prompt:'Fix it'});
  const file=join(home,'codex-turn-test.json'), before=readFileSync(file,'utf8');
  await hook({hook_event_name:'PermissionRequest',tool_name:'Bash',tool_input:{command:'ls'}});
  writeFileSync(file,before);                                      // a hook that read the turn before the wait saves it
  calls.length=0;
  await hook({hook_event_name:'PostToolUse',tool_name:'Bash',tool_use_id:'t',tool_input:{command:'ls'}});
  assert(calls.some(([path])=>path.startsWith('/wait/stop')));
}));

test('a turn marked done stays done when an older copy is saved over it',async()=>fixture(async({home,calls,hook})=>{
  await hook({hook_event_name:'UserPromptSubmit',prompt:'Fix it'});
  const file=join(home,'codex-turn-test.json'), before=readFileSync(file,'utf8');
  await hook({hook_event_name:'Stop',last_assistant_message:'Done.'});
  writeFileSync(file,before);                                      // the narrator saves the turn it read earlier
  calls.length=0;
  await hook({hook_event_name:'PostToolUse',tool_name:'Bash',tool_use_id:'t',tool_input:{command:'ls'}});
  assert.equal(calls.length,0);
}));

test('hooks running at the same time keep every step',async()=>fixture(async({home,hook})=>{
  await hook({hook_event_name:'UserPromptSubmit',prompt:'Fix it'});
  await Promise.all(Array.from({length:8},(_,i)=>hook({hook_event_name:'PostToolUse',tool_name:'Bash',tool_use_id:`s${i}`,tool_input:{command:`echo step${i}`}})));
  const turn=JSON.parse(readFileSync(join(home,'codex-turn-test.json'),'utf8'));
  assert.equal(turn.steps.length,8,JSON.stringify(turn.steps));
}));

test('a new prompt is not done because the last turn with the same id was',async()=>fixture(async({calls,hook})=>{
  await hook({hook_event_name:'UserPromptSubmit',prompt:'Fix it',turn_id:'3'});
  await hook({hook_event_name:'Stop',turn_id:'3',last_assistant_message:'Done.'});
  await hook({hook_event_name:'UserPromptSubmit',prompt:'And this',turn_id:'3'});
  calls.length=0;
  await hook({hook_event_name:'PreToolUse',turn_id:'3',tool_name:'Bash',tool_use_id:'a',tool_input:{command:'cat x'}});
  assert(calls.some(([path])=>path.startsWith('/activity')));
}));
