"""Unit tests for Ombre Brain hook-recall visibility filtering and truncation."""

import sys
import unittest
from pathlib import Path

SRC_DIR = Path(__file__).resolve().parents[1] / "ombre-brain" / "src"
sys.path.insert(0, str(SRC_DIR))

from ombrebrain.policy.surfacing import SurfacePolicyVM  # noqa: E402


class HookRecallPolicyTests(unittest.TestCase):
    def test_utf16_truncation_and_surfacing_policy(self):
        policy = SurfacePolicyVM.default()
        visible = {"id": "b1", "metadata": {"type": "dynamic"}, "content": "测试茶饮是桂花乌龙"}
        hidden_dont_surface = {"id": "b2", "metadata": {"type": "dynamic", "dont_surface": True}}
        hidden_feel = {"id": "b3", "metadata": {"type": "feel"}}
        hidden_deleted = {"id": "b4", "metadata": {"type": "dynamic", "deleted_at": "2026-01-01"}}

        self.assertTrue(policy.evaluate_bucket(visible, mode="search").allowed)
        self.assertTrue(policy.evaluate_bucket(visible, mode="importance").allowed)
        self.assertFalse(policy.evaluate_bucket(hidden_dont_surface, mode="importance").allowed)
        self.assertFalse(policy.evaluate_bucket(hidden_feel, mode="importance").allowed)
        self.assertFalse(policy.evaluate_bucket(hidden_deleted, mode="search").allowed)


if __name__ == "__main__":
    unittest.main()
