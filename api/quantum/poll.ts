/**
 * POST /api/quantum/poll
 * Polls compiler-assessment tasks and computes Hellinger fidelity.
 *
 * Body: {
 *   tasks: [{ depth, variant: 'raw'|'optimized', taskArn }],
 *   ideals: { "<depth>": [16 probabilities] },   // exact local statevector
 *   s3Prefix: string                              // must match the submit call
 * }
 * Returns: { complete, results: [{ depth, variant, status, fidelity?, shots?, taskArn }] }
 *
 * Fidelity = Hellinger (classical) fidelity between the measured shot
 * distribution and the exact ideal distribution:
 *   F = (sum sqrt(p_ideal * p_measured))^2
 * Bit ordering: measurements[s][i] is qubit i's outcome; distribution index
 * b = sum m[i]*2^i (little-endian), matching the assess endpoint's convention.
 */
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { BraketClient, GetQuantumTaskCommand } from '@aws-sdk/client-braket';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';

const RESULTS_BUCKET = 'ift-quantum-lab-artifacts-397450412448';

interface TaskRef { depth: number; variant?: string; condition?: string; taskArn: string; }

function taskIdFromArn(arn: string): string {
  return arn.split('/').pop() || '';
}

function hellinger(pIdeal: number[], counts: Map<number, number>, shots: number): number {
  let s = 0;
  for (let b = 0; b < pIdeal.length; b++) {
    const p = pIdeal[b] || 0;
    const q = (counts.get(b) || 0) / shots;
    s += Math.sqrt(p * q);
  }
  return s * s;
}

async function readBody(stream: any): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks).toString('utf-8');
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) {
    return res.status(503).json({ error: 'AWS credentials not configured on the server.' });
  }

  const { tasks = [], ideals = {}, s3Prefix } = (req.body || {}) as {
    tasks: TaskRef[]; ideals: Record<string, number[]>; s3Prefix: string;
  };
  if (!tasks.length) return res.status(400).json({ error: 'No tasks provided.' });
  if (typeof s3Prefix !== 'string' || !/^[a-z0-9\-\/]{1,80}$/.test(s3Prefix)) {
    return res.status(400).json({ error: 's3Prefix required' });
  }

  const region = process.env.AWS_REGION || 'us-east-1';
  const creds = {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
  };
  const braket = new BraketClient({ region, credentials: creds });
  const s3 = new S3Client({ region, credentials: creds });

  const results: Array<Record<string, unknown>> = [];
  let allDone = true;

  for (const t of tasks) {
    const variant = t.variant || t.condition || 'unknown';
    const entry: Record<string, unknown> = {
      depth: t.depth, variant, taskArn: t.taskArn, status: 'UNKNOWN',
    };
    try {
      const meta = await braket.send(new GetQuantumTaskCommand({ quantumTaskArn: t.taskArn }));
      entry.status = meta.status || 'UNKNOWN';
      if (meta.status === 'COMPLETED') {
        const key = `${s3Prefix}/${taskIdFromArn(t.taskArn)}/results.json`;
        const obj = await s3.send(new GetObjectCommand({ Bucket: RESULTS_BUCKET, Key: key }));
        const data = JSON.parse(await readBody(obj.Body));
        const measurements: number[][] = data.measurements || [];
        const shots = measurements.length;
        const counts = new Map<number, number>();
        for (const m of measurements) {
          let b = 0;
          for (let i = 0; i < m.length; i++) if (m[i]) b |= (1 << i);
          counts.set(b, (counts.get(b) || 0) + 1);
        }
        const ideal = ideals[String(t.depth)];
        if (!Array.isArray(ideal) || !ideal.length) {
          entry.status = 'ERROR';
          entry.error = `missing ideal distribution for depth ${t.depth}`;
          allDone = false;
        } else {
          entry.fidelity = shots ? +hellinger(ideal, counts, shots).toFixed(4) : 0;
          entry.shots = shots;
        }
      } else if (meta.status === 'FAILED' || meta.status === 'CANCELLED') {
        entry.failureReason = String((meta as any).failureReason || '').slice(0, 300);
      } else {
        allDone = false;
      }
    } catch (e: any) {
      entry.status = 'ERROR';
      entry.error = String(e?.message || e).slice(0, 300);
      allDone = false;
    }
    results.push(entry);
  }

  return res.status(200).json({ complete: allDone, results });
}
