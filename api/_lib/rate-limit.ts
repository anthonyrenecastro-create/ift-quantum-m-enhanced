/**
 * Shared hardening utilities for v0.2 API routes.
 *
 * - sliding-window rate limiting (per IP, per route)
 * - daily Braket task quota (cost control)
 * - input validation helpers
 *
 * NOTE: state is in-memory per serverless instance. On Vercel this means
 * limits are enforced per-instance, not globally. For strict global
 * enforcement, back this with Vercel KV / Redis (see docs/v0.2.md).
 */

interface Window { hits: number[]; }

const windows = new Map<string, Window>();
const quotaKey = () => `braket-tasks:${new Date().toISOString().slice(0, 10)}`;
const quotas = new Map<string, number>();

export interface RateLimitConfig {
  windowMs: number;
  maxHits: number;
}

export function rateLimit(key: string, cfg: RateLimitConfig): { allowed: boolean; retryAfterMs: number } {
  const now = Date.now();
  let w = windows.get(key);
  if (!w) { w = { hits: [] }; windows.set(key, w); }
  w.hits = w.hits.filter((t) => now - t < cfg.windowMs);
  if (w.hits.length >= cfg.maxHits) {
    const oldest = w.hits[0] || now;
    return { allowed: false, retryAfterMs: cfg.windowMs - (now - oldest) };
  }
  w.hits.push(now);
  return { allowed: true, retryAfterMs: 0 };
}

export function clientIp(req: any): string {
  const fwd = req.headers?.['x-forwarded-for'];
  if (typeof fwd === 'string') return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

/** Daily Braket task quota. Returns false when the quota is exhausted. */
export function checkBraketQuota(tasksRequested: number): { allowed: boolean; used: number; limit: number } {
  const limit = parseInt(process.env.BRAKET_DAILY_TASK_QUOTA || '200', 10);
  const used = quotas.get(quotaKey()) || 0;
  if (used + tasksRequested > limit) return { allowed: false, used, limit };
  return { allowed: true, used, limit };
}

export function recordBraketTasks(n: number): void {
  quotas.set(quotaKey(), (quotas.get(quotaKey()) || 0) + n);
}

/** Validate and clamp benchmark submit parameters. */
export function validateSubmitBody(body: any): { ok: boolean; error?: string; depths?: number[]; shots?: number; noiseP?: number } {
  const depths = body?.depths ?? [2, 6, 10, 14, 18, 22];
  if (!Array.isArray(depths) || depths.length === 0 || depths.length > 8) {
    return { ok: false, error: 'depths must be an array of 1-8 integers' };
  }
  for (const d of depths) {
    if (!Number.isInteger(d) || d < 1 || d > 40) return { ok: false, error: 'each depth must be an integer 1-40' };
  }
  const shots = body?.shots ?? 300;
  if (!Number.isInteger(shots) || shots < 10 || shots > 1000) {
    return { ok: false, error: 'shots must be an integer 10-1000' };
  }
  const noiseP = body?.noiseP ?? 0.03;
  if (typeof noiseP !== 'number' || noiseP < 0 || noiseP > 0.25) {
    return { ok: false, error: 'noiseP must be a number 0-0.25' };
  }
  return { ok: true, depths, shots, noiseP };
}

/** Rough cost estimate (USD) for a submit request. */
export function estimateCost(tasks: number, shots: number): number {
  return tasks * (0.075 + shots * 0.00035);
}

export function maxCostUsd(): number {
  return parseFloat(process.env.BRAKET_MAX_COST_USD || '5.00');
}
