"""v0.2 integration tests: quantum provider fallback + fixed-seed reproducibility.

These tests run WITHOUT AWS credentials: the provider must fall back to
classical evolution deterministically. A separate (skipped-by-default) live
test exercises the real Braket path when IFT_LIVE_BRAKET_TEST=1.
"""

import os
import sys
from unittest.mock import MagicMock, patch

import numpy as np
import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from src.experiments.adaptive_manifold import Config
from src.providers.braket_provider import BraketQuantumProvider, _build_feedback_qasm
from src.providers.classical_lorenz import ClassicalLorenzProvider


def _tiny_config(**kw):
    return Config(nx=3, ny=3, steps=60, dt=0.02, seed=7, **kw)


def test_qasm_builds_valid_structure():
    qasm = _build_feedback_qasm(0.5, -0.3)
    assert "OPENQASM 3.0" in qasm
    assert "rx(0.500000)" in qasm
    assert "cnot" in qasm
    assert qasm.count("measure") == 2


def test_fallback_without_bucket():
    """No IFT_BRAKET_S3_BUCKET -> classical fallback, deterministic."""
    env = {k: v for k, v in os.environ.items() if k != "IFT_BRAKET_S3_BUCKET"}
    with patch.dict(os.environ, env, clear=True):
        p = BraketQuantumProvider(quantum_interval=10, shots=10)
        assert p._ensure_client() is False
        assert p._fallback_reason is not None
        meta = p.metadata()
        assert meta["provider"] == "braket_quantum_sv1"
        assert meta["fallback_active"] is True
        assert meta["execution_count"] == 0


def test_fallback_matches_classical_fixed_seed():
    """With fallback active, evolution must equal the classical provider."""
    cfg = _tiny_config()
    qp = BraketQuantumProvider(quantum_interval=5, shots=10)
    qp._quantum_available = False  # force fallback
    qp._fallback_reason = "test"
    cp = ClassicalLorenzProvider()

    rng = np.random.default_rng(cfg.seed)
    state = rng.normal(0.0, 0.08, size=(9, 3))
    adjacency = [set() for _ in range(9)]

    s1 = qp.evolve(state.copy(), adjacency, cfg, step=10)
    s2 = cp.evolve(state.copy(), adjacency, cfg, step=10)
    np.testing.assert_allclose(s1, s2, rtol=1e-12)


def test_mocked_quantum_feedback_modulates_coupling():
    """Mocked Braket client returning biased P(00) must change coupling_mod."""
    import types

    fake_boto3 = types.ModuleType("boto3")
    fake_s3 = MagicMock()
    body = MagicMock()
    import json

    fake_measurements = [[0, 0]] * 80 + [[0, 1]] * 20  # p00 = 0.8
    body.read.return_value = json.dumps({"measurements": fake_measurements}).encode()
    fake_s3.get_object.return_value = {"Body": body}
    fake_boto3.client = MagicMock(return_value=fake_s3)

    qp = BraketQuantumProvider(quantum_interval=5, shots=100, feedback_gain=1.0)
    qp.s3_bucket = "test-bucket"
    qp._quantum_available = True

    fake_client = MagicMock()
    fake_client.create_quantum_task.return_value = {
        "quantumTaskArn": "arn:aws:braket:us-east-1:123:quantum-task/abc"
    }
    fake_client.get_quantum_task.return_value = {"status": "COMPLETED"}
    qp._client = fake_client

    with patch.dict("sys.modules", {"boto3": fake_boto3}):
        mod = qp._quantum_feedback(np.zeros((4, 3)), step=5)

    assert mod != 1.0
    assert 0.5 <= mod <= 1.5
    assert len(qp._executions) == 1
    assert qp._executions[0]["provenance"] == "braket_sv1_measured"
    assert qp._executions[0]["p00"] == pytest.approx(0.8)


@pytest.mark.skipif(
    os.environ.get("IFT_LIVE_BRAKET_TEST") != "1",
    reason="live Braket test requires IFT_LIVE_BRAKET_TEST=1 and AWS creds",
)
def test_live_braket_feedback():
    qp = BraketQuantumProvider(quantum_interval=10, shots=50)
    assert qp._ensure_client() is True
    mod = qp._quantum_feedback(np.zeros((4, 3)), step=10)
    assert 0.5 <= mod <= 1.5
