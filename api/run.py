"""Vercel serverless function: run a single IFT quantum-manifold experiment.

POST /api/run  with JSON body {"config": {...}}  -> experiment result JSON
GET  /api/run  -> usage info
"""
import json
import os
import sys
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import numpy as np
from src.experiments.adaptive_manifold import Config, run_experiment


def to_jsonable(obj):
    if isinstance(obj, np.ndarray):
        return obj.tolist()
    if isinstance(obj, (np.floating, np.integer)):
        return obj.item()
    if isinstance(obj, dict):
        return {str(k): to_jsonable(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple, set)):
        return [to_jsonable(v) for v in obj]
    return obj


# Only allow known Config fields through
CONFIG_FIELDS = {f for f in Config.__dataclass_fields__}


class handler(BaseHTTPRequestHandler):
    def _send(self, code, payload):
        body = json.dumps(to_jsonable(payload)).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self._send(200, {
            "usage": "POST JSON body {\"config\": {...}} to run one experiment. "
                     "Config fields mirror configs/*.json (nx, ny, steps, dt, sigma, rho, beta, "
                     "coupling, surgery_interval, surgery_attempts, seed, topology_mode, provider).",
            "example": {"config": {"nx": 8, "ny": 8, "steps": 1200, "seed": 11}},
        })

    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
            data = json.loads(self.rfile.read(length) or b"{}")
        except Exception:
            return self._send(400, {"error": "Invalid JSON body."})

        raw = data.get("config", {}) or {}
        unknown = set(raw) - CONFIG_FIELDS
        if unknown:
            return self._send(400, {"error": f"Unknown config fields: {sorted(unknown)}"})

        try:
            config = Config(**raw)
            result = run_experiment(config)
        except Exception as exc:  # noqa: BLE001 - surface as JSON
            return self._send(500, {"error": "Experiment failed.", "detail": str(exc)[:500]})

        # Slim the payload: drop heavy internals, keep the science
        slim = {
            "config": to_jsonable(raw),
            "final_objective": result["history_obj"][-1],
            "final_sync": result["history_sync"][-1],
            "accepted_steps": len(result["accepted_steps"]),
            "final_invariants": result.get("final_invariants"),
            "graph_metrics": result.get("graph_metrics"),
            "history_obj": result["history_obj"],
            "history_sync": result["history_sync"],
        }
        self._send(200, slim)
