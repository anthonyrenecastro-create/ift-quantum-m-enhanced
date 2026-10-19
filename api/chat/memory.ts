/**
 * /api/chat/memory — contextual memory for chatbot orchestration (v0.2).
 *
 * POST   { sessionId, role, content }            -> append a turn
 * GET    ?sessionId=...&limit=20                 -> recent turns (newest last)
 * DELETE ?sessionId=...                         -> clear session
 *
 * NOTE: in-memory per serverless instance. Fine for single-session demos;
 * back with Vercel KV / Redis for multi-instance production (see docs/v0.2.md).
 */
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { rateLimit, clientIp } from '../_lib/rate-limit.js';

interface Turn { role: string; content: string; ts: number; }
const store = new Map<string, Turn[]>();
const MAX_TURNS = 50;

function getSession(req: VercelRequest): string | null {
  const s = (req.query?.sessionId as string) || (req.body?.sessionId as string);
  return typeof s === 'string' && s.length >= 4 && s.length <= 128 ? s : null;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const rl = rateLimit(`chatmem:${clientIp(req)}`, { windowMs: 60_000, maxHits: 60 });
  if (!rl.allowed) return res.status(429).json({ error: 'Rate limited' });

  const sessionId = getSession(req);
  if (!sessionId) return res.status(400).json({ error: 'sessionId required (4-128 chars)' });

  if (req.method === 'POST') {
    const { role, content } = req.body || {};
    if (!['user', 'assistant', 'system'].includes(role)) return res.status(400).json({ error: 'role must be user|assistant|system' });
    if (typeof content !== 'string' || !content.length || content.length > 8000) {
      return res.status(400).json({ error: 'content required (max 8000 chars)' });
    }
    const turns = store.get(sessionId) || [];
    turns.push({ role, content, ts: Date.now() });
    store.set(sessionId, turns.slice(-MAX_TURNS));
    return res.status(200).json({ ok: true, turns: Math.min(turns.length, MAX_TURNS) });
  }

  if (req.method === 'GET') {
    const limit = Math.min(parseInt((req.query.limit as string) || '20', 10) || 20, MAX_TURNS);
    const turns = (store.get(sessionId) || []).slice(-limit);
    return res.status(200).json({ sessionId, turns });
  }

  if (req.method === 'DELETE') {
    store.delete(sessionId);
    return res.status(200).json({ ok: true, cleared: sessionId });
  }

  return res.status(405).json({ error: 'GET, POST, or DELETE' });
}
