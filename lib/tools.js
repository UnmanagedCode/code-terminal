// The MCP tools agents reach shells through: who may do what, in a fixed order
// of checks, and each tool's complete JSON result (docs/agent-shells.md).
import { ACCESS_LEVELS, SCROLLBACK_LINES } from '../shared/terminal.js';
import { covers } from './callers.js';
import { KEY_HELP, keyBytes } from './keys.js';
import { Refusal } from './refusal.js';
import { validProjectName } from './shellLaunch.js';
import { shown } from './shellShown.js';
import { typeSteps } from './shellType.js';
import { REAL_CLOCK, waitForShell } from './shellWait.js';

const NAME_MAX_CHARS = 40;
const TEXT_MAX_CHARS = 32 * 1024;
const STEPS_MAX = 100;
const QUIET_MIN_MS = 100;
const QUIET_MAX_MS = 60_000;
const WAIT_DEFAULT_MS = 30_000;
// With the caller lookup's deadline this stays under the manifest's `mcp.timeoutMs`.
export const WAIT_MAX_MS = 100_000;
// An agent's shell until a browser attaches and resizes it.
const OPEN_SIZE = { cols: 120, rows: 40 };

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const invalid = (why) => new Refusal(400, 'INVALID_ARGUMENT', why);

function linkTo(s) {
  const q = new URLSearchParams({ project: s.project });
  if (s.worktree !== null) q.set('worktree', s.worktree);
  q.set('shell', s.id);
  return `http://cc.internal/#plugin/code-terminal/?${q}`;
}

// A refusal about one shell, which its `details` name.
const about = (s, code, why) => new Refusal(403, code, why, { shell: s.id, link: linkTo(s) });
const privateRefusal = (s) => about(s, 'SHELL_PRIVATE', `this shell is private: ask the user to raise its access at ${linkTo(s)}`);
// Also right when the user shared the shell again meanwhile.
const madePrivate = (s, more = '') => about(s, 'SHELL_PRIVATE', `the user made this shell private during the call: ask them before you go on at ${linkTo(s)}${more}`);

function stateOf({ kind, code, signal, error }) {
  // A failed terminal's code is cc's own word for the failure, not an exit code.
  const why = typeof code === 'string' && error !== undefined ? `${code}: ${error}` : error;
  return { kind, code: Number.isInteger(code) ? code : null, signal: signal ?? null, error: why ?? null };
}

// A private shell shows only that it exists.
function shellRow(s) {
  const open = s.access !== 'private';
  return {
    shell: s.id, number: s.ordinal, project: s.project, worktree: s.worktree, access: s.access, link: linkTo(s),
    openedBy: open ? s.openedBy : null,
    name: open ? s.name : null,
    title: open ? s.title : null,
    state: open ? stateOf(s.state) : null,
    userLine: open ? s.userTyping : null,
    position: open ? s.output.end : null,
  };
}

// `at` in the parsers below: where `args` stands in the call, as a prefix for the message.
function intArg(args, key, min, max, fallback, at = '') {
  const v = args[key];
  if (v === undefined) return fallback;
  if (!Number.isInteger(v) || v < min || v > max) throw invalid(`${at}${key} must be an integer in ${min}..${max}`);
  return v;
}

// An empty array is the same as none.
function stringsArg(args, key, at = '') {
  const v = args[key];
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((t) => typeof t !== 'string' || t === '')) throw invalid(`${at}${key} must be an array of non-empty strings`);
  return v;
}

// A position up to `end`, where the shell's output stands.
function sinceArg(args, end) {
  const v = args.since;
  if (v === undefined) return null;
  if (!Number.isInteger(v) || v < 0) throw invalid('since must be a position: a whole number, 0 or more');
  if (v > end) throw invalid(`since is past the end of this shell's output, which is at position ${end}`);
  return v;
}

// The record of the typed input whose commands to wait for, or null when none are asked for.
function commandArg({ command = false }, since, session) {
  if (typeof command !== 'boolean') throw invalid('command must be true or false');
  if (!command) return null;
  const typed = since === null ? null : session.commands.recordAt(since);
  if (!typed) throw invalid('command needs since: the since type_shell returned for the input that pressed Enter');
  return typed;
}

// One step: {text, keys, quietMs}, with `quietMs` null when omitted.
function parseStep(args, at = '') {
  const { text = '' } = args;
  const keys = stringsArg(args, 'keys', at);
  if (typeof text !== 'string') throw invalid(`${at}text must be a string`);
  if (text === '' && keys.length === 0) throw invalid(at ? `${at}text or ${at}keys is needed` : 'give text, keys or both, or steps');
  if (text.length > TEXT_MAX_CHARS) throw invalid(`${at}text is over ${TEXT_MAX_CHARS} characters: send it in parts`);
  if (/[^\P{Cc}\n\t]/u.test(text)) throw invalid(`${at}text may hold no control character except newline and tab: send control keys through keys`);
  // The name is not repeated: it may be typed text in the wrong argument.
  const bad = keys.findIndex((k) => keyBytes(k, false) === null);
  if (bad >= 0) throw invalid(`${at}keys[${bad}] is not a key name; the names are ${KEY_HELP}`);
  return { text: text.replaceAll('\n', '\r'), keys, quietMs: intArg(args, 'quietMs', QUIET_MIN_MS, QUIET_MAX_MS, null, at) };
}

const STEP_FIELDS = ['text', 'keys', 'quietMs'];

// The steps to type: those of `steps`, or the one the call itself is.
function parseSteps(args) {
  const { steps } = args;
  if (steps === undefined) return [parseStep(args)];
  if (STEP_FIELDS.some((k) => args[k] !== undefined)) throw invalid('give steps, or text, keys and quietMs, not both');
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > STEPS_MAX) throw invalid(`steps must be an array of 1-${STEPS_MAX} steps`);
  return steps.map((step, i) => {
    if (!isObject(step)) throw invalid(`steps[${i}] must be an object`);
    if (Object.keys(step).some((k) => !STEP_FIELDS.includes(k))) throw invalid(`steps[${i}] takes only ${STEP_FIELDS.join(', ')}`);
    return parseStep(step, `steps[${i}].`);
  });
}

function openTarget(caller, args) {
  const { project, worktree } = args;
  if (project !== undefined && !validProjectName(project)) throw invalid('project must be a project name');
  if (worktree !== undefined && !validProjectName(worktree)) throw invalid('worktree must be a worktree name');
  if (caller.conductor) {
    if (project === undefined) throw new Refusal(400, 'PROJECT_REQUIRED', 'name the project to open the shell in');
    return { project, worktree: worktree ?? null };
  }
  if ((project ?? caller.project) !== caller.project || (worktree ?? caller.worktree) !== caller.worktree) {
    throw new Refusal(403, 'OUT_OF_SCOPE', 'you can open shells only in the checkout you run in: omit project and worktree');
  }
  return { project: caller.project, worktree: caller.worktree };
}

function parseName({ name }) {
  if (typeof name !== 'string' || name.trim() === '' || [...name].length > NAME_MAX_CHARS || /\p{Cc}/u.test(name)) {
    throw invalid(`name must be 1-${NAME_MAX_CHARS} characters, with no control characters`);
  }
  return name;
}

// `clock` is the one the sessions' output is timed with.
export function createTools({ cc, manager, callers, clock = REAL_CLOCK }) {
  // The shell `args` names, when the caller may use it at level `need`.
  function reach(caller, args, need) {
    const s = manager.get(args.shell);
    if (!s || !covers(caller, s)) throw new Refusal(404, 'SHELL_UNKNOWN', 'no such shell within your reach: call list_shells');
    if (s.access === 'private') throw privateRefusal(s);
    if (ACCESS_LEVELS.indexOf(s.access) < ACCESS_LEVELS.indexOf(need)) {
      throw about(s, 'SHELL_READ_ONLY', `this shell is read-only for agents: ask the user to allow typing at ${linkTo(s)}`);
    }
    return s;
  }

  const tools = {
    list_shells: {
      planMode: true,
      args: [],
      run: (caller) => ({ shells: manager.all().filter((s) => covers(caller, s)).map(shellRow) }),
    },

    open_shell: {
      planMode: false,
      args: ['name', 'project', 'worktree'],
      async run(caller, args, { signal }) {
        const name = parseName(args);
        const { project, worktree } = openTarget(caller, args);
        // Read before opening, so a worktree recreated meanwhile is told apart. An unknown one is cc's to refuse.
        const rows = worktree === null ? [] : await cc.listWorktrees(project);
        const worktreeCreatedAt = rows.find((w) => w.worktreeName === worktree)?.createdAt ?? null;
        const s = await manager.create({ project, worktree, ...OPEN_SIZE, openedBy: 'agent', name, worktreeCreatedAt });
        if (signal?.aborted) {
          // Nobody will learn this shell's id.
          manager.kill(s.id);
          throw signal.reason;
        }
        return shellRow(s);
      },
    },

    read_shell: {
      planMode: true,
      args: ['shell', 'lines', 'since'],
      async run(caller, args) {
        const s = reach(caller, args, 'read');
        const lines = intArg(args, 'lines', 0, SCROLLBACK_LINES, undefined);
        const since = sinceArg(args, s.output.end);
        if (lines !== undefined && since !== null) throw invalid('give lines or since, not both');
        const { timesPrivate } = s;
        const shows = await shown(s, { from: since, view: since === null ? 'screen' : 'output', lines });
        if (s.timesPrivate !== timesPrivate) throw madePrivate(s);
        reach(caller, args, 'read');
        return { shell: s.id, link: linkTo(s), state: stateOf(s.state), title: s.title, ...shows };
      },
    },

    type_shell: {
      planMode: false,
      args: ['shell', 'text', 'keys', 'quietMs', 'steps', 'timeoutMs'],
      async run(caller, args, { signal }) {
        const steps = parseSteps(args);
        const timeoutMs = intArg(args, 'timeoutMs', 1, WAIT_MAX_MS, WAIT_DEFAULT_MS);
        const s = reach(caller, args, 'type');
        const result = await typeSteps({
          session: s, steps, timeoutMs, signal, clock,
          admit() {
            reach(caller, args, 'type');
            if (s.state.kind !== 'running') throw about(s, 'SHELL_NOT_RUNNING', 'this shell has ended: open a new one');
            if (s.userTyping) {
              throw about(s, 'USER_TYPING', `nothing was typed: the user has an unfinished line in this shell. Ask them to press Enter or Ctrl+C at ${linkTo(s)}, or use a shell of your own`);
            }
          },
          whenPrivate: (sent) => madePrivate(s, `. ${sent} of ${steps.length} steps were typed before that`),
          whenLowered: () => about(s, 'SHELL_READ_ONLY', `nothing was typed: the user lowered this shell's access during the call. Ask them before you type at ${linkTo(s)}`),
        });
        return { shell: s.id, link: linkTo(s), state: stateOf(s.state), title: s.title, ...result };
      },
    },

    wait_shell: {
      planMode: true,
      args: ['shell', 'text', 'command', 'quietMs', 'since', 'timeoutMs'],
      // The wait starts when the call comes in, before the caller lookup: output
      // printed during that is new to the caller. Used only once `run` found the call allowed.
      atCall(args) {
        const s = manager.get(args.shell);
        return s && { position: s.output.end, jumps: s.output.jumps, time: clock.now(), screen: s.flush(() => s.shownText()) };
      },
      async run(caller, args, { signal, atCall }) {
        const s = reach(caller, args, 'read');
        const texts = stringsArg(args, 'text');
        const quietMs = intArg(args, 'quietMs', QUIET_MIN_MS, QUIET_MAX_MS, null);
        const timeoutMs = intArg(args, 'timeoutMs', 1, WAIT_MAX_MS, WAIT_DEFAULT_MS);
        const since = sinceArg(args, s.output.end);
        const typed = commandArg(args, since, s);
        const from = since ?? atCall.position;
        const { timesPrivate } = s;
        const waited = await waitForShell({ session: s, texts, quietMs, timeoutMs, since: from, callPosition: atCall.position, calledAt: atCall.time, typed, signal, clock, whenPrivate: () => madePrivate(s) });
        const before = await atCall.screen;
        const shows = await shown(s, { from, jumps: since === null ? atCall.jumps : undefined });
        if (s.timesPrivate !== timesPrivate) throw madePrivate(s);
        return {
          shell: s.id, link: linkTo(s), state: stateOf(s.state), ...waited, alreadyOnScreen: texts.some((t) => before.includes(t)),
          ...shows, missed: waited.missed || shows.missed,
        };
      },
    },

    close_shell: {
      planMode: false,
      args: ['shell'],
      run(caller, args) {
        const s = reach(caller, args, 'type');
        if (s.openedBy !== 'agent') throw about(s, 'SHELL_USER_OPENED', `the user opened this shell: ask them to close it at ${linkTo(s)}`);
        manager.kill(s.id);
        return { shell: s.id, link: linkTo(s), closed: true };
      },
    },
  };

  return {
    names: Object.keys(tools),
    // Runs one tool for the cc session `sessionId`: its JSON result, or a thrown Refusal.
    async call(name, args, sessionId, { signal } = {}) {
      const tool = Object.hasOwn(tools, name) ? tools[name] : null;
      if (!tool) throw new Refusal(404, 'TOOL_UNKNOWN', 'no such tool');
      const atCall = isObject(args) ? tool.atCall?.(args) : undefined;
      const caller = await callers(sessionId);
      if (caller.planMode && !tool.planMode) {
        throw new Refusal(403, 'PLAN_MODE', `${name} does not run in plan mode: put the step in your plan. list_shells, read_shell and wait_shell work`);
      }
      if (!isObject(args)) throw invalid('arguments must be an object');
      if (Object.keys(args).some((k) => !tool.args.includes(k))) throw invalid(`${name} takes ${tool.args.length ? `only ${tool.args.join(', ')}` : 'no arguments'}`);
      if (tool.args.includes('shell') && typeof args.shell !== 'string') throw invalid('shell must be a shell id from list_shells or open_shell');
      return tool.run(caller, args, { signal, atCall });
    },
  };
}
