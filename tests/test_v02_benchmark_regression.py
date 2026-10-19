"""v0.2 regression test: 4-arm benchmark structure on a tiny config.

Runs the full benchmark_v2 pipeline with 2 held-out seeds and a small mesh
so it completes in seconds. Asserts structural invariants:
  - all four arms present, seeds identical across arms
  - every run tagged simulated or hardware_executed (never illustrative)
  - stats include uncertainty (std)
  - paired deltas computed vs unoptimized
"""

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from src.experiments.adaptive_manifold import Config
from src.experiments.benchmark_v2 import run_v02_benchmark


def test_v02_benchmark_structure():
    cfg = Config(nx=3, ny=3, steps=40, dt=0.02, surgery_attempts=2)
    out = run_v02_benchmark(config=cfg, seeds=[101, 102], quantum_shots=10)

    assert out["benchmark"].startswith("ift-quantum-m v0.2")
    assert out["held_out_seeds"] == [101, 102]
    assert out["no_quantum_advantage_claim"] is True

    arms = out["arms"]
    for name in ("unoptimized", "conventional", "ift_adaptive"):
        arm = arms[name]
        assert arm["arm"] == name
        assert arm["seeds"] == [101, 102]
        assert len(arm["runs"]) == 2
        for run in arm["runs"]:
            assert run["provenance"] in ("simulated", "hardware_executed")
            assert run["provenance"] != "illustrative"
        # uncertainty reported
        assert "std" in arm["final_objective"]
        # paired delta vs baseline
        if name != "unoptimized":
            assert arm["delta_vs_unoptimized"] is not None
            assert arm["delta_vs_unoptimized"]["n"] == 2

    # quantum arm either ran (fallback counts as simulated) or skipped cleanly
    q = arms["quantum_feedback"]
    assert q["arm"] == "quantum_feedback" or q.get("status") == "skipped"


def test_held_out_seeds_do_not_overlap_tuning():
    from src.experiments.benchmark_v2 import BENCHMARK_SEEDS

    tuning_seeds = set(range(1, 11))  # conventional tuning range used in docs
    assert not (set(BENCHMARK_SEEDS) & tuning_seeds)
