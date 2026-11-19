"""Wire-level completion distinguishes clean EOF, remote failure and truncation."""
import os
import struct
import unittest
from unittest.mock import MagicMock, patch
from urllib.request import urlopen
import uuid
import zlib

from tests.backend._base import LiveServerCase
import server


class TestVerifiedDownload(LiveServerCase):
    def response(self, size, payload, code, limit=1024):
        sid = str(uuid.uuid4())
        r, w = os.pipe()
        with os.fdopen(w, 'wb') as f:
            f.write(b'OK\t%d\n' % size + payload)
        with os.fdopen(r, 'rb') as stream:
            proc = MagicMock(stdout=stream, returncode=code)
            proc.wait.return_value = code
            session = MagicMock()
            session.download_file.return_value = proc, None
            with patch.dict(server.sessions, {sid: session}), \
                 patch.object(server, 'MAX_DOWNLOAD_SIZE', limit), \
                 urlopen(self._url('session_id=' + sid), timeout=3) as resp:
                return resp.headers.get_content_type(), resp.read()

    def _url(self, query):
        return 'http://127.0.0.1:%d/api/download?path=/sample&verified=1&%s' % (self.port, query)

    @staticmethod
    def trailer(payload):
        return struct.pack('>IQI', 0, len(payload), zlib.crc32(payload))

    def test_success_has_exact_payload_size_crc_and_end(self):
        for payload in [b'', b'\0abc\xff']:
            with self.subTest(payload=payload):
                mime, data = self.response(-1, payload, 0)
                self.assertEqual(mime, 'application/vnd.websh.download')
                # Multiple frames can carry one file. Reconstruct it independently.
                at = 0
                out = bytearray()
                while data[at:at + 4] != b'\0' * 4:
                    length, = struct.unpack_from('>I', data, at)
                    out.extend(data[at + 4:at + 4 + length])
                    at += 4 + length
                self.assertEqual(out, payload)
                self.assertEqual(data[at:], self.trailer(payload))

    def test_no_complete_download_after_failure(self):
        for size, data, rc, limit in [(-1, b'prefix', 1, 100), (22, b'prefix', 0, 100),
                                      (-1, b'prefix', 0, 4)]:
            with self.subTest(size=size, rc=rc, limit=limit):
                mime, wire = self.response(size, data, rc, limit)
                self.assertEqual(mime, 'application/vnd.websh.download')
                self.assertFalse(wire.endswith(self.trailer(data)))
                self.assertFalse(wire.endswith(self.trailer(b'')))
