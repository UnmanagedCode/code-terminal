// Which finished commands belong to an agent's input (docs/agent-shells.md →
// Command completion). Fed with the marks the shell integration prints, with
// where the output stands, with what agents type and with when the user presses
// a key. It does no I/O. An agent is never given a command that only the user
// typed: in doubt, the answer is a reason why there is none. It also knows
// whether the user has typed at the prompt that shows (→ The user-line rule).

// Input this recent may still be on its way to the shell.
export const SETTLE_MS = 2000;
// How long an input with lines left waits for another mark at a prompt with no input waiting.
export const SPLIT_GRACE_MS = 250;
// How long a typed line may sit at the prompt before it counts as not started.
export const NOT_STARTED_MS = 5000;
// How long a new shell may take to its first prompt.
export const FIRST_PROMPT_MS = 15_000;
// Agent inputs kept.
export const RECORDS_MAX = 100;

// docs/protocol.md → Shell marks.
const MARK = /^7717;(\d{1,30});(?:([CEU])|P;(\d{1,3});([01]))$/;

export class CommandTracker {
  // none (the shell reports nothing) | starting (no prompt yet) | prompt | running
  #state;
  #startedAt;
  // The shell's id, from its first prompt mark.
  #id = null;
  #records = [];
  // The record the next marks belong to.
  #active = null;
  // The user pressed a key since the prompt that shows was marked.
  #userAtPrompt = false;
  // When the user last pressed a key, and whether that may have reached the shell after its last prompt.
  #userAt = -Infinity;
  #userUncertain = false;
  // When an agent last sent input that belongs to no tracked record; forgotten at each
  // prompt, whose mark tells whether input is still waiting.
  #agentAt = -Infinity;
  // The last prompt: where and when it was marked, whether input was waiting,
  // and when its text began to show.
  #promptPosition = 0;
  #promptAt = -Infinity;
  #more = false;
  #readyAt = null;
  // Where the running command's output starts, and where the last output ended, when marked.
  #runsFrom = 0;
  #endPosition = null;
  #now;
  #onFinished;
  #onPrompt;

  // `onFinished({exitCode, from, to})` runs for each command that finishes at the prompt, whoever typed it,
  // and `onPrompt()` at each prompt the shell marks.
  constructor({ reportsCommands, now, onFinished = () => {}, onPrompt = () => {} }) {
    this.#onFinished = onFinished;
    this.#onPrompt = onPrompt;
    this.#state = reportsCommands ? 'starting' : 'none';
    this.#now = now;
    this.#startedAt = now();
  }

  // An OSC string printed at `position`; anything but a mark of this shell is ignored.
  osc(text, position) {
    const m = MARK.exec(text);
    if (!m) return;
    const [, id, letter, status, more] = m;
    this.#settle();
    if (letter === 'U') {
      if (this.#state !== 'starting') return;
      this.#state = 'none';
      this.#end('unsupported');
      return;
    }
    if (this.#id === null && status !== undefined) this.#id = id;
    if (id !== this.#id) return;
    if (letter === 'E') this.#endPosition = position;
    else if (letter === 'C') this.#ran(position);
    else this.#prompted(Number(status), more === '1', position);
  }

  // Output was printed, up to `end`; called after the marks in it.
  printed(end) {
    if (this.#state === 'prompt' && this.#readyAt === null && end > this.#promptPosition) this.#readyAt = this.#now();
  }

  // Whether the shell reports finished commands: 'yes', 'no', or 'unknown' before its first prompt.
  get reporting() { return this.#state === 'none' ? 'no' : this.#state === 'starting' ? 'unknown' : 'yes'; }

  // Whether the user has typed at the prompt that shows.
  get userAtPrompt() { return this.#userAtPrompt; }

  // The user pressed a key, whichever it was.
  userInput() {
    this.#settle();
    if (this.#state === 'prompt') this.#userAtPrompt = true;
    this.#userAt = this.#now();
    this.#disturb('user-typed');
  }

  // An agent typed `text`, with the output at `position`.
  agentInput(position, text) {
    this.#settle();
    const lines = text.match(/[\r\n]/g)?.length ?? 0;
    if (lines === 0) return;
    const reason = this.#whyNot();
    // `readBy`: the record whose running command this is input to, when it is known.
    const record = { position, lines, at: this.#now(), reason, done: false, commands: [], disturbedBy: null, settleAt: null, readBy: reason === 'program-running' ? this.#active : null };
    this.#records.push(record);
    if (this.#records.length > RECORDS_MAX) this.#records.shift();
    if (reason === null) {
      this.#end('other-input');
      this.#active = record;
    } else {
      this.#agentAt = this.#now();
      this.#disturb('other-input');
    }
  }

  // The latest agent input that pressed Enter, for `status`; null when there is none.
  latest() {
    return this.#records.at(-1) ?? null;
  }

  // The same of those at `position`. Input to a command that was itself typed there
  // stands for that command: only its record can give a result.
  recordAt(position) {
    const record = this.#records.findLast((r) => r.position === position) ?? null;
    return record?.readBy?.position === position ? record.readBy : record;
  }

  // What is known of a record now: `done`, else `untracked` (why there is no
  // answer) or null. `pending`: the answer can still come, whatever `untracked`
  // says for the moment. `commands`: the finished ones, as {exitCode, from, to}.
  // `checkAt`: when time alone may change this.
  status(record, { fullScreen = false } = {}) {
    this.#settle();
    const { done, commands } = record;
    if (done || record.reason !== null) return { done, untracked: record.reason, pending: false, commands, checkAt: Infinity };
    let reason = null;
    let due = Infinity;
    if (this.#state === 'starting') {
      reason = 'unsupported';
      due = this.#startedAt + FIRST_PROMPT_MS;
    } else if (this.#state === 'prompt') {
      reason = 'not-started';
      due = Math.max(record.at, this.#promptAt) + NOT_STARTED_MS;
    } else if (fullScreen) {
      reason = 'full-screen';
      due = -Infinity;
    }
    const untracked = this.#now() >= due ? reason : null;
    return { done, untracked, pending: true, commands, checkAt: untracked ? Infinity : Math.min(due, record.settleAt ?? Infinity) };
  }

  // Why input typed now cannot be tracked, or null.
  #whyNot() {
    const now = this.#now();
    const a = this.#active;
    if (this.#state === 'none') return 'unsupported';
    if (this.#state === 'running') return 'program-running';
    if (this.#state === 'starting') {
      if (this.#userAt > -Infinity) return 'user-typed';
      return a || this.#agentAt > -Infinity ? 'other-input' : null;
    }
    if (this.#more) return 'other-input';
    if (a && (a.commands.length > 0 || now - a.at < SETTLE_MS)) return 'other-input';
    if (this.#userUncertain && (this.#readyAt === null || now - this.#readyAt < SETTLE_MS)) return 'user-typed';
    if (now - this.#agentAt < SETTLE_MS) return 'other-input';
    return null;
  }

  #ran(position) {
    // Only at a prompt: a nested shell can inherit the start mark.
    if (this.#state !== 'prompt') return;
    this.#state = 'running';
    this.#runsFrom = position;
    this.#endPosition = null;
    this.#userAtPrompt = false;
    if (this.#active) this.#active.settleAt = null;
  }

  #prompted(status, more, position) {
    this.#onPrompt();
    const now = this.#now();
    const first = this.#state === 'starting';
    const ran = this.#state === 'running';
    const command = {
      exitCode: ran ? status : null,
      from: ran ? this.#runsFrom : this.#promptPosition,
      to: this.#endPosition ?? position,
    };
    this.#state = 'prompt';
    this.#promptPosition = position;
    this.#promptAt = now;
    this.#more = more;
    this.#readyAt = null;
    this.#endPosition = null;
    this.#userAtPrompt = false;
    this.#userUncertain = now - this.#userAt < SETTLE_MS;
    this.#agentAt = -Infinity;
    if (ran) this.#onFinished(command);

    const a = this.#active;
    if (first || !a) return;
    a.commands.push(command);
    if (a.commands.length >= a.lines) this.#finish();
    else if (a.disturbedBy) this.#end(a.disturbedBy);
    else a.settleAt = more ? null : now + SPLIT_GRACE_MS;
  }

  // Input that is not the active record's came. A command already running is
  // still the record's; anything after it may not be.
  #disturb(by) {
    if (this.#state !== 'running') this.#end(by);
    else if (this.#active) this.#active.disturbedBy ??= by;
  }

  // No mark came in the grace period: the lines left were part of one command, or a program read them.
  #settle() {
    const at = this.#active?.settleAt ?? null;
    if (at !== null && this.#now() >= at) this.#finish();
  }

  #finish() {
    this.#active.done = true;
    this.#active = null;
  }

  #end(reason) {
    if (this.#active) this.#active.reason = reason;
    this.#active = null;
  }
}
