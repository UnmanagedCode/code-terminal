# Runs argv[3:] on a new pty of argv[1] columns and argv[2] rows, and copies
# between it and this process's stdin and stdout. Ends with the program's exit
# code (128+n for a signal); the program is killed when stdin ends.
import fcntl, os, pty, select, signal, struct, sys, termios

# At most this much input a turn, and never blocking: a program that echoes stops
# reading while its output waits, so output has to be copied all the while.
INPUT_BYTES = 4096

pid, fd = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', int(sys.argv[2]), int(sys.argv[1]), 0, 0))
    os.execvp(sys.argv[3], sys.argv[3:])
os.set_blocking(fd, False)
typed = bytearray()
while True:
    ready, writable, _ = select.select([0, fd], [fd] if typed else [], [])
    if fd in ready:
        try:
            data = os.read(fd, 65536)
        except BlockingIOError:
            continue
        except OSError:  # Linux reports the program's end this way.
            data = b''
        if not data:
            break
        os.write(1, data)
    if 0 in ready:
        data = os.read(0, 65536)
        if not data:
            os.kill(pid, signal.SIGKILL)
            break
        typed += data
    if writable:
        try:
            del typed[:os.write(fd, typed[:INPUT_BYTES])]
        except OSError:  # Full after all, or the program ended: the next turn tells.
            pass
status = os.waitpid(pid, 0)[1]
sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status))
