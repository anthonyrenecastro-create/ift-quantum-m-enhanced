/**
 * POST /api/chat/quantum
 * Quantum-assisted optimization experiment trigger for chatbots (v0.2).
 *
 * Lets an LLM orchestration layer request a quantum benchmark run and get
 * back a pollable handle — no Braket knowledge required on the chatbot side.
 *
 * Body: { depths?: number[], shots?: number, noiseP?: number, label?: string }
 * Returns: { experimentId, tasks, pollUrl, estimatedCostUsd, device }
 *
 * The chatbot polls POST /api/braket/status with { tasks } until complete,
 * then summarizes. Rate-limited and quota-guarded like /api/braket/submit.
 */
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { rateLimit, clientIp, checkBraketQuota, recordBraketTasks, validateSubmitBody, estimateCost, maxCostUsd } from '../_lib/rate-limit.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const rl = rateLimit(`chatq:${clientIp(req)}`, { windowMs: 60_000, maxHits: 10 });
  if (!rl.allowed) return res.status(429).json({ error: 'Rate limited', retryAfterMs: rl.retryAfterMs });

  const v = validateSubmitBody(req.body || {});
  if (!v.ok) return res.status(400).json({ error: v.error });

  const label = typeof req.body?.label === 'string' ? req.body.label.slice(0, 80) : 'chatbot-run';
  const tasksRequested = v.depths!.length * 2; // noisy + ideal per depth

  const quota = checkBraketQuota(tasksRequested);
  if (!quota.allowed) {
    return res.status(429).json({ error: 'Daily Braket task quota exhausted', quota: { used: quota.used, limit: quota.limit } });
  }
  const cost = estimateCost(tasksRequested, v.shots!);
  if (cost > maxCostUsd()) {
    return res.status(402).json({ error: `Estimated cost $${cost.toFixed(2)} exceeds per-request cap $${maxCostUsd().toFixed(2)}` });
  }

  // Delegate to the canonical submit handler logic via internal fetch
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers.host;
  const sub = await fetch(`${proto}://${host}/api/braket/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ depths: v.depths, shots: v.shots, noiseP: v.noiseP }),
  });
  const data = await sub.json();
  if (!sub.ok) return res.status(502).json({ error: 'braket submit failed', detail: data.error });

  recordBraketTasks(tasksRequested);
  const experimentId = `chatq-${Date.now().toString(36)}`;

  return res.status(200).json({
    experimentId,
    label,
    tasks: data.tasks,
    pollUrl: '/api/braket/status',
    pollBody: { tasks: data.tasks },
    device: data.device,
    shots: data.shots,
    noiseP: data.noiseP,
    estimatedCostUsd: +cost.toFixed(4),
    note: data.note,
  });
}
