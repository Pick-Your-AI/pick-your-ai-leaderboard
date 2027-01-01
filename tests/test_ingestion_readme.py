"""Guard the operator-facing acknowledgement guidance."""

import pathlib
import re
import unittest


class IngestionReadmeTests(unittest.TestCase):
    def test_redelivery_guidance_distinguishes_acceptance_and_duplicates(self):
        readme = (pathlib.Path(__file__).resolve().parents[1] / "packages/ingestion/README.md").read_text(
            encoding="utf-8"
        )
        text = re.sub(r"\s+", " ", readme)
        self.assertIn("HTTP 202 for the first durable receipt, including a retry after a failure", text)
        self.assertIn("HTTP 200 for a matching receipt already in that store", text)
        self.assertIn("Lifecycle duplicates acknowledge the earlier handling without reapplying suppression or changing access", text)
        self.assertIn("An allowlist change requires separate reconciliation", text)


if __name__ == "__main__":
    unittest.main()
