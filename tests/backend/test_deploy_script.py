"""Exercise the release script against temporary local Git repositories."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from tests.backend._base import REPO_ROOT


class TestDeploymentRevisions(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.source = self.base / 'source'
        self.app = self.base / 'installed'
        self.state = self.base / 'state'
        self.commands = self.base / 'bin'
        for directory in (self.state, self.commands):
            directory.mkdir()
        self.git('init', '-qb', 'main', self.source)
        self.git('-C', self.source, 'config', 'user.email', 'test@localhost')
        self.git('-C', self.source, 'config', 'user.name', 'Release test')
        for name in ('index.html', 'websh.js', 'websh.service'):
            (self.source / name).write_text('revision A\n')
        self.git('-C', self.source, 'add', '.')
        self.git('-C', self.source, 'commit', '-qm', 'A')
        self.a = self.git('-C', self.source, 'rev-parse', 'HEAD')
        self.git('clone', '-q', self.source, self.app)
        (self.source / 'index.html').write_text('revision B\n')
        self.git('-C', self.source, 'commit', '-qam', 'B')
        self.b = self.git('-C', self.source, 'rev-parse', 'HEAD')
        # Unit installation, service, journal and HTTP checks are isolated.
        # Git, file comparisons/checksums and the deployed text are real.
        for name, body in {
                'id': 'echo 0', 'sudo': 'shift 2; exec "$@"',
                'systemctl': '[ "$1" != is-active ] || echo active',
                'journalctl': 'exit 0', 'sleep': 'exit 0',
                'diff': 'exit 0', 'cp': 'exit 99',
                'curl': 'for arg do url="$arg"; done\n'
                        'case "$url" in */websh.js) cat "$WEBSH_APP_DIR/websh.js";; '
                        '*/api/ping) echo ok;; */) cat "$WEBSH_APP_DIR/index.html";; esac'
        }.items():
            command = self.commands / name
            command.write_text('#!/bin/sh\n' + body + '\n')
            command.chmod(0o755)

    @staticmethod
    def git(*args):
        return subprocess.check_output(['git', *args], text=True).strip()

    def deploy(self, *args, success=True):
        env = dict(os.environ, WEBSH_APP_DIR=str(self.app),
                   WEBSH_STATE_DIR=str(self.state),
                   PATH=str(self.commands) + os.pathsep + os.environ['PATH'])
        result = subprocess.run(['bash', str(Path(REPO_ROOT) / 'scripts/deploy.sh'), *args],
                                env=env, capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)

    def test_unavailable_journal_fails_verification(self):
        (self.commands / 'journalctl').write_text('#!/bin/sh\nexit 23\n')
        self.deploy(success=False)

    def test_same_release_then_rollback(self):
        self.deploy()
        self.deploy()
        self.deploy('rollback')
        self.assertEqual(self.git('-C', self.app, 'rev-parse', 'HEAD'), self.a)

    def test_failed_fetch_retains_previous_release(self):
        self.deploy()
        self.git('-C', self.app, 'remote', 'set-url', 'origin', self.base / 'missing')
        self.deploy(success=False)
        self.deploy('rollback')
        self.assertEqual(self.git('-C', self.app, 'rev-parse', 'HEAD'), self.a)

    def test_candidate_ship_exact_local_commit(self):
        candidate = self.base / 'candidate'
        self.git('clone', '-q', self.source, candidate)
        self.git('-C', candidate, 'config', 'user.email', 'test@localhost')
        self.git('-C', candidate, 'config', 'user.name', 'Release test')
        (candidate / 'index.html').write_text('candidate-only content')
        self.git('-C', candidate, 'commit', '-qam', 'C')
        sha = self.git('-C', candidate, 'rev-parse', 'HEAD')
        self.deploy('candidate', sha, str(candidate))
        self.assertEqual(self.git('-C', self.app, 'rev-parse', 'HEAD'), sha)
        self.assertEqual(self.git('-C', self.source, 'rev-parse', 'HEAD'), self.b)
        self.deploy('candidate', sha)
        self.deploy('rollback')
        self.assertEqual(self.git('-C', self.app, 'rev-parse', 'HEAD'), self.a)

    def test_candidate_rejects_moving_reference(self):
        self.deploy('candidate', 'main', str(self.source), success=False)
        self.assertEqual(self.git('-C', self.app, 'rev-parse', 'HEAD'), self.a)
