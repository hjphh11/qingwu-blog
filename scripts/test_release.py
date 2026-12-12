"""在临时目录模拟自建机的发布失败、重试和切换。"""
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import release


def build(root, version):
    for name in release.PAGES + ("_astro/" + version + ".js",):
        file = root / "client" / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(version)


def swap(a, b):
    if sys.platform.startswith("linux"):
        return native_exchange(a, b)
    # Windows 只模拟目录交换，Linux 才验证 renameat2。
    temp = Path("swap")
    a.rename(temp)
    b.rename(a)
    temp.rename(b)


native_exchange = release.exchange


class PublishTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(folder.name)
        Path("astro.config.mjs").write_text("QINGWU_STAGE")
        build(release.LIVE, "old")
        (release.LIVE / ".deployed").write_text("old")

    @patch.object(release, "exchange", swap)
    @patch.object(release, "git", return_value="new")
    @patch.object(release, "check_api")
    @patch.object(release.subprocess, "run")
    def test_retry(self, run, health, git):
        def simulate(args, **kwargs):
            if args[-1] == "build":
                self.assertEqual(kwargs["env"]["QINGWU_STAGE"], "1")
                self.assertEqual(Path("dist/client/index.html").read_text(), "old")
                build(release.STAGE, "new")

        run.side_effect = simulate
        health.side_effect = RuntimeError("offline")
        with self.assertRaises(RuntimeError):
            release.publish(True)
        self.assertEqual(Path("dist/.deployed").read_text(), "old")
        health.side_effect = None
        release.publish(True)
        self.assertEqual(Path("dist/.deployed").read_text(), "new")
        self.assertEqual(Path("dist/client/index.html").read_text(), "new")
        self.assertTrue(Path("dist/client/_astro/old.js").is_file())
        self.assertEqual(Path(".dist-prev/client/index.html").read_text(), "old")
        run.reset_mock()
        release.publish(True)
        run.assert_not_called()

    @patch.object(release, "git", return_value="new")
    @patch.object(release.subprocess, "run")
    def test_partial_build(self, run, git):
        with self.assertRaises(RuntimeError):
            release.publish(False)
        self.assertEqual(Path("dist/client/index.html").read_text(), "old")


if __name__ == "__main__":
    unittest.main()
