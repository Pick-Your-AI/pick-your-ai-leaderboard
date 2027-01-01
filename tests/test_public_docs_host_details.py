"""Guard that tracked Markdown docs omit literal origin host details."""

from pathlib import Path
import re
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[1]
ALLOWED_HOME_NAMES = frozenset({"runner"})
IPV4_PATTERN = re.compile(r"(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.]*\d)")
HOME_PATH_PATTERN = re.compile(r"/home/([A-Za-z0-9._-]+)")
VERSION_TOKEN_PREFIX = re.compile(
    r"(?:Chrome|Chromium|CriOS|Firefox|FxiOS|Safari|AppleWebKit|Version|Edg|EdgA|OPR|Mozilla)/$"
)


def is_publishable_ipv4(octets: tuple[int, int, int, int]) -> bool:
    """Return True for documentation, private, loopback, or link-local IPv4 ranges."""
    a, b, c, _ = octets
    if a in (0, 10, 127):
        return True
    if a == 169 and b == 254:
        return True
    if a == 172 and 16 <= b <= 31:
        return True
    if a == 192 and b == 168:
        return True
    if (a, b, c) in ((192, 0, 2), (198, 51, 100), (203, 0, 113)):
        return True
    return False


def find_host_details(text: str) -> list[str]:
    """Return redacted diagnostics for non-publishable IPv4 or /home/<name>/ paths."""
    problems: list[str] = []
    for line_no, line in enumerate(text.splitlines(), start=1):
        for match in IPV4_PATTERN.finditer(line):
            octets = (
                int(match.group(1)),
                int(match.group(2)),
                int(match.group(3)),
                int(match.group(4)),
            )
            if any(octet > 255 for octet in octets):
                continue
            # Ignore dotted version tokens directly following a known browser/version prefix (e.g. Chrome/156.0.0.0).
            at = match.start()
            if VERSION_TOKEN_PREFIX.search(line[:at]):
                continue
            if not is_publishable_ipv4(octets):
                problems.append(f"line {line_no}: non-publishable IPv4 address")
        for match in HOME_PATH_PATTERN.finditer(line):
            if match.group(1) not in ALLOWED_HOME_NAMES:
                problems.append(f"line {line_no}: hosting account path")
    return problems


def tracked_markdown_files(root: Path = ROOT) -> list[Path]:
    """List tracked .md and .mdx files in the repository."""
    raw = subprocess.check_output(["git", "ls-files", "-z"], cwd=root)
    paths: list[Path] = []
    for rel in raw.decode("utf-8").split("\0"):
        if not rel or not rel.lower().endswith((".md", ".mdx")):
            continue
        candidate = root / rel
        if candidate.is_file():
            paths.append(candidate)
    return sorted(paths)


class PublicDocsHostDetailsTests(unittest.TestCase):
    def test_reports_line_and_category_without_echoing_matched_host_details(self):
        ip_fixture = "origin `198.18.0.42` here"
        ip_problems = find_host_details(ip_fixture)
        self.assertEqual(ip_problems, ["line 1: non-publishable IPv4 address"])
        self.assertNotIn("198.18.0.42", "\n".join(ip_problems))
        self.assertEqual(
            find_host_details("see https://example.com/198.18.0.42/status"),
            ["line 1: non-publishable IPv4 address"],
        )

        path_fixture = "root `/home/synthetic_acct_99/public_html`"
        path_problems = find_host_details(path_fixture)
        self.assertEqual(path_problems, ["line 1: hosting account path"])
        self.assertNotIn("synthetic_acct_99", "\n".join(path_problems))

    def test_allows_rfc5737_private_placeholders_and_version_tokens(self):
        text = "\n".join(
            [
                "placeholder `192.0.2.1`, `198.51.100.7`, `203.0.113.9`, `<origin-ip>`",
                "private `10.0.0.1`, `172.16.0.1`, `192.168.1.1`, loopback `127.0.0.1`, any `0.0.0.0`",
                "docroot `/home/<cpanel-ssh-user>/public_html/leaderboard.pickyour.ai`, runner `/home/runner/work`",
                "rsync 3.1.3, version 1.2.3.4.5",
                "user agent `Mozilla/5.0 (Linux; Android 14) Chrome/156.0.0.0 Mobile Safari/537.36`",
            ]
        )
        self.assertEqual(find_host_details(text), [])

    def test_tracked_markdown_docs_omit_non_publishable_ipv4_and_home_paths(self):
        files = tracked_markdown_files(ROOT)
        self.assertIn(ROOT / "docs/DEPLOYMENT.md", files)
        problems = [
            f"{path.relative_to(ROOT).as_posix()} {problem}"
            for path in files
            for problem in find_host_details(path.read_text(encoding="utf-8"))
        ]
        self.assertEqual(problems, [])


if __name__ == "__main__":
    unittest.main()
