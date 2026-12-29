"""Keep a nested fixture from outliving the process which owns its guard."""
import ctypes
import os
import signal
import sys


def main():
    expected_parent = int(sys.argv[1])
    libc = ctypes.CDLL(None, use_errno=True)
    # Linux PR_SET_PDEATHSIG survives exec, so it guards the real Deno probe.
    if libc.prctl(1, signal.SIGKILL, 0, 0, 0) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))
    # Cover a parent which died between spawn and installing the hook.
    if os.getppid() != expected_parent:
        os.kill(os.getpid(), signal.SIGKILL)
    os.execv(sys.argv[2], sys.argv[2:])


if __name__ == "__main__":
    main()
