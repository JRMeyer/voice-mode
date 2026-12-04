// Codex hook entry point: `node hook.mjs` reads one hook event as JSON on stdin.
// Most events return immediately. Stop waits for the final summary to reach the audio queue.
// Progress narration runs in a detached copy (`node hook.mjs narrate`).
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { HOME, post, say, mute, setSession, ensureDaemon, isOff, setOff, loadTurn, updateTurn, markDone, clearDone, setWaiting, takeWaiting, sweepTemp, logLine, narrate, narrateLater } from "./lib.mjs";
import {
  ACKS, pickAck, wantsQuiet, wantsVoice, describeCall, activityOf, approvalLine, afterStep, resultTone,
} from "../shared/narration.mjs";

const quiet = p => p.catch(() => {});

async function readStdin() {
  let t = "";
  for await (const c of process.stdin) t += c;
  try { return JSON.parse(t); } catch { return {}; }
}

function failedResult(res) {
  if (!res || typeof res !== "object") return /\b(exit code [1-9]|error:)/i.test(String(res ?? ""));
  return res.success === false || res.is_error === true || res.isError === true || (typeof res.exit_code === "number" && res.exit_code !== 0);
}

async function main() {
  if (process.argv[2] === "narrate") {
    const j = JSON.parse(process.env.VOICE_MODE_JOB || "{}");
    return narrate(j.kind, j.sid, j.turnId, j.args);
  }
  const e = await readStdin();
  if (process.env.VOICE_MODE_DEBUG) try { appendFileSync(join(HOME, "codex-hooks.log"), JSON.stringify(e) + "\n"); } catch {}
  const event = e.hook_event_name;
  const sid = e.session_id;
  const tool = String(e.tool_name ?? "");
  // Codex fires no Stop hook when a turn ends in an error: the daemon reads the transcript to stop the working sounds.
  const humOn = "/hum/on" + (e.transcript_path ? `?transcript=${encodeURIComponent(e.transcript_path)}` : "");
  // Speech is tagged with this session (a new message stops only its own speech) and its project.
  setSession(sid, e.cwd);

  if (event === "SessionStart") return ensureDaemon();
  // "stop talking", "go quiet": voice off at once, like asking for it. "You can talk again" turns it back on.
  if (event === "UserPromptSubmit") {
    const text = String(e.prompt ?? "");
    if (wantsQuiet(text) && !isOff()) {
      setOff(true);
      await quiet(mute(true));                                    // then a click: heard, without words
      return;
    }
    if (wantsVoice(text) && isOff()) setOff(false);
  }
  if (isOff()) return;

  if (event === "UserPromptSubmit") {
    await ensureDaemon();
    await quiet(post("/stop"));
    const prompt = String(e.prompt ?? "");
    if (!prompt.trim()) return;
    const id = String(e.turn_id ?? Date.now());
    const ack = pickAck(loadTurn(sid)?.ack);
    // The prompt is cut to what the narrator reads (at most 1,500 characters), so each hook's file stays small.
    sweepTemp();
    setWaiting(sid, false);
    clearDone(sid);
    updateTurn(sid, () => ({ turn: { id, prompt: prompt.slice(0, 1500), t0: Date.now(), lastSpoke: 0, steps: [], busyUntil: 0, calls: {}, ack, cwd: e.cwd } }));
    // Its id, when Codex gives one: then only this turn's own end line ends it.
    const fresh = e.turn_id ? `${humOn}${humOn.includes("?") ? "&" : "?"}turn=${encodeURIComponent(e.turn_id)}` : humOn;
    await quiet(post(fresh));
    await quiet(say(`[beep] ${ACKS[ack]}`));
    return;
  }

  const turn = loadTurn(sid);
  // The sounds end with the turn even if its file is missing or could not be read.
  if (event === "Stop" && (!turn || turn.done)) { setWaiting(sid, false); await quiet(post("/hum/off")); return quiet(post("/wait/stop")); }
  // An answered approval ends its wait even if the turn file cannot be read.
  if (event === "PostToolUse" && !turn && takeWaiting(sid)) { await quiet(post("/wait/stop")); return; }
  if (!turn || turn.done) return;

  if (event === "PermissionRequest") {
    // Marked only once the daemon has the wait: a call ending meanwhile cannot end a wait not yet started.
    await quiet(post("/wait/start", approvalLine(tool)));
    return setWaiting(sid, true);
  }

  if (event === "PreToolUse") {
    updateTurn(sid, t => { if (t && !t.done) t.calls[e.tool_use_id ?? tool] = Date.now(); });
    return quiet(post("/activity", activityOf(tool, e.tool_input)));
  }

  if (event === "PostToolUse") {
    // The turn goes on after the wait; its id lets a daemon that restarted meanwhile tell its end from others'.
    const resume = `${humOn}${humOn.includes("?") ? "&" : "?"}resume=1${e.turn_id ? `&turn=${encodeURIComponent(e.turn_id)}` : ""}`;
    if (takeWaiting(sid)) { await quiet(post("/wait/stop")); await quiet(post(resume)); }
    await quiet(post("/activity", "think"));
    const step = describeCall(tool, e.tool_input) + (failedResult(e.tool_response) ? " (failed)" : "");
    // The step is recorded on the turn as it is now: another hook may have changed it since this one loaded it.
    const r = updateTurn(sid, t => {
      if (!t || t.done) return undefined;
      const started = t.calls[e.tool_use_id ?? tool] ?? Date.now();
      delete t.calls[e.tool_use_id ?? tool];
      const now = Date.now(), { event: happened, due } = afterStep(t, step, started, now);
      const speak = due && now > t.busyUntil;
      if (speak) t.busyUntil = now + 15000;
      return { happened, speak, id: t.id, prompt: t.prompt, steps: t.steps };
    });
    if (!r) return;
    // A long step just finished: a heavier sound, and a short spoken note if nothing was said lately.
    if (r.happened) await quiet(post("/say?bare=1", "[thunk]"));   // awaited: the hook exits right after
    if (r.speak) narrateLater("progress", sid, r.id, [r.prompt, r.steps, r.happened]);
    return;
  }

  if (event === "Stop") {
    turn.done = true;
    markDone(sid, turn.id);
    updateTurn(sid, t => { if (t?.id === turn.id) t.done = true; });   // in the turn file too: it lasts
    setWaiting(sid, false);
    await quiet(post("/hum/off"));                                // first: the end of the wait then has no sounds to resume
    await quiet(post("/wait/stop"));
    const answer = String(e.last_assistant_message ?? "").trim();
    if (!answer) return logLine("end SKIPPED missing last_assistant_message");
    // The result tone first: the outcome in half a second, then the words.
    const tone = resultTone(answer, turn.steps, turn.t0);
    if (tone) await quiet(say(tone, true));
    // Finish queuing the summary before the Stop hook exits.
    await narrate("end", sid, turn.id, [turn.prompt, answer, turn.steps]);
  }
}

main().catch(err => logLine(`hook FAILED ${err.message}`)).finally(() => process.exit(0));
