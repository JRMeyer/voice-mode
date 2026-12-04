import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, symlinkSync, readFileSync, existsSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { post } from '../server/client.mjs';

// The real daemon, with a fake player (tests/fake-player.mjs) that records what it was given and plays in real
// time, and a fake clip: /bin/sleep run through a link named afplay, which ps shows as afplay.
const ROOT = new URL('..', import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), 'vmo-'));
const sock = `/tmp/vmo${process.pid}.sock`;
const out = join(dir, 'out');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let daemon;

const logText = () => { try { return readFileSync(`${sock}.log`, 'utf8'); } catch { return ''; } };
const count = re => (logText().match(new RegExp(re.source, 'g')) || []).length;
async function until(check, ms = 15000) {
  const t0 = Date.now();
  while (!check()) { if (Date.now() - t0 > ms) throw new Error(`timed out; log:\n${logText()}`); await sleep(50); }
}
// A clip that plays for ms. Resolves when it is over.
function clip(ms) {
  const p = spawn(join(dir, 'afplay'), [String(ms / 1000)], { stdio: 'ignore' });
  return new Promise(r => p.on('exit', r));
}
// What each player was given, in the order the daemon started them.
const played = () => [...logText().matchAll(/player started (\d+)/g)].map(m => join(out, `${m[1]}.raw`))
  .filter(f => existsSync(f)).map(f => readFileSync(f));
// Everything said and done: nothing queued and no player left.
async function idle(ms = 30000) {
  const t0 = Date.now();
  while (!((await post(sock, '/health')).queued === 0 && count(/player started/) === count(/player exit/))) {
    if (Date.now() - t0 > ms) throw new Error(`not idle after ${ms} ms; log:\n${logText()}`);
    await sleep(100);
  }
}

before(async () => {
  symlinkSync('/bin/sleep', join(dir, 'afplay'));
  rmSync(sock, { force: true }); rmSync(`${sock}.log`, { force: true });
  mkdirSync(out);
  daemon = spawn(process.execPath, [join(ROOT, 'server/daemon.mjs'), sock], {
    stdio: 'ignore',
    env: { ...process.env, VOICE_MODE_PLAYER: join(ROOT, 'tests/fake-player.mjs'), VOICE_MODE_HOME: join(dir, 'home'), VOICE_MODE_TEST_OUT: out, VOICE_MODE_LABEL: 'test', VOICE_MODE_HUM_QUIET_MS: '6000' },
  });
  await until(() => existsSync(sock) && /ready on/.test(logText()), 30000);
});

after(async () => {
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) await new Promise(r => { daemon.once('exit', r); daemon.kill(); });
  rmSync(dir, { recursive: true, force: true });
  rmSync(sock, { force: true }); rmSync(`${sock}.log`, { force: true });
});

test('speech waits for a clip that is already playing, then plays', async () => {
  const players = count(/player started/);
  const done = clip(1500);
  await sleep(300);
  await post(sock, '/say', 'Here is the summary.');
  await until(() => count(/hold for outside audio/) >= 1);
  assert.equal(count(/player started/), players, 'no player while the clip plays');
  await done;
  await until(() => count(/player started/) > players);
  await idle();
});

test('a clip that starts mid-sentence cuts the voice, which says that sentence again after it', async () => {
  const cuts = count(/cut for outside audio; again: [1-9]/), before = played().length;
  await post(sock, '/say', 'This is the first sentence of a longer summary. Here is a second sentence to keep talking. And a third one, so there is more to say.');
  await until(() => count(/player started/) > 0 && played().length > before);
  await sleep(1200);
  const done = clip(1000);
  await until(() => count(/cut for outside audio; again: [1-9]/) > cuts);
  await done;
  await idle();
  const [first, ...rest] = played().slice(before);
  assert.ok(rest.length >= 1, 'a new player after the clip');
  // The new player opens with "I repeat", then audio the cut one already had, from the start of a sentence: not
  // from the very start (the opening beep is a sound, and is not played again), and not new audio.
  const intro = Number([...logText().matchAll(/i repeat: (\d+) bytes/g)].at(-1)?.[1]);
  assert.ok(intro > 0, 'it says "I repeat" first');
  const again = rest.at(-1).subarray(intro, intro + 4800), at = first.indexOf(again);
  assert.equal(again.length, 4800);
  assert.ok(at > 0, `the cut sentence is played again, from its start (found at ${at})`);
});

test('a sound alone never plays under the voice, and never later', async () => {
  const drops = count(/drop sound under the voice/), before = count(/player started/);
  await post(sock, '/say', 'This sentence is long enough that a sound sent now arrives while the voice is speaking.');
  await until(() => count(/player started/) > before);
  await sleep(1000);
  await post(sock, '/say?bare=1', '[thunk]');
  await until(() => count(/drop sound under the voice/) > drops);
  await idle();
});

test('/stop while held behind a clip drops what was waiting', async () => {
  const players = count(/player started/);
  const done = clip(1200);
  await sleep(300);
  const holds = count(/hold for outside audio/);
  await post(sock, '/say', 'You should never hear this.');
  await until(() => count(/hold for outside audio/) > holds);
  await post(sock, '/stop');
  await done;
  await sleep(800);
  assert.equal(count(/player started/), players);
});

test('a "needs you" line held behind a clip is dropped once the person answers', async () => {
  const players = count(/player started/);
  const done = clip(1200);
  await sleep(300);
  await post(sock, '/wait/start', 'Approve the command.');
  await sleep(400);
  await post(sock, '/wait/stop');
  await done;
  await sleep(800);
  assert.equal(count(/player started/), players);
});

test('a working sound is skipped while a clip plays', async () => {
  const players = count(/player started/);
  const done = clip(1200);
  await sleep(300);
  await post(sock, '/hum/on');
  await post(sock, '/activity', 'read');
  await sleep(500);
  await post(sock, '/hum/off');
  await done;
  await sleep(500);
  assert.equal(count(/player started/), players);
  assert.equal((await post(sock, '/health')).queued, 0);
});

// Codex fires no Stop hook when a turn ends in an error (a usage limit): the sounds must still stop.
const on = (session, transcript) => post(sock, `/hum/on?session=${session}` + (transcript ? `&transcript=${encodeURIComponent(transcript)}` : ''));

test('working sounds stop once the transcript says the turn is over, with no /hum/off', async () => {
  const transcript = join(dir, 'rollout.jsonl');
  writeFileSync(transcript, '{"type":"event_msg","payload":{"type":"task_complete"}}\n');   // an earlier turn: ignored
  const offs = count(/working sounds off/);
  await on('a', transcript);
  await sleep(2500);
  assert.equal(count(/working sounds off/), offs, 'an earlier turn ending does not count');
  // Half a line, as Codex is still writing it: read in full once the rest arrives.
  appendFileSync(transcript, '{"type":"event_msg","payload":{"type":"task_comp');
  await sleep(2500);
  appendFileSync(transcript, 'lete","error":{"codex_error_info":"usage_limit_exceeded"}}}\n');
  await until(() => count(/working sounds off/) === offs + 1, 5000);
  assert.match(logText(), /turn over in the transcript a/);
});

test('one session ending in its transcript leaves another at work', async () => {
  const ta = join(dir, 'a.jsonl'), tb = join(dir, 'b.jsonl');
  writeFileSync(ta, ''); writeFileSync(tb, '');
  const offs = count(/working sounds off/);
  await on('a', ta);
  await on('b', tb);                                             // the newer session: a is still watched
  appendFileSync(ta, '{"type":"turn_aborted"}\n');
  await until(() => /turn over in the transcript a\n/.test(logText()), 5000);
  assert.equal(count(/working sounds off/), offs, 'b is still at work');
  appendFileSync(tb, '{"type":"task_complete"}\n');
  await until(() => count(/working sounds off/) === offs + 1, 5000);
});

test('a session that goes quiet stops the sounds, and they come back when it is heard from', async () => {
  const offs = count(/working sounds off/), ons = count(/working sounds on/);
  await on('c');
  await sleep(3000);
  await post(sock, '/activity?session=c', 'read');               // still at work: the clock starts over
  await sleep(4000);
  assert.equal(count(/working sounds off/), offs);
  await until(() => count(/working sounds off/) === offs + 1, 6000);   // one long step: nothing for 6 s
  await post(sock, '/activity?session=c', 'think');              // the step ended
  await until(() => count(/working sounds on/) === ons + 2, 3000);
  await post(sock, '/hum/off?session=c');
  assert.equal(count(/working sounds off/), offs + 2);
});

test('a new turn in the same transcript is not ended by the last turn ending there', async () => {
  const t = join(dir, 'd.jsonl');
  writeFileSync(t, '');
  await on('d', t);
  await post(sock, '/wait/start?session=d', 'Approve the command.');   // a wait pauses the sounds
  appendFileSync(t, '{"type":"turn_aborted"}\n');                 // Esc: no Stop hook
  await until(() => /turn over in the transcript d\n/.test(logText()), 5000);
  assert.match(logText().split('turn over in the transcript d')[1], /wait stop/, 'its chime stops too');
  const before = count(/turn over in the transcript d\n/), offs = count(/working sounds off/);
  await on('d', t);                                               // the next prompt
  await sleep(4500);
  assert.equal(count(/turn over in the transcript d\n/), before, 'the old end is not read again');
  assert.equal(count(/working sounds off/), offs);
  await post(sock, '/hum/off?session=d');
});

test('a check-in for a turn the transcript ended is not said', async () => {
  const t = join(dir, 'e.jsonl');
  writeFileSync(t, '');
  await on('e', t);
  appendFileSync(t, '{"type":"task_complete"}\n');
  await until(() => /turn over in the transcript e\n/.test(logText()), 5000);
  assert.equal((await post(sock, '/say?kind=progress&session=e', 'Still working.')).sentences, 0);
});

test('when one session stops waiting, another still at work is heard again', async () => {
  await on('f');
  await on('g');
  await post(sock, '/wait/start?session=f', 'Approve the command.');
  const ons = count(/working sounds on/);
  await post(sock, '/wait/stop?session=f');
  await post(sock, '/hum/off?session=f');
  await until(() => count(/working sounds on/) > ons, 3000);
  await post(sock, '/hum/off?session=g');
  await idle();
});

test('a transcript that got shorter: what is there now is not news, what comes after is', async () => {
  const t = join(dir, 'h.jsonl');
  writeFileSync(t, 'x'.repeat(500) + '\n');
  await on('h', t);
  writeFileSync(t, '{"type":"task_complete"}\n');                 // rewritten, shorter, with an old turn's end
  await sleep(2500);
  assert.doesNotMatch(logText(), /turn over in the transcript h\n/);
  appendFileSync(t, '{"type":"turn_aborted"}\n');
  await until(() => /turn over in the transcript h\n/.test(logText()), 5000);
});

test('after a wait the transcript is read on from where it was', async () => {
  const t = join(dir, 'j.jsonl');
  writeFileSync(t, '');
  await on('j', t);
  await post(sock, '/wait/start?session=j', 'Approve the command.');
  appendFileSync(t, '{"type":"turn_aborted"}\n');                 // Esc right after approving
  await post(sock, '/wait/stop?session=j');
  await post(sock, `/hum/on?session=j&resume=1&transcript=${encodeURIComponent(t)}`);
  await until(() => /turn over in the transcript j\n/.test(logText()), 5000);
});

test('one session answering leaves another session\'s wait going', async () => {
  const stops = count(/wait stop/);
  await post(sock, '/wait/start?session=k', 'Approve the command.');
  await post(sock, '/wait/start?session=l', 'Answer the question.');
  await post(sock, '/wait/stop?session=l');
  assert.equal(count(/wait stop/), stops + 1);
  await post(sock, '/wait/stop?session=k');
  assert.equal(count(/wait stop/), stops + 2, 'k was still waiting');
  await idle();
});

test('muting during a wait does not turn the sounds on first', async () => {
  await on('i');
  await post(sock, '/wait/start?session=i', 'Approve the command.');
  const ons = count(/working sounds on/);
  await post(sock, '/mute');
  await sleep(200);
  assert.equal(count(/working sounds on/), ons);
  await idle();
});

test('with its turn id, a new turn is not ended by the last turn\'s late end line', async () => {
  const t = join(dir, 'm.jsonl');
  writeFileSync(t, '');
  await post(sock, `/hum/on?session=m&turn=T2&transcript=${encodeURIComponent(t)}`);
  appendFileSync(t, '{"type":"task_complete","root_turn_id":"T1","turn_id":"T1"}\n');   // turn 1, written late
  await sleep(2500);
  assert.doesNotMatch(logText(), /turn over in the transcript m\n/);
  appendFileSync(t, '{"type":"task_complete","root_turn_id":"T2","turn_id":"T2"}\n');
  await until(() => /turn over in the transcript m\n/.test(logText()), 5000);
});

test('a turn\'s end is found however much is written at once', async () => {
  const t = join(dir, 'n.jsonl');
  writeFileSync(t, '');
  await on('n', t);
  appendFileSync(t, '{"type":"event_msg","payload":{"type":"task_complete","last_agent_message":"' + 'x'.repeat(200000) + '"}}\n' + 'y'.repeat(100000) + '\n');
  await until(() => /turn over in the transcript n\n/.test(logText()), 5000);
});

test('with the turn id known, only that turn\'s own end line counts', async () => {
  const t = join(dir, 'o.jsonl');
  writeFileSync(t, '');
  await post(sock, `/hum/on?session=o&turn=T9&transcript=${encodeURIComponent(t)}`);
  appendFileSync(t, '{"type":"turn_aborted","reason":"interrupted"}\n');   // no id: not known to be this turn's
  await sleep(2500);
  assert.doesNotMatch(logText(), /turn over in the transcript o\n/);
  appendFileSync(t, '{"type":"turn_aborted","root_turn_id":"T9","turn_id":"T9"}\n');
  await until(() => /turn over in the transcript o\n/.test(logText()), 5000);
});

test('a wait that ends after this daemon started brings the sounds back', async () => {
  const ons = count(/working sounds on/);
  await post(sock, '/hum/on?session=p&resume=1');                  // no worker for p: this daemon is new
  await until(() => count(/working sounds on/) > ons, 3000);
  await post(sock, '/hum/off?session=p');
});

test('a resume that arrives after the turn ended starts nothing', async () => {
  await on('q');
  await post(sock, '/hum/off?session=q');
  const ons = count(/working sounds on/);
  await post(sock, '/hum/on?session=q&resume=1');
  await sleep(300);
  assert.equal(count(/working sounds on/), ons);
});

test('with no turn id, a turn end with another turn_id still ends the turn', async () => {
  const t = join(dir, 'r.jsonl');
  writeFileSync(t, '');
  await on('r', t);
  appendFileSync(t, '{"type":"task_complete","root_turn_id":"P","turn_id":"P-next"}\n');   // a turn after an interrupt
  await until(() => /turn over in the transcript r\n/.test(logText()), 5000);
});

test('a tool call that comes late does not undo a turn\'s end', async () => {
  await on('s');
  await post(sock, '/hum/off?session=s');
  await post(sock, '/activity?session=s', 'think');
  assert.equal((await post(sock, '/say?kind=progress&session=s', 'Still working.')).sentences, 0);
  const ons = count(/working sounds on/);
  await post(sock, '/hum/on?session=s&resume=1');
  await sleep(300);
  assert.equal(count(/working sounds on/), ons);
});

test('a resume to a daemon that started during the wait finds the turn\'s end written meanwhile', async () => {
  const t = join(dir, 'u.jsonl');
  writeFileSync(t, '{"type":"task_complete","root_turn_id":"U1","turn_id":"U1"}\n');   // this turn ended during the wait
  await post(sock, `/hum/on?session=u&resume=1&turn=U1&transcript=${encodeURIComponent(t)}`);
  await until(() => /turn over in the transcript u\n/.test(logText()), 5000);
});

test('a turn\'s last words do not undo its end', async () => {
  await on('v');
  await post(sock, '/hum/off?session=v');
  await post(sock, '/say?bare=1&session=v', '[success]');         // the result tone, after the end
  const ons = count(/working sounds on/);
  await post(sock, '/hum/on?session=v&resume=1');                  // a late resume
  await sleep(300);
  assert.equal(count(/working sounds on/), ons);
  assert.equal((await post(sock, '/say?kind=progress&session=v', 'Still working.')).sentences, 0);
  await idle();
});

test('a resume keeps the turn id its turn began with', async () => {
  const t = join(dir, 'w.jsonl');
  writeFileSync(t, '');
  await post(sock, `/hum/on?session=w&turn=W&transcript=${encodeURIComponent(t)}`);
  await post(sock, `/hum/on?session=w&resume=1&turn=W-sub&transcript=${encodeURIComponent(t)}`);
  appendFileSync(t, '{"type":"task_complete","root_turn_id":"W","turn_id":"W-sub"}\n');
  await sleep(2500);
  assert.doesNotMatch(logText(), /turn over in the transcript w\n/);
  await post(sock, '/hum/off?session=w');
});
