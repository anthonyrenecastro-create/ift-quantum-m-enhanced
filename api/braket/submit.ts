/**
 * POST /api/braket/submit
 * Submits paired mirror-circuit benchmark tasks to AWS Braket SV1.
 *
 * Body: { depths?: number[], shots?: number, noiseP?: number }
 * Returns: { tasks: [{ depth, condition: 'noisy'|'ideal', taskArn }] }
 *
 * Circuit: 4-qubit mirror circuit. |0000> -> U(depth layers) -> U^dagger ->
 * measure. Ideal returns |0000> with p~1. Noisy (depolarizing after each
 * 2-qubit gate) decays with depth. Fidelity = P(0000).
 */
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { BraketClient, CreateQuantumTaskCommand } from '@aws-sdk/client-braket';
import { rateLimit, clientIp, checkBraketQuota, recordBraketTasks, validateSubmitBody, estimateCost, maxCostUsd } from '../_lib/rate-limit.js';

const DM1_ARN = 'arn:aws:braket:::device/quantum-simulator/amazon/dm1'; // density-matrix simulator: supports noise pragmas (SV1 is state-vector, noiseless-only)
const RESULTS_BUCKET = 'ift-quantum-lab-artifacts-397450412448';
const RESULTS_PREFIX = 'braket-results/live-benchmark';
const QUBITS = 4;

function buildMirrorQasm(depth: number, noisy: boolean, noiseP: number): string {
  const lines: string[] = [
    'OPENQASM 3.0;',
    `bit[${QUBITS}] b;`,
    `qubit[${QUBITS}] q;`,
  ];
  const noise = (qs: number[]): string[] =>
    noisy ? qs.map((q) => `#pragma braket noise depolarizing(${noiseP}) q[${q}]`) : [];

  // Forward layers
  for (let d = 0; d < depth; d++) {
    const pairs: Array<[number, number]> = [[0, 1], [2, 3], [1, 2]];
    for (const [a, b] of pairs) {
      lines.push(`cnot q[${a}], q[${b}];`, ...noise([a, b]));
    }
    for (let q = 0; q < QUBITS; q++) lines.push(`rx(0.7) q[${q}];`);
  }
  // Inverse layers (mirror) — CNOT is self-inverse, Rx negated, reversed order
  for (let d = 0; d < depth; d++) {
    for (let q = QUBITS - 1; q >= 0; q--) lines.push(`rx(-0.7) q[${q}];`);
    const pairs: Array<[number, number]> = [[1, 2], [2, 3], [0, 1]];
    for (const [a, b] of pairs) {
      lines.push(`cnot q[${a}], q[${b}];`, ...noise([a, b]));
    }
  }
  for (let q = 0; q < QUBITS; q++) lines.push(`b[${q}] = measure q[${q}];`);
  return lines.join('\n');
}

function toAction(qasm: string): string {
  return JSON.stringify({
    braketSchemaHeader: { name: 'braket.ir.openqasm.program', version: '1' },
    source: qasm,
    inputs: {},
  });
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) {
    return res.status(503).json({ error: 'AWS credentials not configured on the server.' });
  }

  // v0.2 hardening: rate limit, input validation, daily quota, cost cap
  const rl = rateLimit(`braket:${clientIp(req)}`, { windowMs: 60_000, maxHits: 10 });
  if (!rl.allowed) return res.status(429).json({ error: 'Rate limited', retryAfterMs: rl.retryAfterMs });

  const body = req.body || {};

  // Mode B: custom QASM runs (compiler assessment). Each run carries its own
  // QASM; the server only validates size/count and submits verbatim.
  interface CustomRun { depth: number; variant: string; qasm: string; }
  const customRuns = Array.isArray(body.runs) ? (body.runs as CustomRun[]) : null;
  const s3Prefix = typeof body.s3Prefix === 'string' && /^[a-z0-9\-\/]{1,80}$/.test(body.s3Prefix)
    ? body.s3Prefix : RESULTS_PREFIX;

  let depths: number[], shots: number, noiseP: number, tasksRequested: number;
  if (customRuns) {
    if (customRuns.length === 0 || customRuns.length > 16) {
      return res.status(400).json({ error: 'runs must contain 1-16 entries' });
    }
    for (const r of customRuns) {
      if (!Number.isInteger(r.depth) || typeof r.variant !== 'string' || typeof r.qasm !== 'string') {
        return res.status(400).json({ error: 'each run needs {depth:int, variant:string, qasm:string}' });
      }
      if (r.qasm.length > 200000) return res.status(400).json({ error: 'qasm too large (max 200KB per run)' });
      if (!r.qasm.includes('OPENQASM 3.0')) return res.status(400).json({ error: 'qasm must be OpenQASM 3.0' });
    }
    shots = Number.isInteger(body.shots) && body.shots >= 10 && body.shots <= 2000 ? body.shots : 300;
    noiseP = 0; depths = []; tasksRequested = customRuns.length;
  } else {
    const v = validateSubmitBody(body);
    if (!v.ok) return res.status(400).json({ error: v.error });
    depths = v.depths!;
    shots = v.shots!;
    noiseP = v.noiseP!;
    tasksRequested = depths.length * 2; // noisy + ideal per depth
  }

  const quota = checkBraketQuota(tasksRequested);
  if (!quota.allowed) {
    return res.status(429).json({ error: 'Daily Braket task quota exhausted', quota: { used: quota.used, limit: quota.limit } });
  }
  const cost = estimateCost(tasksRequested, shots);
  if (cost > maxCostUsd()) {
    return res.status(402).json({ error: `Estimated cost $${cost.toFixed(2)} exceeds per-request cap $${maxCostUsd().toFixed(2)}` });
  }

  const region = process.env.AWS_REGION || 'us-east-1';
  const client = new BraketClient({
    region,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    },
  });

  const tasks: Array<{ depth: number; condition: string; taskArn: string }> = [];
  try {
    if (customRuns) {
      for (const r of customRuns) {
        const out = await client.send(new CreateQuantumTaskCommand({
          action: toAction(r.qasm),
          deviceArn: DM1_ARN,
          shots,
          outputS3Bucket: RESULTS_BUCKET,
          outputS3KeyPrefix: s3Prefix,
          clientToken: `ift-assess-${Date.now()}-${r.depth}-${r.variant}`.slice(0, 64),
        }));
        tasks.push({ depth: r.depth, condition: r.variant, taskArn: out.quantumTaskArn || '' });
      }
    } else {
      for (const depth of depths) {
        for (const condition of ['noisy', 'ideal'] as const) {
          const qasm = buildMirrorQasm(depth, condition === 'noisy', noiseP);
          const out = await client.send(new CreateQuantumTaskCommand({
            action: toAction(qasm),
            deviceArn: DM1_ARN,
            shots,
            outputS3Bucket: RESULTS_BUCKET,
            outputS3KeyPrefix: s3Prefix,
            clientToken: `ift-live-${Date.now()}-${depth}-${condition}`.slice(0, 64),
          }));
          tasks.push({ depth, condition, taskArn: out.quantumTaskArn || '' });
        }
      }
    }
  } catch (e: any) {
    return res.status(500).json({
      error: 'Braket submit failed',
      detail: String(e?.message || e).slice(0, 400),
      tasks,
    });
  }

  recordBraketTasks(tasks.length);

  return res.status(200).json({
    tasks, shots, noiseP, device: 'DM1',
    estimatedCostUsd: +cost.toFixed(4),
    s3Prefix,
    note: customRuns
      ? 'Custom QASM runs submitted verbatim to Braket DM1 (density-matrix simulator)'
      : 'AWS Braket DM1 density-matrix simulator; noisy line uses depolarizing noise pragmas',
  });
}
