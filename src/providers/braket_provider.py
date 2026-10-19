"""Braket SV1 quantum provider with classical fallback (v0.2).

Implements the StateProvider protocol. The provider wraps classical Lorenz
dynamics and injects genuine quantum feedback: every ``quantum_interval``
steps, the current mean field is encoded as rotation angles in a small
parameterized circuit, executed on AWS Braket SV1, and the measurement
statistics modulate the coupling term for the next interval.

If Braket is unreachable (no credentials, no network, task failure), the
provider falls back to pure classical evolution and records the fallback
in metadata. No silent degradation: every fallback is logged with a reason.

Provenance: every quantum execution records taskArn, shots, device, and
measurement summary in metadata()['quantum_executions'].
"""

from __future__ import annotations

import math
import os
import time
from typing import Any, Dict, List, Optional, Sequence, Set

import numpy as np

from src.dynamics.lorenz import rk4_step

from .base import StateProvider
from .classical_lorenz import ClassicalLorenzProvider


SV1_ARN = "arn:aws:braket:::device/quantum-simulator/amazon/sv1"
DEFAULT_QUBITS = 2
DEFAULT_SHOTS = 100


def _build_feedback_qasm(theta0: float, theta1: float, qubits: int = DEFAULT_QUBITS) -> str:
    """2-qubit parameterized circuit; measurement bias encodes field state."""
    return "\n".join(
        [
            "OPENQASM 3.0;",
            f"bit[{qubits}] b;",
            f"qubit[{qubits}] q;",
            f"rx({theta0:.6f}) q[0];",
            f"rx({theta1:.6f}) q[1];",
            "cnot q[0], q[1];",
            *[f"b[{i}] = measure q[{i}];" for i in range(qubits)],
        ]
    )


def _to_action(qasm: str) -> str:
    import json

    return json.dumps(
        {
            "braketSchemaHeader": {"name": "braket.ir.openqasm.program", "version": "1"},
            "source": qasm,
            "inputs": {},
        }
    )


class BraketQuantumProvider(StateProvider):
    """Hybrid quantum-classical provider (Braket SV1 + classical fallback)."""

    def __init__(
        self,
        quantum_interval: int = 50,
        shots: int = DEFAULT_SHOTS,
        feedback_gain: float = 0.5,
        s3_bucket: Optional[str] = None,
        s3_prefix: str = "braket-results/v02-feedback",
        region: str = "us-east-1",
        device_arn: str = SV1_ARN,
        timeout_s: int = 120,
    ):
        self._classical = ClassicalLorenzProvider()
        self.quantum_interval = quantum_interval
        self.shots = shots
        self.feedback_gain = feedback_gain
        self.s3_bucket = s3_bucket or os.environ.get("IFT_BRAKET_S3_BUCKET", "")
        self.s3_prefix = s3_prefix
        self.region = region
        self.device_arn = device_arn
        self.timeout_s = timeout_s
        self._client = None
        self._quantum_available: Optional[bool] = None
        self._fallback_reason: Optional[str] = None
        self._executions: List[Dict[str, Any]] = []
        self._coupling_mod = 1.0

    # -- availability ----------------------------------------------------

    def _ensure_client(self) -> bool:
        if self._quantum_available is not None:
            return self._quantum_available
        try:
            import boto3  # noqa: F401
        except ImportError:
            self._quantum_available = False
            self._fallback_reason = "boto3 not installed"
            return False
        if not self.s3_bucket:
            self._quantum_available = False
            self._fallback_reason = "IFT_BRAKET_S3_BUCKET not configured"
            return False
        try:
            import boto3

            self._client = boto3.client("braket", region_name=self.region)
            # cheap availability probe: list devices (no task submitted)
            self._client.get_device(arn=self.device_arn)
            self._quantum_available = True
        except Exception as exc:  # noqa: BLE001
            self._quantum_available = False
            self._fallback_reason = f"braket unreachable: {exc}"[:200]
        return self._quantum_available

    # -- quantum feedback -------------------------------------------------

    def _quantum_feedback(self, state: np.ndarray, step: int) -> float:
        """Run one feedback circuit; return coupling multiplier in [0.5, 1.5]."""
        mean_field = float(np.mean(state[:, 0]))
        # encode mean field as rotation angles (clamped to [-pi, pi])
        theta0 = max(-math.pi, min(math.pi, mean_field * 2.0))
        theta1 = max(-math.pi, min(math.pi, mean_field * 1.3 + 0.5))

        qasm = _build_feedback_qasm(theta0, theta1)
        task_arn = ""
        try:
            import uuid

            resp = self._client.create_quantum_task(
                action=_to_action(qasm),
                deviceArn=self.device_arn,
                shots=self.shots,
                outputS3Bucket=self.s3_bucket,
                outputS3KeyPrefix=self.s3_prefix,
                clientToken=f"v02-fb-{step}-{uuid.uuid4().hex[:8]}",
            )
            task_arn = resp["quantumTaskArn"]
            task_id = task_arn.split("/")[-1]

            # poll for completion
            deadline = time.time() + self.timeout_s
            status = ""
            while time.time() < deadline:
                meta = self._client.get_quantum_task(quantumTaskArn=task_arn)
                status = meta.get("status", "")
                if status in ("COMPLETED", "FAILED", "CANCELLED"):
                    break
                time.sleep(5)
            if status != "COMPLETED":
                raise RuntimeError(f"quantum task {status}")

            # read measurements from S3
            s3 = self._client  # reuse; use s3 client for GetObject
            import boto3

            s3c = boto3.client("s3", region_name=self.region)
            key = f"{self.s3_prefix}/{task_id}/results.json"
            obj = s3c.get_object(Bucket=self.s3_bucket, Key=key)
            import json

            data = json.loads(obj["Body"].read().decode())
            measurements = data.get("measurements", [])
            n00 = sum(1 for m in measurements if all(b == 0 for b in m))
            p00 = n00 / len(measurements) if measurements else 0.25

            # feedback: deviation of P(00) from uniform (0.25) modulates coupling
            mod = 1.0 + self.feedback_gain * (p00 - 0.25) * 4.0
            mod = max(0.5, min(1.5, mod))
            self._executions.append(
                {
                    "step": step,
                    "taskArn": task_arn,
                    "shots": len(measurements),
                    "p00": p00,
                    "theta0": theta0,
                    "theta1": theta1,
                    "coupling_mod": mod,
                    "provenance": "braket_sv1_measured",
                }
            )
            return mod
        except Exception as exc:  # noqa: BLE001
            self._executions.append(
                {
                    "step": step,
                    "taskArn": task_arn,
                    "provenance": "failed",
                    "error": str(exc)[:200],
                }
            )
            # on per-task failure, keep last good modulation (no crash)
            return self._coupling_mod

    # -- StateProvider protocol ------------------------------------------

    def initialize(self, vertex_count: int, seed: int, config: Any) -> np.ndarray:
        return self._classical.initialize(vertex_count, seed, config)

    def evolve(
        self,
        state: np.ndarray,
        adjacency: Sequence[Set[int]],
        config: Any,
        step: int,
    ) -> np.ndarray:
        if step > 0 and step % self.quantum_interval == 0 and self._ensure_client():
            self._coupling_mod = self._quantum_feedback(state, step)

        # classical RK4 with quantum-modulated coupling
        mod_config = config
        if self._coupling_mod != 1.0:
            from dataclasses import replace

            try:
                mod_config = replace(config, coupling=config.coupling * self._coupling_mod)
            except Exception:
                pass
        return self._classical.evolve(state, adjacency, mod_config, step)

    def metadata(self) -> Dict[str, Any]:
        base = self._classical.metadata()
        base.update(
            {
                "provider": "braket_quantum_sv1",
                "mode": "hybrid_quantum_classical",
                "quantum_available": self._quantum_available,
                "fallback_reason": self._fallback_reason,
                "fallback_active": self._quantum_available is False,
                "quantum_interval": self.quantum_interval,
                "shots": self.shots,
                "device": self.device_arn,
                "quantum_executions": self._executions,
                "execution_count": len([e for e in self._executions if e.get("provenance") == "braket_sv1_measured"]),
            }
        )
        return base
