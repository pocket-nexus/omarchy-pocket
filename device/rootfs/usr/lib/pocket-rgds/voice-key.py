#!/usr/bin/env python3
# The RG DS Plus's Menu button as voice input: pressing it starts recording
# from the deck's round microphone button and releasing stops and types the
# transcript; two quick presses cancel the recording and send Enter.
#
# The button is keyMenu, code 312 on ANBERNIC-rk3568-keys. The microphone
# button is the shell's (shell/src/deck/voice.ts): the script presses it
# through `omarchy-shell pocket.input tap`, at its centre from
# shell/src/deck/geometry.ts (ROUNDS.voice at 31, 270 in the body, shifted by
# STRIP_H 34 to the deck's 31, 304). A double press cancels the capture
# through omarchy-pocketd's bridge and sends Enter on the keyboard.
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

KEY_MENU = 312
EV_KEY = 1
KEY_RELEASE = 0
KEY_PRESS = 1
DEVICE = "ANBERNIC-rk3568-keys"

# ROUNDS.voice's centre in the lower panel's deck coords.
VOICE_X = "31"
VOICE_Y = "304"

LONG_HOLD = 0.35        # held at least this long -> stop immediately on release
DOUBLE_WINDOW = 0.35    # wait this long after a short press for a second press
SHELL_TIMEOUT = 3.0     # omarchy-shell's own IPC timeout is 2 s

_EVENT = struct.Struct("qqHHi")


def shell_env() -> dict:
    env = os.environ.copy()
    env.setdefault("OMARCHY_PATH", "/usr/share/omarchy")
    return env


def key_device():
    for event in sorted(glob.glob("/sys/class/input/event*")):
        try:
            with open(event + "/device/name", encoding="utf-8", errors="replace") as name:
                if name.read().strip() == DEVICE:
                    return "/dev/input/" + os.path.basename(event)
        except OSError:
            continue
    return None


def run_shell(*args) -> bool:
    try:
        result = subprocess.run(
            ["omarchy-shell", "pocket.input", *args],
            env=shell_env(),
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=SHELL_TIMEOUT,
        )
        return result.returncode == 0
    except (OSError, subprocess.TimeoutExpired) as error:
        print(f"omarchy-voice-key: omarchy-shell {args[0]} failed: {error}", file=sys.stderr)
        return False


def tap_voice() -> bool:
    """Tap the on-screen voice button (toggles start/stop)."""
    return run_shell("tap", VOICE_X, VOICE_Y)


def send_enter() -> bool:
    return run_shell("key", "Enter")


def bridge_call(method: str, timeout: float = 3.0):
    runtime = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
    path = os.path.join(runtime, "omarchy-pocket", "bridge.sock")
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        sock.connect(path)
        buf = b""
        request = json.dumps({"id": 1, "method": method}).encode() + b"\n"
        sock.sendall(request)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                chunk = sock.recv(4096)
            except socket.timeout:
                break
            if not chunk:
                break
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                if not line.strip():
                    continue
                try:
                    message = json.loads(line.decode())
                except (UnicodeDecodeError, json.JSONDecodeError):
                    continue
                if message.get("id") == 1:
                    return message.get("result")
    except OSError as error:
        print(f"omarchy-voice-key: bridge {method}: {error}", file=sys.stderr)
    finally:
        sock.close()
    return None


def cancel_voice() -> None:
    bridge_call("voiceCancel")


def stop_voice() -> None:
    """Stop the recording; if the shell cannot be reached, cancel it instead."""
    if not tap_voice():
        cancel_voice()


def main() -> int:
    path = key_device()
    if not path:
        print(f"omarchy-voice-key: no {DEVICE} input device", file=sys.stderr)
        return 1

    state = "idle"  # idle | recording | pending (released short press) | consumed

    def stop(signum, _frame):
        if state in ("recording", "pending"):
            cancel_voice()
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    print(
        f"omarchy-voice-key: listening on {path} for Menu key ({KEY_MENU}): "
        "hold to talk, double-press to send",
        file=sys.stderr,
    )

    press_at = 0.0
    deadline = 0.0
    with open(path, "rb", buffering=0) as dev:
        while True:
            if state == "pending" and time.monotonic() >= deadline:
                stop_voice()
                state = "idle"
            timeout = 1.0
            if state == "pending":
                timeout = max(0.0, deadline - time.monotonic())
            ready, _, _ = select.select([dev], [], [], timeout)
            if not ready:
                continue

            data = dev.read(_EVENT.size)
            if len(data) != _EVENT.size:
                continue
            _, _, ev_type, code, value = _EVENT.unpack(data)
            if ev_type != EV_KEY or code != KEY_MENU:
                continue

            if value == KEY_PRESS:
                if state == "idle":
                    if tap_voice():
                        state = "recording"
                        press_at = time.monotonic()
                elif state == "pending":
                    # Second quick press: cancel voice, send Enter.
                    cancel_voice()
                    send_enter()
                    state = "consumed"
                    deadline = 0.0
            elif value == KEY_RELEASE:
                if state == "recording":
                    if time.monotonic() - press_at >= LONG_HOLD:
                        stop_voice()
                        state = "idle"
                    else:
                        state = "pending"
                        deadline = time.monotonic() + DOUBLE_WINDOW
                elif state == "consumed":
                    state = "idle"


if __name__ == "__main__":
    raise SystemExit(main())
