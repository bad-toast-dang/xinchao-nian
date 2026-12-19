"""Unit tests for Ombre Brain hold local metadata and conditional snippet updates."""

import asyncio
import hashlib
import os
import sys
import tempfile
import unittest
from pathlib import Path

SRC_DIR = Path(__file__).resolve().parents[1] / "ombre-brain" / "src"
sys.path.insert(0, str(SRC_DIR))

from tools.hold.metadata import resolve_hold_metadata, use_local_metadata  # noqa: E402


class _FakeDehydrator:
    def __init__(self):
        self.calls = 0

    def _default_analysis(self):
        return {
            "domain": ["未分类"],
            "valence": 0.5,
            "arousal": 0.3,
            "tags": [],
            "suggested_name": "",
        }

    async def analyze(self, content: str):
        self.calls += 1
        return {
            "domain": ["生活"],
            "valence": 0.8,
            "arousal": 0.4,
            "tags": ["remote"],
            "suggested_name": "remote-name",
        }


class HoldMetadataTests(unittest.TestCase):
    def test_use_local_metadata_recognizes_aru_and_stackchan(self):
        self.assertTrue(use_local_metadata("aru-chat-hook"))
        self.assertTrue(use_local_metadata("stackchan"))
        self.assertTrue(use_local_metadata(" StackChan "))
        self.assertFalse(use_local_metadata("manual"))

    def test_resolve_hold_metadata_skips_remote_tagging_for_stackchan(self):
        dehydrator = _FakeDehydrator()
        analysis, used_local, fallback = asyncio.run(
            resolve_hold_metadata("测试书签是蓝色的", source="stackchan", dehydrator=dehydrator)
        )
        self.assertTrue(used_local)
        self.assertFalse(fallback)
        self.assertEqual(dehydrator.calls, 0)
        self.assertEqual(analysis["domain"], ["未分类"])

        remote_analysis, used_local_manual, _ = asyncio.run(
            resolve_hold_metadata("普通手动记忆", source="", dehydrator=dehydrator)
        )
        self.assertFalse(used_local_manual)
        self.assertEqual(dehydrator.calls, 1)
        self.assertEqual(remote_analysis["domain"], ["生活"])

    def test_conditional_snippet_update_preserves_siblings_and_detects_conflict(self):
        try:
            from bucket_manager import BucketManager  # noqa: E402
        except ModuleNotFoundError as exc:
            self.skipTest(f"Ombre Brain runtime dependency missing: {exc}")

        with tempfile.TemporaryDirectory() as tmp:
            cfg = {"buckets_dir": tmp, "matching": {"fuzzy_threshold": 30}}
            bm = BucketManager(cfg)

            async def _exercise():
                bid = await bm.create(
                    content="第一条：测试茶饮是桂花乌龙。\n第二条：测试书签是蓝色的。",
                    tags=["测试"],
                    importance=6,
                    domain=["个人"],
                    source_tool="hold",
                )
                bucket = await bm.get(bid)
                digest = bm.content_digest(bucket["content"])
                res = await bm.update_snippet(
                    bid,
                    expected_digest=digest,
                    old_snippet="测试书签是蓝色的",
                    new_snippet="测试书签是绿色的",
                    version_summary="更正书签颜色",
                )
                self.assertTrue(res["ok"])
                updated = await bm.get(bid)
                self.assertIn("第一条：测试茶饮是桂花乌龙。", updated["content"])
                self.assertIn("测试书签是绿色的", updated["content"])

                # Stale digest must return conflict.
                conflict = await bm.update_snippet(
                    bid,
                    expected_digest=digest,
                    old_snippet="测试茶饮是桂花乌龙",
                    new_snippet="测试茶饮是茉莉绿茶",
                )
                self.assertFalse(conflict["ok"])
                self.assertTrue(conflict["conflict"])

                # Pinned buckets must be rejected.
                pinned_id = await bm.create(
                    content="核心准则不可语音改写",
                    pinned=True,
                    domain=["准则"],
                )
                pinned = await bm.get(pinned_id)
                rejected = await bm.update_snippet(
                    pinned_id,
                    expected_digest=hashlib.sha256(pinned["content"].encode("utf-8")).hexdigest(),
                    old_snippet="核心准则不可语音改写",
                    new_snippet="改写",
                )
                self.assertFalse(rejected["ok"])
                self.assertEqual(rejected["error"], "pinned_or_protected")

            asyncio.run(_exercise())


if __name__ == "__main__":
    unittest.main()
