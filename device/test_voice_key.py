import importlib.util
import os
import time
import unittest
from pathlib import Path
from unittest.mock import patch

helper = Path(__file__).parent / "rootfs/usr/lib/pocket-rgds/voice-key.py"
spec = importlib.util.spec_from_file_location("voice_key", helper)
key = importlib.util.module_from_spec(spec)
spec.loader.exec_module(key)


class VoiceKeyTest(unittest.TestCase):
    def setUp(self):
        self.actions = []
        self.unlocked = True

        def shell(*args):
            if args == ("lock", "status"):
                return "unlocked" if self.unlocked else "locked"
            self.actions.append(args)
            return "ok"

        def voice(action, press):
            self.actions.append((action, press))
            return True

        self.enterContext(patch.object(key, "shell", shell))
        self.enterContext(patch.object(key, "voice", voice))
        self.menu = key.MenuKey()

    def test_hold_and_repeat(self):
        self.menu.key(1, 1)
        self.menu.key(2, 1.4)
        self.menu.key(0, 2)
        press = self.actions[0][1]
        self.assertEqual(self.actions, [("start", press), ("stop", press)])

    def test_short_press_expires_only_once(self):
        self.menu.key(1, 1)
        self.menu.key(0, 1.05)
        self.menu.expire(1.2)
        self.assertEqual(len(self.actions), 1)
        self.menu.expire(1.5)
        self.menu.expire(2)
        self.assertEqual(self.actions, [("start", self.actions[0][1]), ("stop", self.actions[0][1])])

    def read_events(self, events):
        # All records are backlogged by a full second, as after a slow shell call.
        base = int(time.monotonic()) - 1
        reader, writer = os.pipe()
        with os.fdopen(reader, "rb", buffering=0) as dev:
            with os.fdopen(writer, "wb") as feed:
                for ms, kind, code, value in events:
                    feed.write(key.EVENT.pack(base, ms * 1000, kind, code, value))
            with self.assertRaisesRegex(OSError, "disconnected"):
                key.watch(dev)

    def test_queued_double_press_cancels_before_enter(self):
        self.read_events([(ms, 1, 312, value) for ms, value in [(0, 1), (40, 0), (140, 1), (200, 0)]])
        press = self.actions[0][1]
        self.assertEqual(self.actions, [("start", press), ("cancel", press), ("pocket.input", "key", "Enter")])

    def test_slow_double_press_and_device_loss(self):
        self.read_events([(ms, 1, 312, value) for ms, value in [(0, 1), (30, 0), (500, 1)]])
        first, second = self.actions[0][1], self.actions[2][1]
        self.assertNotEqual(first, second)
        self.assertEqual(self.actions, [("start", first), ("stop", first), ("start", second), ("cancel", second)])

    def test_lost_event_batch_discards_recording(self):
        self.read_events([(0, 1, 312, 1), (50, 0, 3, 0), (60, 1, 312, 1), (70, 0, 0, 0), (80, 1, 312, 0)])
        self.assertEqual(self.actions, [("start", self.actions[0][1]), ("cancel", self.actions[0][1])])

    def test_locked_double_press_does_nothing(self):
        self.unlocked = False
        for value, when in [(1, 1), (0, 1.05), (1, 1.15), (0, 1.2)]:
            self.menu.key(value, when)
        self.assertEqual(self.actions, [])


if __name__ == "__main__":
    unittest.main()
