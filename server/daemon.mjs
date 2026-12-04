// voice-mode daemon: keeps the tiny-voca model loaded and plays queued speech, sounds and the working hum.
// HTTP over a Unix socket:
//   POST /say (body: text) queues it; /say?bare=1 skips the default opening sound.
//     Optional tags: kind=progress (a check-in: dropped if the turn ends or it waits over 20 s for another
//     session's voice), session=<id> (for a scoped /stop), label=<project> (said when the voice switches projects).
//   POST /stop clears the speech queue and cuts playback; /stop?session=<id> only that session's speech.
//   POST /mute: voice off at once, for every session this daemon serves (the off switch is host-wide): speech,
//     working sounds, the wait chime and queued check-ins end. /mute?click=1 then plays a click (heard, without words).
//   POST /hum/on, /hum/off: a soft "still working" sound every 12 to 20 s while a session is at work (session=<id>
//     tells sessions apart). /hum/off also drops that session's queued check-ins.
//     /hum/on?transcript=<path>: the session's transcript file; its turn also ends once that says the turn is over.
//     /hum/on?resume=1: the turn goes on after a wait (not a new turn): its transcript is read on from where it was.
//     /hum/on?turn=<id>: the turn's id; then only a "turn over" line with that turn_id ends it.
//   POST /activity (body: read | write | delete | run | web | think): which sound that is.
//   POST /wait/start (body: what to say): speak it after a chime, then chime every 30 s until /wait/stop.
//   POST /quit exits (a newer daemon for the same session asks this of the old one).
//   POST /health answers { ok: true, queued: <parts waiting> }: a client checks that a daemon is up.
// Usage: node daemon.mjs <socket path>
// Env: VOICE_MODE_JS (tiny-voca js folder, default vendor/tiny-voca), VOICE_MODE_MODEL (.gguf), VOICE_MODE_VOICE (default M2), VOICE_MODE_PLAYER (sox play),
//   VOICE_MODE_LABEL (project name to say; default: the project folder's name).
// Every daemon on the machine shares one floor (floor.mjs): only one of them plays at a time.
// Audio from outside voice-mode (afplay, say, ffplay...: outside.mjs) holds the voice. If it starts mid-sentence the
// voice stops at once, and says that sentence again from the start when it ends. Sounds are dropped, not held.
import { readFileSync, existsSync, unlinkSync, appendFileSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer, request } from "node:http";
import { join, basename } from "node:path";
import { sfx, SOUND_NAMES } from "./sfx.mjs";
import { createFloor, sleep } from "./floor.mjs";
import { outsideAudio, OUR_PLAYER } from "./outside.mjs";

const SOCK = process.argv[2];
const T0 = Date.now();
const log = (...a) => { try { appendFileSync(SOCK + ".log", `${((Date.now() - T0) / 1000).toFixed(2)} ${a.join(" ")}
`); } catch {} };
console.log = log; console.error = log;
const JS = process.env.VOICE_MODE_JS || join(import.meta.dirname, "../vendor/tiny-voca");
const MODEL = process.env.VOICE_MODE_MODEL || join(import.meta.dirname, "../models/robo-josh.gguf");
const VOICE = process.env.VOICE_MODE_VOICE || "M2";
const LABEL = process.env.VOICE_MODE_LABEL || basename(process.env.CLAUDE_PROJECT_DIR || process.cwd());
const floor = createFloor();
const PLAY = process.env.VOICE_MODE_PLAYER || ["/opt/homebrew/bin/play", "/usr/local/bin/play", "/usr/bin/play"].find(existsSync) || "play";

// An older daemon for this session (before a plugin reload) still holds the socket: ask it to quit first.
if (existsSync(SOCK)) {
  await new Promise(done => {
    const r = request({ socketPath: SOCK, path: "/quit", method: "POST", timeout: 800 }, res => { res.resume(); res.on("end", done); });
    r.on("error", done); r.on("timeout", () => { r.destroy(); done(); }); r.end();
  });
  try { unlinkSync(SOCK); } catch {}
}

const { readGGUF, TinyVoca } = await import(join(JS, "tiny-voca.js"));
const { fromGGUF } = await import(join(JS, "dizione/engine.js"));
const { sentencesOf, limited } = await import(join(JS, "text.js"));
const file = readGGUF(new Uint8Array(readFileSync(MODEL)).buffer);
const voca = new TinyVoca(file), phonemizer = await fromGGUF(file);
const rate = voca.config.sample_rate;

// Pronunciation fixes: "word = how to say it" lines in pronounce.txt next to this file.
const SAY_AS = (() => {
  try {
    return readFileSync(new URL("./pronounce.txt", import.meta.url), "utf8").split("\n")
      .map(l => l.replace(/#.*/, "").split("=").map(s => s.trim())).filter(([a, b]) => a && b)
      .map(([a, b]) => [new RegExp(`(?<![\\w-])${a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "gi"), b]);
  } catch { return []; }
})();

// Spoken text never uses contractions. Only the unambiguous ones: "'s" and "'d" stay unless listed.
const CONTRACTIONS = {
  "can't": "cannot", "won't": "will not", "shan't": "shall not", "ain't": "is not", "let's": "let us", "i'm": "i am",
  "it's": "it is", "that's": "that is", "what's": "what is", "there's": "there is", "here's": "here is",
  "who's": "who is", "where's": "where is", "he's": "he is", "she's": "she is", "how's": "how is",
};
const ENDINGS = { "n't": " not", "'ll": " will", "'re": " are", "'ve": " have" };   // the rest: "don't" is "do not"
const uncontract = t => t
  .replace(/[’]/g, "'")
  .replace(/\b([A-Za-z]+'[A-Za-z]+)\b/g, w => {
    const lower = w.toLowerCase(), end = ENDINGS[lower.slice(-3)];
    const full = CONTRACTIONS[lower] ?? (end && lower.slice(0, -3) + end);
    if (!full) return w;
    return w[0] === w[0].toUpperCase() ? full[0].toUpperCase() + full.slice(1) : full;
  })
  .replace(/\bi am\b/g, "I am");

const clean = t => {
  t = t.replace(/```[\s\S]*?```/g, " ").replace(/https?:\/\/\S+/g, " ")
    .replace(/`([^`]*)`/g, "$1").replace(/[*_#]+/g, "")
    .replace(/[→×≈]/g, m => ({ "→": " to ", "×": " times ", "≈": " about " })[m]);
  t = uncontract(t);
  for (const [re, said] of SAY_AS) t = t.replace(re, said);
  return t.replace(/\s+/g, " ").trim();
};

const pcm = (audio, gapSec) => {
  const x = limited(audio), th = 0.01;
  let a = 0, b = x.length - 1;
  while (a < b && Math.abs(x[a]) < th) a++;
  while (b > a && Math.abs(x[b]) < th) b--;
  a = Math.max(0, a - Math.round(rate * 0.01)); b = Math.min(x.length, b + Math.round(rate * 0.04));
  const out = new Int16Array(b - a + Math.round(rate * gapSec));
  for (let i = a; i < b; i++) out[i - a] = Math.max(-32768, Math.min(32767, Math.round(x[i] * 32767)));
  return Buffer.from(out.buffer);
};

const rawPlayer = () => spawn(PLAY, ["-q", "-t", "raw", "-r", String(rate), "-e", "signed", "-b", "16", "-c", "1", "-"],
  { argv0: OUR_PLAYER, stdio: ["pipe", "ignore", "pipe"] });      // the name tells it apart from outside audio


// ---- speech queue ----
// draining: a player whose input is closed but which is still playing its buffer. A new player waits for it to
// exit, or two clips play over each other (a late turn-start line under a quick end summary).
// Each queued part belongs to a message: { kind, session, label, priority, at, maxWait, speaks }. The first part
// of a message is marked first. Messages are where this daemon hands the floor to another one that is waiting.
// sounding: the parts written to the player, each with the time its words end (playhead: when the last audio ends).
// Both are estimates from the bytes written; the player starts a little later than the write (LATENCY).
let queue = [], player = null, draining = null, busy = false, gen = 0, seed = 0, current = null;
let sounding = [], playhead = 0;
const LATENCY = 150;
const live = (now = Date.now()) => sounding.filter(s => s.wordsEnd + LATENCY > now);   // words not yet heard out
const voiceSounding = () => live().some(s => !s.part.sound);

// How long a message may wait (for another session's voice, or for outside audio) before it is dropped as stale.
const MAX_WAIT = { work: 0, chime: 0, progress: 20000, wait: 120000, say: 90000 };
const PRIORITY = { wait: 1, chime: 1 };
const SWITCH_WINDOW = 10 * 60 * 1000;                            // name the project if another one spoke in the last 10 minutes

// Outside audio: asked before each piece, and every 250 ms while the voice plays. If ps cannot run, the voice goes
// on as if nothing played (logged once).
const OUTSIDE_POLL = 250;
let probeFailed = false;
// maxAge: the watcher asks for a fresh answer each poll; other checks may share one up to 300 ms old.
const probe = (maxAge = 300) => outsideAudio({ maxAge, onError: e => { if (!probeFailed) { probeFailed = true; log("outside audio check failed:", e?.message || e); } } });

// SIGKILL: sox on SIGTERM plays out what it has buffered, and a stop or a cut must be silent at once.
function kill() {
  for (const p of [player, draining]) if (p) { try { p.kill("SIGKILL"); } catch {} }
  player = null; draining = null; sounding = []; playhead = 0;
}

function stop(session) {
  if (session) {
    queue = queue.filter(p => p.msg.session !== session);
    // Decided by what the player is sounding now, not by what the pump picked last: one player can hold the end
    // of one session's line and the start of another's.
    const was = live().some(s => s.part.msg.session === session);
    sounding = sounding.filter(s => s.part.msg.session !== session);   // a later cut must not bring it back
    if (!was) return;                                            // another session is speaking: leave it alone
    cut("stop");                                                 // another session's line in the player: said again after
  } else { queue = []; gen++; kill(); }
  current = null;
  if (!busy) floor.release();
}

const drop = msg => { queue = queue.filter(p => p.msg !== msg); };

// Outside audio started while the voice played: silence it at once and put back what was cut, from the start of
// the sentence that was sounding, so it is said again in full once the clip ends, after "I repeat". Sounds are not
// put back: they only mattered in their moment.
function cut(why = "outside audio") {
  const heard = live().filter(s => !s.part.sound && !s.part.msg.answered).map(s => s.part);
  const cutOff = heard.filter(p => !p.repeat);
  // From the start of the first cut sentence: its earlier pieces may already have been heard.
  const again = cutOff.length ? [...cutOff[0].sentence.slice(0, cutOff[0].sentence.indexOf(cutOff[0])), ...cutOff] : [];
  // A cut by a clip says so when it picks up again (and once only, if "I repeat" itself was cut).
  const head = again[0] ?? (heard.length ? queue.find(p => !p.sound) : null);
  if (why === "outside audio" && head) {
    const intro = partsOf("I repeat:", head.msg);
    for (const p of intro) p.repeat = true;
    again.unshift(...intro);
  }
  gen++;
  kill();
  queue.unshift(...again);
  log(`cut for ${why}; again:`, again.length);
}

// Stale: waited past its limit. A message for someone who is needed never is: the person must still hear it.
const expired = (msg, now) => !(msg.kind === "wait" && msg.speaks) && now - msg.at >= msg.maxWait;
function dropExpired() {
  const now = Date.now();
  for (const m of new Set(queue.map(p => p.msg))) if (expired(m, now)) { log("drop stale", m.kind); drop(m); }
}

// Outside audio is playing: hold until it ends. The floor goes back meanwhile, so this daemon never blocks
// another session, and messages that wait too long are dropped as they go stale.
async function hold() {
  log("hold for outside audio");
  floor.release();
  for (;;) {
    dropExpired();
    if (!queue.length) return;
    await sleep(OUTSIDE_POLL);
    if (!(await probe())) {
      log("outside audio ended");
      dropExpired();
      // A "needs you" line held all along gets its full wait for the floor from now.
      for (const p of queue) if (p.msg.kind === "wait" && !p.msg.started) p.msg.at = Date.now();
      return;
    }
  }
}

// While the pump runs: a clip that starts while the voice is sounding cuts it. Sounding: a player is open or still
// draining, or the estimate says audio is still going out.
let watchGen = 0;
async function watch() {
  const mine = ++watchGen;
  while (busy && watchGen === mine) {
    await sleep(OUTSIDE_POLL);
    const sounds = () => player || draining || playhead + LATENCY > Date.now();
    if (sounds() && (await probe(OUTSIDE_POLL - 50)) && busy && watchGen === mine && sounds()) cut();
  }
}

// Text as queue parts: pieces short enough for the model, each tagged with its message.
// Each piece knows the pieces of its sentence: a long sentence is made in several, and a cut says it again whole.
const partsOf = (text, msg) => sentencesOf(text, phonemizer, voca.config.max_tokens - 12).flatMap(pieces => {
  const sentence = pieces.map(p => ({ ...p, msg }));
  for (const p of sentence) p.sentence = sentence;
  return sentence;
});

// When the voice switches projects, a message opens with the project name, after its opening sound.
function announce(msg) {
  if (!msg.speaks) return;
  const last = floor.lastSpeaker();
  if (msg.label && last.label && last.label !== msg.label && Date.now() - last.at < SWITCH_WINDOW) {
    const name = clean(msg.label.replace(/[-_.]+/g, " "));
    const at = queue.findIndex(p => p.msg === msg && !p.sound);
    if (name && at >= 0) { log("announce", name); queue.splice(at, 0, ...partsOf(`In ${name}.`, msg)); }
  }
  floor.spoke(msg.label);
}

function startPlayer() {
  const p = player = rawPlayer();
  p.exited = new Promise(r => { p.once("exit", r); p.once("error", r); });
  p.exited.then(() => { if (draining === p) draining = null; });
  p.stderr.on("data", d => console.error("player:", String(d).trim()));
  p.on("error", err => console.error("player failed to start:", err.message));
  p.ready = new Promise(r => setTimeout(r, 300));                // sox quits if data arrives the instant it starts
  console.log("player started", p.pid);
  p.on("exit", (code, sig) => { console.log("player exit", code, sig); if (player === p) player = null; });
  p.stdin.on("error", () => {});
}

// Let the player finish what it has, then exit.
function finishPlayer() {
  if (player) { draining = player; player.stdin.end(); player = null; }
  return draining ? draining.exited : Promise.resolve();
}

// A part's audio, made once: a part cut by outside audio is played again without synthesizing it again.
function render(part) {
  if (part.sound) { part.gap = 0; return sfx(part.sound, rate); }
  part.gap = part.end ? 0.35 : 0.18;                             // seconds of silence after the words
  const t = Date.now();
  const audio = voca.synthesize(part.ids, part.stress, { voice: VOICE, seed: seed++ }).audio;
  log("synth", Date.now() - t, "ms for", (audio.length / rate).toFixed(2), "s");
  const out = pcm(audio, part.gap);
  if (part.repeat) log("i repeat:", out.length, "bytes");
  return out;
}

const kick = () => setImmediate(() => pump().catch(e => log("pump failed:", e?.stack || e)));

async function pump() {
  if (busy) return;
  busy = true;
  watch();
  try {
    while (queue.length) {
      // Never over a clip that something else plays: silence anything still sounding and hold until it ends.
      // Fresh before opening a player (once per message); while one plays, the watcher's last answer will do.
      if (await probe(player ? 300 : 0)) { if (player || draining) cut(); await hold(); continue; }
      const part = queue[0];
      if (!part) continue;                                       // emptied while ps ran (a /stop)
      const my = gen, msg = part.msg;
      // Between two messages, another session waiting gets its turn: finish playing, then hand over the floor.
      if (part.first && !msg.started && floor.held && floor.othersWaiting()) {
        log("yield floor");
        await finishPlayer();
        floor.release();
        if (my !== gen) continue;
      }
      if (!player) {
        if (draining) { log("wait for previous player", draining.pid); await draining.exited; }
        if (my !== gen) continue;                                // stopped while waiting
        if (!floor.held) {
          const maxWait = msg.started ? Infinity : msg.maxWait - (Date.now() - msg.at);
          if (floor.busyElsewhere()) log("wait for floor", msg.kind);
          const ok = await floor.acquire({ priority: msg.priority, maxWait, gone: () => queue[0] !== part });
          if (!ok) { if (queue[0] === part) { log("drop stale", msg.kind); drop(msg); } continue; }
          if (my !== gen) { floor.release(); continue; }
        }
        startPlayer();
      }
      // Each await above lets requests in: an urgent message may have gone ahead. Go on with whatever is first now.
      if (queue[0] !== part) continue;
      // A sound alone (a chime, a working sound, the compact sound) never plays under the voice, and never later.
      if (part.first && !msg.started && !msg.speaks && voiceSounding()) {
        log("drop sound under the voice", msg.kind); drop(msg); continue;
      }
      if (part.first && !msg.started) { msg.started = true; current = msg; announce(msg); continue; }
      part.bytes ??= render(part);
      const p = player;
      if (my !== gen || !p) continue;                            // stopped or cut meanwhile
      await p.ready;
      // Last look before the audio goes out: a clip may have started while this piece was made.
      if ((await probe()) || my !== gen || p !== player || queue[0] !== part) continue;
      queue.shift();
      current = msg;                                             // what is playing now, for a session's /stop
      const now = Date.now(), from = Math.max(now, playhead);
      playhead = from + (part.bytes.length / 2 / rate) * 1000;
      sounding = live(now);
      sounding.push({ part, wordsEnd: playhead - part.gap * 1000 });
      if (!p.stdin.write(part.bytes))
        await new Promise(r => { p.stdin.once("drain", r); p.once("exit", r); p.stdin.once("error", r); });  // a killed player never drains
      await new Promise(r => setImmediate(r));                   // let /stop and new /say requests in
    }
    await finishPlayer();                                        // the floor is held until the last sound is out
  } finally {
    busy = false;
    if (queue.length) kick();                                    // a /say arrived, or a cut put a piece back, at the end
    else { current = null; floor.release(); }
  }
}

// Sound tags like [beep] play in place between the spoken pieces.
const TAG = new RegExp(`\\[(${SOUND_NAMES.join("|")})\\]`, "gi");
const OPENS_WITH_TAG = new RegExp(`^\\s*${TAG.source}`, "i");

function say(text, { bare = false, kind = "say", session = "", label = LABEL } = {}) {
  // Every message starts with a robot sound unless the caller asked for none.
  if (!bare && !OPENS_WITH_TAG.test(text)) text = "[beep] " + text;
  const msg = { kind, session, label, priority: PRIORITY[kind] ?? 0, at: Date.now(), maxWait: MAX_WAIT[kind] ?? MAX_WAIT.say, speaks: false };
  const parts = [];
  for (const [i, piece] of text.split(TAG).entries()) {
    if (i % 2) { parts.push({ sound: piece.toLowerCase(), msg }); continue; }
    const t = clean(piece.replace(/\[[^\]]*\]/g, " "));
    if (t) parts.push(...partsOf(t, msg));
  }
  if (!parts.length) return 0;
  const last = parts.findLast(p => !p.sound);
  if (last) { last.end = true; msg.speaks = true; }
  else {
    msg.maxWait = 0;                                             // a sound alone matters only now: it never waits
    if (voiceSounding()) { log("drop sound under the voice", kind); return 0; }
  }
  parts[0].first = true;
  // A message for someone who is needed goes ahead of routine ones not yet started.
  const at = msg.priority ? queue.findIndex(p => p.first && !p.msg.started && p.msg.priority < msg.priority) : -1;
  if (at >= 0) queue.splice(at, 0, ...parts); else queue.push(...parts);
  kick();
  return parts.length;
}

// ---- "still working": a short sound every 12 to 20 s while Claude works, flavoured by what it is doing ----
// reading -> riffle, writing -> type, deleting -> shred, running a command -> whir, web search or browsing -> radio,
// otherwise (thinking) -> beeps and boops.
const ACTIVITY_SOUND = { read: "riffle", write: "type", delete: "shred", run: "whir", web: "radio", think: "working" };
let hum = null, activity = "think", lastWork = 0;
// The working sounds must end with the turn even when the host never says so: Codex fires no Stop hook when a
// turn ends in an error (a usage limit, say), and a crashed or killed host sends nothing at all. So each session at
// work is tracked on its own, and every 2 s:
// - its transcript (Codex: /hum/on?transcript=<path>) gained a "turn over" event since its turn began: it is done;
// - or nothing came from it (a tool call, a line to say, the turn starting) for VOICE_MODE_HUM_QUIET_MS: it goes
//   quiet until it is heard from again (one long step, such as a build or a subagent, sends nothing until it ends).
// The sounds play while some session is at work and not quiet.
const HUM_QUIET = Number(process.env.VOICE_MODE_HUM_QUIET_MS) || 5 * 60 * 1000;
const HUM_GONE = 12 * HUM_QUIET;                                 // no word for an hour: the session is gone
const TURN_OVER = /"type":"(task_complete|turn_aborted)"/;
const workers = new Map();                                       // session -> { heard, quiet, transcript, size }
const ended = new Set();                                         // sessions whose turn is over (until their next turn)
const gone = new Map();                                          // session -> its worker, silent for an hour (until heard from)
let humCheck = null;
const fileSize = path => { try { return statSync(path).size; } catch { return -1; } };
const anyAtWork = () => [...workers.values()].some(w => !w.quiet);
// Whether the lines written to the transcript since the last look end the turn. Reads whole lines only: a line
// still being written is read in full next time.
function transcriptSaysOver(w) {
  if (!w.transcript) return false;
  const now = fileSize(w.transcript);
  if (now >= 0 && now < w.size) w.size = now;                    // rewritten: what is there now is not news
  if (now <= w.size) return false;
  // With the turn's id known, only its own end counts: the turn before may write its end late, after this one began.
  // Without it, only a root turn's end counts: a sub-turn (turn_id other than root_turn_id) ends inside its parent.
  const field = (line, key) => line.match(new RegExp(`"${key}":"([^"]*)"`))?.[1];
  const ends = line => {
    if (!TURN_OVER.test(line)) return false;
    const id = field(line, "turn_id"), root = field(line, "root_turn_id");
    if (id === undefined) return true;
    return w.turn ? id === w.turn : !root || id === root;
  };
  try {
    const fd = openSync(w.transcript, "r");
    try {
      // Everything new, a chunk at a time. A line longer than a chunk is kept in pieces until its end arrives.
      let pieces = [];
      for (let at = w.size; at < now;) {
        const buf = Buffer.alloc(Math.min(1 << 20, now - at));
        const n = readSync(fd, buf, 0, buf.length, at);
        if (n <= 0) break;
        at += n;
        const chunk = buf.subarray(0, n), end = chunk.lastIndexOf(10);
        if (end < 0) { pieces.push(chunk); continue; }
        const text = Buffer.concat([...pieces, chunk.subarray(0, end)]).toString("utf8");
        w.size = at - (n - end - 1);
        if (text.split("\n").some(ends)) return true;
        pieces = [chunk.subarray(end + 1)];
      }
      return false;
    } finally { closeSync(fd); }
  } catch { return false; }
}
function checkWorkers() {
  const now = Date.now();
  if (!workers.size) { clearInterval(humCheck); humCheck = null; return; }
  for (const [session, w] of workers) {
    if (transcriptSaysOver(w)) { log("turn over in the transcript", session); endWork(session); waitStop(session); }
    else if (now - w.heard > HUM_GONE) {                         // crashed or killed, or one very long step
      log("gone without a word", session); workers.delete(session); gone.set(session, w);
      if (gone.size > 100) gone.delete(gone.keys().next().value);
    }
    else if (!w.quiet && now - w.heard > HUM_QUIET) { w.quiet = true; log("no word from the agent", session); }
  }
  if (!anyAtWork()) stopSounds();
}
let probing = false;
async function workSound() {
  // Never over another voice or a clip. A sound is not worth waiting for: if anything else plays, it is skipped.
  if (probing || busy || queue.length || floor.busyElsewhere()) return;
  probing = true;
  try { if (await probe()) return; } finally { probing = false; }
  if (!hum || busy || queue.length || floor.busyElsewhere()) return;   // the turn may have ended during the check
  lastWork = Date.now();
  say(`[${ACTIVITY_SOUND[activity] || "working"}]`, { bare: true, kind: "work" });
}
function startSounds() {
  if (hum || waits.size || !anyAtWork()) return;
  log("working sounds on");
  const next = () => { hum = setTimeout(() => { if (!hum) return; workSound(); next(); }, 12000 + Math.random() * 8000); };
  next();
}
function stopSounds() {
  activity = "think";
  if (!hum) return;
  log("working sounds off");
  clearTimeout(hum); hum = null;
}
// A session's turn began (fresh: a new turn) or goes on after a wait. A new turn reads its transcript from here on:
// an earlier turn's end, in the same file, does not count. After a wait it reads on from where it was, so an end
// written meanwhile is not skipped.
function humOn(session, transcript = "", fresh = true, turn = "") {
  // A wait ending after the transcript ended the turn starts nothing. With no worker at all (this daemon started
  // during the wait), the turn goes on as if new.
  if (!fresh && ended.has(session)) return;
  const restarted = !fresh && !workers.has(session) && !gone.has(session);
  if (restarted) fresh = true;
  const w = workers.get(session) ?? gone.get(session) ?? {};
  if (transcript && (fresh || transcript !== w.transcript)) Object.assign(w, { transcript, size: Math.max(0, fileSize(transcript)) });
  else if (fresh && !restarted && !transcript) Object.assign(w, { transcript: "", size: 0 });
  // Started during the wait: the turn may have ended meanwhile. With its id, its own end line is safe to look for.
  if (restarted && transcript && turn) w.size = Math.max(0, fileSize(transcript) - 65536);
  Object.assign(w, { heard: Date.now(), quiet: false });
  if (fresh) w.turn = turn;                                      // a resume keeps the id its turn began with
  // (A resume to a daemon with no record of the turn counts as fresh, and takes the id it gives.)
  workers.set(session, w);
  ended.delete(session); gone.delete(session);
  humCheck ??= setInterval(checkWorkers, 2000);                  // also while a wait pauses the sounds
  startSounds();
}
// Word from a session: it is still at work. One that had gone quiet is back.
function heard(session, work = false) {
  if (work) ended.delete(session);                               // a tool call: work again (voice turned back on mid-turn)
  if (gone.has(session)) { workers.set(session, gone.get(session)); gone.delete(session); humCheck ??= setInterval(checkWorkers, 2000); }
  const w = workers.get(session);
  if (!w) return;
  w.heard = Date.now();
  if (w.quiet) { w.quiet = false; log("word from the agent again", session); startSounds(); }
}
// No session at work any more (voice off, the daemon leaving).
function humOff() { workers.clear(); gone.clear(); stopSounds(); }
// A session's turn ended: its working sounds and its queued check-ins are done. Others at work go on.
function endWork(session) {
  workers.delete(session); gone.delete(session);
  ended.add(session);                                            // a late resume for it starts nothing
  if (ended.size > 100) ended.delete(ended.values().next().value);
  if (anyAtWork()) startSounds(); else stopSounds();
  queue = queue.filter(p => p.msg.kind !== "progress" || p.msg.session !== session || (p.msg.started && p.msg === current));
}
function setActivity(kind) {
  if (!(kind in ACTIVITY_SOUND) || kind === activity) return;
  activity = kind;
  // A change to reading, writing, deleting, running or the web plays its sound right away, at most every 6 s.
  if (hum && kind !== "think" && Date.now() - lastWork > 6000) workSound();
}

// ---- waiting on the user: speak once, then a chime every 30 s (for up to 15 minutes) ----
// Each session waiting on the user has its own chime: one session's answer leaves another's reminder going.
const waits = new Map();                                         // session -> its chime interval
// Someone needs the user: this goes ahead of other sessions' narration.
function waitStart(text, tags = {}) {
  const session = tags.session || "";
  waitStop(session, false);
  stopSounds();                                                  // the host turns them back on after the wait
  say(`[chime] ${text}`, { ...tags, bare: true, kind: "wait" });
  let n = 0;
  // After 15 minutes the chimes stop; the line itself, if still held behind a clip, is still said.
  const chime = setInterval(() => {
    if (++n > 30) {                                              // still unanswered: that session is not at work
      clearInterval(chime);
      if (waits.get(session) === chime) { waits.delete(session); const w = workers.get(session); if (w) w.quiet = true; startSounds(); }
      return;
    }
    if (!queue.length) say("[chime]", { ...tags, bare: true, kind: "chime" });
  }, 30000);
  waits.set(session, chime);
  log("wait start");
}
// session "": every session's wait (Claude Code tags none; voice off).
function waitStop(session = "", resume = true) {
  // The person answered: a "needs you" line not yet out (held behind outside audio) is not said any more, and one
  // playing now is not said again after a cut.
  const answered = m => m.kind in PRIORITY && (!session || m.session === session);
  queue = queue.filter(p => !answered(p.msg));
  for (const s of sounding) if (answered(s.part.msg)) s.part.msg.answered = true;   // still heard out, never again
  const ending = session ? [session].filter(s => waits.has(s)) : [...waits.keys()];
  if (!ending.length) return;
  for (const s of ending) { clearInterval(waits.get(s)); waits.delete(s); }
  log("wait stop");
  if (resume) startSounds();                                     // anyone still at work is heard again
}

createServer((req, res) => {
  let body = "";
  req.on("data", c => (body += c));
  req.on("end", () => {
    let out = { ok: true };
    const url = new URL(req.url || "/", "http://voice-mode"), path = url.pathname, q = url.searchParams;
    const tags = { session: q.get("session") || "", label: q.get("label") || LABEL };
    // That session is still at work. A narrator check-in is not a sign of it: it may arrive after the work stopped.
    // A line said is no sign that the turn goes on: a turn's last words (the tone, the summary) come after its end.
    if (path === "/activity" || (path === "/say" && q.get("kind") !== "progress")) heard(tags.session, path === "/activity");
    try {
      if (path === "/say" && q.get("kind") === "progress" && ended.has(tags.session)) out.sentences = 0;   // its turn is over
      else if (path === "/say") out.sentences = say(body, { ...tags, bare: q.get("bare") === "1", kind: q.get("kind") === "progress" ? "progress" : "say" });
      else if (path === "/stop") { log("stop", tags.session); stop(tags.session); waitStop(tags.session); }
      else if (path === "/mute") {
        log("mute"); stop(); waitStop("", false); humOff();
        if (q.get("click") === "1") say("[toggleoff]", { bare: true });            // heard, without words
      }
      else if (path === "/hum/on") humOn(tags.session, q.get("transcript") || "", q.get("resume") !== "1", q.get("turn") || "");
      else if (path === "/hum/off") endWork(tags.session);
      else if (path === "/activity") setActivity(body.trim());
      else if (path === "/wait/start") waitStart(body, tags);
      else if (path === "/wait/stop") waitStop(tags.session);
      else if (path === "/health") out.queued = queue.length;
      else if (path === "/quit") setImmediate(quitByPeer);
      else out = { ok: false, error: "unknown path" };
    } catch (e) { out = { ok: false, error: String(e?.message || e) }; }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(out));
  });
}).listen(SOCK, () => console.log(`voice-mode ready on ${SOCK}`));

let leaving = false;
function bye() {
  if (leaving) return; leaving = true;
  waitStop("", false); humOff();
  // Let speech already queued finish (a summary in flight across a reload), at most 20 s, then exit.
  const t0 = Date.now();
  const done = () => { kill(); try { if (existsSync(SOCK) && !replaced) unlinkSync(SOCK); } catch {} process.exit(0); };
  const tick = () => (!busy && !queue.length && !draining) || Date.now() - t0 > 20000 ? done() : setTimeout(tick, 200);
  tick();
}
// After /quit a newer daemon owns the socket path: never unlink it then.
let replaced = false;
const quitByPeer = () => { replaced = true; bye(); };
process.on("exit", () => floor.release());
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => { stop(); bye(); });
