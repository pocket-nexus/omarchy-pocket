#!/usr/bin/env python3
# Hold the RG DS Plus Menu button to dictate. A second quick press discards
# that recording and sends Enter to the shell's focused input.
import fcntl
import glob
import json
import os
import select
import signal
import socket
import struct
import subprocess
import sys
import time
import uuid

KEY_MENU = 312
DEVICE = "ANBERNIC-rk3568-keys"
LONG_HOLD = 0.35
DOUBLE_WINDOW = 0.35
EVENT = struct.Struct("llHHi")  # struct input_event on aarch64 Linux
EVIOCSCLOCKID = 0x400445A0  # _IOW('E', 0xa0, int), linux/input.h


def key_device():
    for event in sorted(glob.glob("/sys/class/input/event*")):
        try:
            with open(event + "/device/name", encoding="utf-8") as name:
                if name.read().strip() == DEVICE:
                    return "/dev/input/" + os.path.basename(event)
        except OSError:
            continue
    raise OSError(f"no {DEVICE} input device")


def shell(*args):
    env = os.environ.copy()
    env.setdefault("OMARCHY_PATH", "/usr/share/omarchy")
    try:
        return subprocess.check_output(
            ["omarchy-shell", *args], env=env, text=True, timeout=3
        ).strip()
    except (OSError, subprocess.SubprocessError) as error:
        print(f"omarchy-voice-key: {args}: {error}", file=sys.stderr)
        return None


def voice(action, press):
    runtime = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
    path = os.path.join(runtime, "omarchy-pocket", "bridge.sock")
    request = {"id": 1, "method": "voiceKey", "action": action, "press": press}
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            deadline = time.monotonic() + 3
            sock.settimeout(3)
            sock.connect(path)
            sock.sendall(json.dumps(request).encode() + b"\n")
            with sock.makefile("rb") as stream:
                while (remaining := deadline - time.monotonic()) > 0:
                    sock.settimeout(remaining)
                    line = stream.readline()
                    if not line:
                        break
                    message = json.loads(line)
                    if message.get("id") == 1:
                        if message.get("ok"):
                            return True
                        raise ValueError(message.get("error", "request failed"))
        raise OSError("bridge closed or timed out")
    except (OSError, ValueError) as error:
        print(f"omarchy-voice-key: {action}: {error}", file=sys.stderr)
        return False


class MenuKey:
    def __init__(self):
        self.press = None
        self.pressed_at = None
        self.deadline = None

    def cancel(self):
        cancelled = self.press is None or voice("cancel", self.press)
        self.press = self.pressed_at = self.deadline = None
        return cancelled

    def finish(self):
        if self.press is not None:
            if shell("lock", "status") != "unlocked" or not voice("stop", self.press):
                voice("cancel", self.press)
        self.press = self.pressed_at = self.deadline = None

    def expire(self, now):
        if self.deadline is not None and now >= self.deadline:
            self.finish()

    def key(self, value, when):
        if value == 1 and self.deadline is not None:
            if self.cancel() and shell("lock", "status") == "unlocked":
                shell("pocket.input", "key", "Enter")
        elif value == 1 and self.pressed_at is None:
            self.pressed_at = when
            if shell("lock", "status") == "unlocked":
                self.press = uuid.uuid4().hex
                voice("start", self.press)
        elif value == 0 and self.pressed_at is not None:
            if when - self.pressed_at >= LONG_HOLD:
                self.finish()
            else:
                self.deadline = when + DOUBLE_WINDOW
                self.pressed_at = None


def watch(dev):
    menu = MenuKey()
    dropped = False
    try:
        while True:
            timeout = None if menu.deadline is None else max(0, menu.deadline - time.monotonic())
            ready, _, _ = select.select([dev], [], [], timeout)
            if not ready:
                menu.expire(time.monotonic())
                continue
            data = dev.read(EVENT.size)
            if len(data) != EVENT.size:
                raise OSError("input device disconnected")
            sec, usec, kind, code, value = EVENT.unpack(data)
            when = sec + usec / 1_000_000
            if kind == 0 and code == 3:  # SYN_DROPPED: the release may have been lost
                menu.cancel()
                dropped = True
                continue
            if dropped:
                if kind == 0 and code == 0:  # SYN_REPORT ends the lost batch
                    dropped = False
                continue
            # Classify queued input by when it happened, even after a slow IPC call.
            menu.expire(when)
            if kind == 1 and code == KEY_MENU:
                menu.key(value, when)
    finally:
        menu.cancel()


def main():
    def stop(_signal, _frame):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        path = key_device()
        with open(path, "rb", buffering=0) as dev:
            fcntl.ioctl(dev, EVIOCSCLOCKID, struct.pack("i", time.CLOCK_MONOTONIC))
            print(f"omarchy-voice-key: listening on {path} for Menu ({KEY_MENU})", file=sys.stderr)
            watch(dev)
    except OSError as error:
        print(f"omarchy-voice-key: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
