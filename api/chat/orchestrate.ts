/**
 * POST /api/chat/orchestrate
 * Modular LLM router for chatbot integration (v0.2).
 *
 * Body: {
 *   provider: 'gemini' | 'openai' | 'anthropic',
 *   prompt: string,
 *   system?: string,
 *   context?: Array<{role: string, content: string}>,
 *   model?: string,
 *   maxTokens?: number
 * }
 *
 * Provider status:
 * - gemini:   LIVE (uses GEMINI_API_KEY, same pattern as /api/gemini/analyze)
 * - openai:   interface ready — needs OPENAI_API_KEY (not configured)
 * - anthropic: interface ready — needs ANTHROPIC_API_KEY (not configured)
 */
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { rateLimit, clientIp } from '../_lib/rate-limit.js';

interface ChatMessage { role: string; content: string; }

async function callGemini(prompt: string, system: string, context: ChatMessage[], model: string, maxTokens: number): Promise<string> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw Object.assign(new Error('GEMINI_API_KEY not configured'), { status: 503 });
  const contents = [
    ...context.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
    { role: 'user', parts: [{ text: prompt }] },
  ];
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: system ? { parts: [{ text: system }] } : undefined,
        contents,
        generationConfig: { maxOutputTokens: maxTokens, temperature: 0.7 },
      }),
    }
  );
  if (!res.ok) {
    const t = await res.text();
    throw Object.assign(new Error(`Gemini HTTP ${res.status}: ${t.slice(0, 200)}`), { status: 502 });
  }
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.map((p: any) => p.text).join('');
  if (!text) throw Object.assign(new Error('Empty Gemini response'), { status: 502 });
  return text;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const rl = rateLimit(`chat:${clientIp(req)}`, { windowMs: 60_000, maxHits: 20 });
  if (!rl.allowed) return res.status(429).json({ error: 'Rate limited', retryAfterMs: rl.retryAfterMs });

  const { provider = 'gemini', prompt, system = '', context = [], model, maxTokens = 1024 } = req.body || {};
  if (!prompt || typeof prompt !== 'string' || prompt.length > 8000) {
    return res.status(400).json({ error: 'prompt is required (max 8000 chars)' });
  }

  try {
    let answer: string;
    let usedModel: string;
    if (provider === 'gemini') {
      usedModel = model || 'gemini-3.8-flash';
      answer = await callGemini(prompt, system, context, usedModel, maxTokens);
    } else if (provider === 'openai') {
      return res.status(501).json({ error: 'openai provider interface defined but OPENAI_API_KEY not configured', provider, status: 'unverified' });
    } else if (provider === 'anthropic') {
      return res.status(501).json({ error: 'anthropic provider interface defined but ANTHROPIC_API_KEY not configured', provider, status: 'unverified' });
    } else {
      return res.status(400).json({ error: 'unknown provider (gemini | openai | anthropic)' });
    }
    return res.status(200).json({ provider, model: usedModel, answer });
  } catch (e: any) {
    return res.status(e.status || 500).json({ error: e.message?.slice(0, 300) });
  }
}
