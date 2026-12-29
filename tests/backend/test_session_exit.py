"""Remote exit releases the PTY and capacity while its output is replayable."""
import base64
import json
import os
from unittest.mock import patch

from tests.backend._base import LiveServerCase, server


class TestSessionExit(LiveServerCase):
    CONFIG = {"connections": []}
    GLOBALS = {"CONNECT_SETTLE_TIME": 0, "MAX_SESSIONS_PER_IP": 0}
    CONNECT = {"host": "ignored.example", "username": "u", "password": "p"}

    def setUp(self):
        # Use the normal PTY, reader thread, registry and HTTP handlers.
        # The child waits for input before printing its last line and exiting.
        path = os.path.join(self.tmpdir, "ssh")
        with open(path, "w") as f:
            f.write("#!/bin/sh\nread line || exit 1\nprintf 'FINAL-OUTPUT-1234'\n")
        os.chmod(path, 0o700)
        for replacement in (patch.dict(os.environ, PATH=self.tmpdir),
                            patch.object(server, "sessions", {}),
                            patch.object(server, "_rate_limits", {})):
            replacement.start()
            self.addCleanup(replacement.stop)
        self.addCleanup(server._close_all_sessions)

    def start(self, background=False):
        result, status = self._post("/api/connect", dict(self.CONNECT, background=background))
        self.assertEqual(status, 200, result)
        return server.sessions[result["session_id"]]

    def finish(self, session):
        reply, status = self._post("/api/input", {"session_id": session.id, "data": "exit\r"})
        self.assertEqual(status, 200, reply)
        session._reader.join(5)
        self.assertFalse(session._reader.is_alive())
        self.assertFalse(session.alive)

    def test_sse_reconnect_delivers_tail_before_first_terminal_event(self):
        # EventSource reconnects with the original URL and the last event id.
        # A cached client may still make a destructive read without a cursor.
        for cursor in (2, 0, None):
            with self.subTest(cursor=cursor):
                # Cursor reads can purge the legacy drain buffer.
                session = self.start()
                self.finish(session)
                path = "/api/stream?session_id=" + session.id
                headers = {}
                if cursor is not None:
                    path += "&since=0"
                    headers["Last-Event-ID"] = str(cursor)
                status, raw = self._request_raw(path, headers=headers)
                self.assertEqual(status, 200, raw)
                expected = b"exit\r\nFINAL-OUTPUT-1234"[cursor:] + server.TERM_RESET
                received = b""
                ended = False
                for line in raw.splitlines():
                    if not line.startswith(b"data: "):
                        continue
                    payload = json.loads(line[6:])
                    received += base64.b64decode(payload.get("data") or "")
                    if payload.get("alive") is False or payload.get("auth_failed"):
                        self.assertEqual(received, expected, "browser closes on this event")
                        ended = True
                self.assertTrue(ended)
                self.assertEqual(received, expected, "no duplicated bytes after close")

    def test_exited_process_releases_pty(self):
        session = self.start()
        self.finish(session)
        self.assertEqual(session.master_fd, -1, "an ended shell still owns a PTY")

    def check_cap(self, background=False):
        session = self.start(background)
        denied, status = self._post("/api/connect", dict(self.CONNECT, background=background))
        self.assertEqual(status, 429, denied)
        self.finish(session)
        replacement = self.start(background)
        self.assertNotEqual(replacement.id, session.id)
        result, status = self._get("/api/output?session_id=" + session.id + "&since=0")
        self.assertEqual(status, 200, result)
        self.assertIn(b"FINAL-OUTPUT-1234", base64.b64decode(result["data"]))
        self.assertFalse(result["alive"])

    @patch.object(server, "MAX_SESSIONS", 1)
    def test_exit_frees_foreground_slot_without_losing_output(self):
        self.check_cap()

    @patch.object(server, "MAX_BG_SESSIONS", 1)
    def test_exit_frees_background_slot_without_losing_output(self):
        self.check_cap(background=True)

    @patch.object(server, "MAX_SESSIONS_PER_IP", 1)
    def test_exit_frees_ip_slot_without_losing_output(self):
        self.check_cap()
