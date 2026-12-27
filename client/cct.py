#!/usr/bin/env python3
"""Work in the shells of code-conductor's code-terminal plugin from an ordinary terminal.

One file, Python 3.9 or later on Linux or macOS, standard library only.
"""
import argparse
import base64
import fcntl
import http.client
import json
import os
import re
import select
import signal
import socket
import struct
import sys
import termios
import time
import tty
from urllib.parse import quote, urlsplit

DEFAULT_ENDPOINT = 'http://127.0.0.1:8787'
ANSWER_TIMEOUT_S = 10
OPEN_TIMEOUT_S = 120
FAILED = 255
# How long a detach key waits for a second one, and the start of a report for its rest.
DETACH_WAIT_S = 0.5
REPORT_WAIT_S = 0.05
# How long a detach waits for a server that takes nothing more.
LEAVE_WAIT_S = 2
# How often it tries to send: `select` calls a socket writable only once much of its buffer is free.
SEND_RETRY_S = 0.05
# Unsent input past which more is dropped, with a bell. The terminal is always read: the detach key may be next.
OUTBOX_LIMIT_BYTES = 16 * 1024 * 1024
CHUNK_BYTES = 64 * 1024
ENDING_SIGNALS = (signal.SIGTERM, signal.SIGHUP, signal.SIGINT, signal.SIGQUIT)
ADDRESS_HELP = 'where code-conductor answers (default: $CCT_ENDPOINT, else %s)' % DEFAULT_ENDPOINT
NOT_CC = 'is not code-conductor with the code-terminal plugin'

# WebSocket opcodes (RFC 6455).
TEXT, BINARY, CLOSE, PING, PONG = 1, 2, 8, 9, 10
CLOSE_NORMAL = struct.pack('!H', 1000)
CLOSED_BY_USER = 4001  # CLOSE_KILLED in lib/session.js


class Failure(Exception):
    """Ends the command with a message that follows the endpoint."""


class Interrupted(Exception):
    """One of ENDING_SIGNALS came."""


def unreachable(error):
    return Failure('cannot reach: %s (--endpoint or CCT_ENDPOINT sets the address)' % error)


class Endpoint:
    """cc's address, and every connection to the plugin behind it."""

    def __init__(self, url):
        self.url = url
        try:
            parts = urlsplit(url)
            port = 80 if parts.port is None else parts.port
        except ValueError as e:
            raise Failure(str(e))
        if parts.scheme != 'http' or not parts.hostname:
            raise Failure('is not an http:// address')
        if parts.username is not None or parts.query or parts.fragment or '/plugins/' in parts.path:
            raise Failure("the endpoint is cc's base address, such as %s" % DEFAULT_ENDPOINT)
        if port == 0 or not parts.path.isascii():
            raise Failure('has port 0' if port == 0 else 'has a path that is not ASCII')
        self.address = (parts.hostname, port)
        # The plugin's request guard wants the pair a browser would send for this address.
        name = '[%s]' % parts.hostname if ':' in parts.hostname else parts.hostname
        host = name if port == 80 else '%s:%d' % (name, port)
        self.headers = {'Host': host, 'Origin': 'http://' + host}
        self.base = parts.path.rstrip('/') + '/plugins/code-terminal/'

    def connect(self, timeout):
        try:
            return socket.create_connection(self.address, timeout)
        except (OSError, UnicodeError) as e:
            raise unreachable(e)

    def request(self, method, path, body=None, key=None, timeout=None):
        """The value of `key` in the answer; without a key, the answer has to be empty."""
        connection = http.client.HTTPConnection(*self.address)
        connection.sock = self.connect(timeout or ANSWER_TIMEOUT_S)
        headers = dict(self.headers, **{} if method == 'GET' else {'Content-Type': 'application/json'})
        try:
            connection.request(method, self.base + path, None if body is None else json.dumps(body), headers)
            response = connection.getresponse()
            text = response.read()
        except OSError as e:
            raise unreachable(e)
        except http.client.HTTPException:
            raise Failure(NOT_CC)
        finally:
            connection.close()
        if key is None and response.status == 204:
            return None
        try:
            answer = json.loads(text)
        except ValueError:
            raise Failure(NOT_CC)
        if isinstance(answer, dict):
            if response.status < 300 and key in answer:
                return answer[key]
            if response.status >= 400 and 'error' in answer:
                raise Failure(str(answer['error']))
        raise Failure(NOT_CC)

    def websocket(self, path):
        sock = self.connect(ANSWER_TIMEOUT_S)
        headers = dict(self.headers, **{
            'Connection': 'Upgrade', 'Upgrade': 'websocket', 'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Key': base64.b64encode(os.urandom(16)).decode(),
        })
        lines = ['GET %s%s HTTP/1.1' % (self.base, path)] + ['%s: %s' % header for header in headers.items()]
        try:
            sock.sendall(('\r\n'.join(lines) + '\r\n\r\n').encode())
            head = b''
            while b'\r\n\r\n' not in head:
                data = sock.recv(CHUNK_BYTES)
                if not data:
                    break
                head += data
        except OSError as e:
            raise unreachable(e)
        head, _, received = head.partition(b'\r\n\r\n')
        status = head.partition(b'\r\n')[0].decode('latin-1')
        if not status.startswith('HTTP/1.1 101'):
            raise Failure('refused to attach: %s' % (status or 'no answer'))
        return Socket(sock, received)


class Socket:
    """The frames of an open WebSocket; never blocks."""

    def __init__(self, sock, received):
        sock.setblocking(False)
        self.sock = sock
        self.inbox = bytearray(received)
        self.outbox = bytearray()
        self.closing = False
        self.kind = None
        self.fragments = b''

    def send(self, opcode, payload):
        if self.closing:
            return
        self.closing = opcode == CLOSE
        size = len(payload)
        if size < 126:
            length = struct.pack('!B', 0x80 | size)
        elif size < 1 << 16:
            length = struct.pack('!BH', 0x80 | 126, size)
        else:
            length = struct.pack('!BQ', 0x80 | 127, size)
        mask = os.urandom(4)
        whole_mask = (mask * (size // 4 + 1))[:size]
        masked = int.from_bytes(payload, 'big') ^ int.from_bytes(whole_mask, 'big')
        self.outbox += bytes([0x80 | opcode]) + length + mask + masked.to_bytes(size, 'big')

    def flush(self):
        try:
            if self.outbox:
                del self.outbox[:self.sock.send(self.outbox)]
        except BlockingIOError:
            pass
        except OSError as e:
            raise Failure('lost the connection: %s' % e)

    def receive(self):
        try:
            data = self.sock.recv(CHUNK_BYTES)
        except BlockingIOError:
            return
        except OSError as e:
            raise Failure('lost the connection: %s' % e)
        if not data:
            raise Failure('lost the connection')
        self.inbox += data

    def messages(self):
        """Each whole message received, as (opcode, payload)."""
        while len(self.inbox) >= 2:
            size, start = self.inbox[1] & 0x7f, 2
            if size >= 126:
                start = 4 if size == 126 else 10
                size = int.from_bytes(self.inbox[2:start], 'big')
            if len(self.inbox) < start + size:
                return
            final, opcode = self.inbox[0] & 0x80, self.inbox[0] & 0x0f
            payload = bytes(self.inbox[start:start + size])
            del self.inbox[:start + size]
            if opcode == PING:
                self.send(PONG, payload)
            elif opcode == CLOSE:
                yield opcode, payload
            elif opcode != PONG:
                self.kind = opcode or self.kind
                self.fragments += payload
                if final:
                    whole, self.fragments = self.fragments, b''
                    yield self.kind, whole

    def finish(self):
        """Sends what waits, unless the server stops taking it; returns whether it read everything.

        Its answer to a Close proves that it read all before. Without that wait, exiting with output
        unread resets the connection, and the server's side then drops input it has not read yet.
        """
        self.send(CLOSE, CLOSE_NORMAL)
        until = time.monotonic() + LEAVE_WAIT_S
        try:
            while time.monotonic() < until:
                for opcode, payload in self.messages():
                    if opcode == CLOSE:  # Its answer repeats the code; one of its own proves nothing.
                        return payload[:2] == CLOSE_NORMAL
                unsent = len(self.outbox)
                self.flush()
                if len(self.outbox) < unsent:
                    until = time.monotonic() + LEAVE_WAIT_S
                ready, _, _ = select.select([self.sock], [self.sock] if self.outbox else [], [], SEND_RETRY_S)
                if ready:
                    self.receive()
        except Failure:
            pass
        return False


C1 = re.compile(rb'\xc2([\x80-\x9f])')
SEQUENCE = re.compile(
    rb'\x1b\[(?P<head>[^\x40-\x7e\x18\x1a\x1b]*)(?P<final>[\x40-\x7e])'
    rb'|\x1b\](?P<osc>[^\x07\x18\x1a\x1b]*)(?:\x07|(?=\x1b))'
    rb'|\x1b[PX^_][^\x18\x1a\x1b]*(?=\x1b)'  # DCS, SOS, PM, APC
    rb'|\x1b(?P<esc>[ -/]+[0-~]|[0-OQ-WYZ\\`-~])')
UNFINISHED = re.compile(
    rb'\x1b(?:\[[^\x40-\x7e\x18\x1a\x1b]*|\][^\x07\x18\x1a\x1b]*|[PX^_][^\x18\x1a\x1b]*|[ -/]*)')
CONTROLS = re.compile(rb'[\x00-\x1f\x7f]')
CSI_HEAD = re.compile(rb'([<-?]?)([0-9:;]*)([ -/]*)')

# What passes: the sequences xterm.js handles, minus those that ask something.
# CSI as prefix, intermediates and final byte.
CSI = set('''@ A B C D E F G H I J K L M P S T X Z ` a b d e f g m r s u ?J ?K !p "q '} '~'''.split()) | {' @', ' A', ' q'}
MODES = {
    '': {'4', '20'},
    '?': {'1', '6', '7', '9', '12', '25', '45', '47', '66', '1000', '1002', '1003', '1004', '1006',
          '1016', '1047', '1048', '1049', '2004', '2026'},
}
ALTERNATE_SCREEN = {'47', '1047', '1049'}  # Only 1049 saves the cursor.
ESC = re.compile(rb'[78DEHM=>cno|}~]|#8|[()*+./-][0-~]')
OSC = {b'0', b'1', b'2', b'8', b'104', b'110', b'111', b'112'}
PALETTE, LAST_COLOUR = 4, 12  # OSC 4; OSC 10, 11 and 12 are the foreground, background and cursor.
COLOURS = {b'4', b'10', b'11', b'12'}
RESET_COLOUR = 100  # OSC 104, 110, 111 and 112 undo OSC 4, 10, 11 and 12.

ENTER = b'\x1b[22;0t'  # Saves the window title.
RESTORE = (
    b'\x1b[?1;45;9;1000;1002;1003;1004;1006;1016;2004;2026;12;66l\x1b[4;20l\x1b[?7;25h\x1b>'
    b'\x1b7\x1b[r\x1b8'  # Resetting the scroll region moves the cursor.
    b'\x1b[m\x0f\x1b(B\x1b[0 q\x1b]8;;\x07')
TO_BOTTOM = b'\x1b[?6l\x1b[999B'  # Leaving origin mode moves the cursor to the top.
LEAVE = b'\x1b[23;0t\r\n'


class Screen:
    """Filters output for the user's terminal, and knows how to undo what passed.

    The backend answers the queries of programs, so none may reach a terminal that would answer too.
    """

    def __init__(self):
        self.unfinished = b''
        self.alternate = None  # The mode that turned the alternate screen on.
        self.origin = False  # Whether origin mode was ever on: a restored cursor can bring it back.
        self.colours = set()  # The OSC numbers that reset the colours set.

    def feed(self, data):
        """What of `data` the terminal gets. The end of a message can cut a sequence; its start is kept."""
        data = C1.sub(lambda m: bytes([0x1b, m[1][0] - 0x40]), self.unfinished + data)
        self.unfinished = b''
        out, at = [], 0
        while True:
            start = data.find(b'\x1b', at)
            if start < 0:
                out.append(data[at:])
                break
            out.append(data[at:start])
            sequence = SEQUENCE.match(data, start)
            if sequence:
                out.append(self._passed(sequence))
                at = sequence.end()
                continue
            at = UNFINISHED.match(data, start).end()
            if at == len(data):
                self.unfinished = data[start:]
                break
        return b''.join(out).replace(b'\x05', b'')  # ENQ asks too.

    def _passed(self, sequence):
        if sequence['final']:
            return self._csi(sequence['head'], sequence['final'])
        if sequence['osc'] is not None:
            return self._osc(sequence['osc'])
        if not sequence['esc'] or not ESC.fullmatch(sequence['esc']):
            return b''
        if sequence['esc'] == b'c':
            self.alternate = None
        return sequence[0]

    def _csi(self, head, final):
        # Terminals obey a control character inside a sequence at once.
        controls = b''.join(CONTROLS.findall(head))
        parts = CSI_HEAD.fullmatch(CONTROLS.sub(b'', head))
        if not parts:
            return controls
        prefix, parameters, intermediates = parts.groups()
        if final in b'hl' and not intermediates:
            modes = [p for p in parameters.decode().split(';') if p in MODES.get(prefix.decode(), ())]
            if not modes:
                return controls
            switches = [m for m in modes if m in ALTERNATE_SCREEN]
            if switches:
                self.alternate = (self.alternate or switches[0]) if final == b'h' else None
            if prefix and '6' in modes:
                self.origin = True
            parameters = ';'.join(modes).encode()
        elif (prefix + intermediates + final).decode() not in CSI:
            return controls
        return controls + b'\x1b[' + prefix + parameters + intermediates + final

    def _osc(self, text):
        number, _, value = text.partition(b';')
        if number in COLOURS:
            if b'?' in value:
                return b''
            first = int(number)
            if first == PALETTE:
                self.colours.add(PALETTE + RESET_COLOUR)
            else:
                # Further values set the colours that follow; xterm.js knows none past the last.
                values = value.split(b';')[:LAST_COLOUR + 1 - first]
                self.colours.update(first + i + RESET_COLOUR for i in range(len(values)))
                text = number + b';' + b';'.join(values)
        elif number not in OSC:
            return b''
        return b'\x1b]' + text + b'\x07'

    def restore(self):
        """What brings the terminal back to its defaults, whatever passed."""
        colours = b''.join(b'\x1b]%d\x07' % number for number in sorted(self.colours))
        cursor_lost = self.origin or self.alternate in ('47', '1047')
        return ((b'\x1b[?%sl' % self.alternate.encode() if self.alternate else b'') + RESTORE
                + (TO_BOTTOM if cursor_lost else b'') + colours + LEAVE)


# Focus and mouse reports: what a terminal sends unasked that is not a key.
REPORT = re.compile(rb'(\x1b\[(?:[IO]|<[0-9;]*[Mm]|M[\s\S]{3}))')
REPORT_START = re.compile(rb'\x1b(?:\[(?:<[0-9;]*|M[\s\S]{0,2})?)?\Z')


class Keyboard:
    """Tells the user's keys from the terminal's reports, and finds the detach key."""

    def __init__(self, detach_key):
        self.detach_key = detach_key
        self.detached = False
        self.detach_at = None  # Set while one press waits for a second.
        self.held = None  # What may be the start of a report, and until when it waits for the rest.

    def feed(self, data):
        """What to send for `data`, as (bytes, whether they are keys)."""
        if self.held:
            data = self.held[0] + data
        start = REPORT_START.search(data)
        self.held = (data[start.start():], time.monotonic() + REPORT_WAIT_S) if start else None
        for i, part in enumerate(REPORT.split(data[:start.start()] if start else data)):
            if i % 2:
                yield part, False
            else:
                yield from self._keys(part)

    def expire(self):
        """The same for what was held and has waited long enough."""
        now = time.monotonic()
        if self.held and now >= self.held[1]:
            (data, _), self.held = self.held, None
            yield from self._keys(data)
        if self.detach_at and now >= self.detach_at:
            self.detached = True

    def timeout(self):
        """Seconds until `expire` has work, or None."""
        times = [t for t in (self.held and self.held[1], self.detach_at) if t]
        return max(0, min(times) - time.monotonic()) if times else None

    def _keys(self, data):
        if data and self.detach_at:
            self.detach_at = None
            data = self.detach_key + data
        while data and not self.detached:
            before, key, data = data.partition(self.detach_key)
            if before:
                yield before, True
            if key and not data:
                self.detach_at = time.monotonic() + DETACH_WAIT_S
            elif key and data.startswith(key):
                yield key, True
                data = data[1:]
            elif key:
                self.detached = True


def window():
    rows, cols = struct.unpack('HHHH', fcntl.ioctl(0, termios.TIOCGWINSZ, bytes(8)))[:2]
    return cols or 80, rows or 24


def write(data):
    while data:
        data = data[os.write(1, data):]


def interrupt(number, _frame):
    raise Interrupted(number)


def is_there(endpoint, shell):
    return any(row['id'] == shell for row in endpoint.request('GET', 'api/sessions', key='sessions'))


def require(endpoint, shell):
    if not is_there(endpoint, shell):
        raise Failure('no shell %s; cct ls lists them' % shell)


def dial(endpoint, shell, takeover=False):
    require(endpoint, shell)
    path = 'api/sessions/%s/io?cols=%d&rows=%d' % ((quote(shell, safe=''),) + window())
    return endpoint.websocket(path + ('&takeover=1' if takeover else ''))


def watch_size():
    """A descriptor that becomes readable when the terminal's size changes."""
    # A resize has to end `select`, which Python resumes after a signal handler.
    resized, wake = os.pipe()
    os.set_blocking(wake, False)
    signal.set_wakeup_fd(wake)
    signal.signal(signal.SIGWINCH, lambda *_: None)
    return resized


def attach(ws, shell, detach_key, resized):
    """Shows `shell` in this terminal until something ends that; returns (exit code, message)."""
    screen = Screen()
    saved = termios.tcgetattr(0)
    try:
        tty.setraw(0, termios.TCSADRAIN)
        write(ENTER)
        return relay(ws, screen, Keyboard(detach_key), resized, shell)
    finally:
        for number in ENDING_SIGNALS:
            signal.signal(number, signal.SIG_IGN)
        try:
            write(screen.restore())
        except OSError:
            pass  # The terminal is gone.
        try:
            termios.tcsetattr(0, termios.TCSAFLUSH, saved)
        except termios.error:
            pass


def relay(ws, screen, keyboard, resized, shell):
    state = None
    greeted = False
    while True:
        for opcode, payload in ws.messages():
            if opcode == BINARY:
                write(screen.feed(payload))
            elif opcode == CLOSE:
                if ws.closing:
                    return outcome(state, shell)
                if payload[:2] == struct.pack('!H', CLOSED_BY_USER):
                    raise Failure('shell %s was closed' % shell)
                raise Failure('lost the connection')
            else:
                message = json.loads(payload)
                if message['type'] == 'detached':
                    return 0, '[%s is now open in another window]' % shell
                if message['type'] == 'hello':
                    greeted = True
                    # Moves the user's own text into the scrollback: the snapshot expects an empty screen.
                    write(b'\n' * window()[1] + b'\x1b[H\x1b[J')
                state = message.get('state', state)
        # The server answers a Close only after everything it had to send, so its Close ends the last output.
        if greeted and state['kind'] != 'running':
            ws.send(CLOSE, CLOSE_NORMAL)
        ws.flush()
        if keyboard.detached:
            doubt = '' if ws.finish() else ' input typed last may not have arrived'
            return 0, '[detached from %s]%s' % (shell, doubt)
        ready, _, _ = select.select([ws.sock, resized, 0], [ws.sock] if ws.outbox else [], [], keyboard.timeout())
        if ws.sock in ready:
            ws.receive()
        if resized in ready:
            os.read(resized, CHUNK_BYTES)
            cols, rows = window()
            ws.send(TEXT, json.dumps({'type': 'resize', 'cols': cols, 'rows': rows}).encode())
        typed = []
        if 0 in ready:
            data = os.read(0, CHUNK_BYTES)
            if not data:
                raise Failure('the terminal was closed')
            typed += keyboard.feed(data)
        typed += keyboard.expire()
        for data, is_key in typed:
            if len(ws.outbox) > OUTBOX_LIMIT_BYTES:
                write(b'\x07')
                continue
            if is_key:
                ws.send(TEXT, b'{"type":"key"}')
            ws.send(BINARY, data)


def outcome(state, shell):
    if state['kind'] == 'failed':
        raise Failure('shell %s failed: %s' % (shell, state['error']))
    if state['kind'] != 'exited':
        raise Failure('shell %s ended' % shell)
    code = 128 + getattr(signal, state['signal'], 0) if state['signal'] else state['code']
    return FAILED if code is None else code, '[shell %s exited]' % shell


def detach_key(text):
    # Not ctrl-[: that is Escape, which starts every arrow key.
    if not re.fullmatch(r'ctrl-[a-z@\\\]^_]', text.lower()):
        raise argparse.ArgumentTypeError('%r is not ctrl- and one of a-z @ \\ ] ^ _' % text)
    return bytes([ord(text[-1].upper()) & 0x1f])


def print_shells(rows):
    table = [('ID', 'PROJECT', 'WORKTREE', 'STATE', 'AGENTS', 'TITLE')]
    table += [(r['id'], r['project'], r['worktree'] or '-', r['state']['kind'], r['access'], r['title']) for r in rows]
    widths = [max(map(len, column)) for column in zip(*table)]
    sys.stdout.reconfigure(errors='replace')  # A title cut to its longest can end in half a character.
    for row in table:
        print('  '.join(cell.ljust(width) for cell, width in zip(row, widths)).rstrip())


def parse_arguments():
    parser = argparse.ArgumentParser(prog='cct', description=__doc__.splitlines()[0],
                                     epilog='Every command takes --endpoint URL after its name: %s.' % ADDRESS_HELP)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument('--endpoint', metavar='URL', default=os.environ.get('CCT_ENDPOINT') or DEFAULT_ENDPOINT, help=ADDRESS_HELP)
    attaching = argparse.ArgumentParser(add_help=False)
    attaching.add_argument('--detach-key', metavar='KEY', type=detach_key, default='ctrl-]',
                           help='leaves the shell running; press it twice to send it (default: ctrl-])')
    commands = parser.add_subparsers(dest='command', required=True, metavar='COMMAND')
    commands.add_parser('ls', parents=[common], help='list the shells')
    add = commands.add_parser('attach', parents=[common, attaching], help='show a shell in this terminal, taking it from the window that has it')
    add.add_argument('shell')
    add = commands.add_parser('open', parents=[common, attaching], help='open a shell and attach to it')
    add.add_argument('project')
    add.add_argument('worktree', nargs='?', help='default: the main checkout')
    add = commands.add_parser('access', parents=[common], help='set what agents may do with a shell')
    add.add_argument('shell')
    add.add_argument('level', help='private, read or type')
    add = commands.add_parser('close', parents=[common], help='end a shell, without asking')
    add.add_argument('shell')
    arguments = parser.parse_args()
    if arguments.command in ('attach', 'open') and not (os.isatty(0) and os.isatty(1)):
        parser.error('%s needs a terminal on stdin and stdout' % arguments.command)
    return arguments


def run(arguments):
    """Returns (exit code, message)."""
    endpoint = Endpoint(arguments.endpoint)
    if arguments.command == 'ls':
        print_shells(endpoint.request('GET', 'api/sessions', key='sessions'))
    elif arguments.command == 'attach':
        resized = watch_size()
        return attach(dial(endpoint, arguments.shell, takeover=True), arguments.shell, arguments.detach_key, resized)
    elif arguments.command == 'open':
        resized = watch_size()
        cols, rows = window()
        body = {'project': arguments.project, 'worktree': arguments.worktree, 'cols': cols, 'rows': rows}
        shell = endpoint.request('POST', 'api/sessions', body, key='id', timeout=OPEN_TIMEOUT_S)
        try:
            ws = dial(endpoint, shell)
        except Failure as e:
            try:
                left = is_there(endpoint, shell)
            except Failure:
                left = True  # For all we know.
            raise Failure('%s (opened shell %s)' % (e, shell)) if left else e
        return attach(ws, shell, arguments.detach_key, resized)
    else:
        require(endpoint, arguments.shell)
        path = 'api/sessions/' + quote(arguments.shell, safe='')
        if arguments.command == 'access':
            endpoint.request('PUT', path + '/access', {'access': arguments.level}, key='access')
        else:
            endpoint.request('DELETE', path)
    return 0, None


def main():
    arguments = parse_arguments()
    for number in ENDING_SIGNALS:
        signal.signal(number, interrupt)
    try:
        code, message = run(arguments)
    except Failure as e:
        code, message = FAILED, 'cct: %s: %s' % (arguments.endpoint, e)
    except Interrupted as e:
        code, message = 128 + e.args[0], None
    if message:
        print(message, file=sys.stderr)
    return code


if __name__ == '__main__':
    sys.exit(main())
