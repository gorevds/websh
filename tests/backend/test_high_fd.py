"""Readiness for descriptors above the traditional select() ceiling."""
import errno
import fcntl
import os
import resource
import unittest

from tests.backend._base import server


class TestHighDescriptor(unittest.TestCase):
    @unittest.skipIf(resource.getrlimit(resource.RLIMIT_NOFILE)[0] in range(1026),
                     'process descriptor limit too low')
    def test_transfer_read_and_write_ready(self):
        read_fd, write_fd = os.pipe()
        self.addCleanup(os.close, read_fd)
        self.addCleanup(os.close, write_fd)
        high_read = fcntl.fcntl(read_fd, fcntl.F_DUPFD, 1024)
        self.addCleanup(os.close, high_read)
        high_write = fcntl.fcntl(write_fd, fcntl.F_DUPFD, 1024)
        self.addCleanup(os.close, high_write)
        self.assertFalse(server._wait_fd(high_read, 0))
        self.assertTrue(server._wait_fd(high_write, 0, write=True))
        os.write(write_fd, b'x')
        self.assertTrue(server._wait_fd(high_read, 0.1))

    @unittest.skipIf(resource.getrlimit(resource.RLIMIT_NOFILE)[0] in range(1025),
                     'process descriptor limit too low')
    def test_reader_prompt_quiet_and_exit_drain(self):
        import threading
        from unittest.mock import patch

        for drain in (False, True):
            with self.subTest(drain=drain):
                read_fd, write_fd = os.pipe()
                high = fcntl.fcntl(read_fd, fcntl.F_DUPFD, 1024)
                os.close(read_fd)
                session = server.SSHSession.__new__(server.SSHSession)
                session.master_fd = high
                # The reader owns this descriptor. Only clean up if the
                # test fails before it can drain and release the pipe.
                self.addCleanup(lambda s=session: s.master_fd >= 0 and os.close(s.master_fd))
                with patch.object(server, 'PASSWORD_PROMPT_QUIET_SECONDS', 0):
                    self.assertFalse(session._more_output_soon())
                os.write(write_fd, b'fixture output')
                os.close(write_fd)
                session.alive = not drain
                session._lat_wait = False
                session._password = None
                session._password_sent = False
                session._exit_status = None
                session.auth_failed = False
                session.output_buf = b''
                session.buf_lock = threading.Lock()
                session._record = lambda *args: None
                session._signal = lambda: None
                session._poll_child_exit = lambda: True
                session._reap_child = lambda: None
                session._read_loop()
                self.assertIn(b'fixture output', session.output_buf)
                self.assertEqual(session.master_fd, -1)
                with self.assertRaises(OSError) as exc:
                    os.fstat(high)
                self.assertEqual(exc.exception.errno, errno.EBADF)
