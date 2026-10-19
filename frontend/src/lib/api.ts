export interface DeployStep {
  stage: string;
  message: string;
}

export interface DeployResult {
  success: boolean;
  accountId?: string;
  region?: string;
  bucket?: string;
  configKey?: string;
  experimentId?: string;
  steps: DeployStep[];
  consoleUrl?: string;
  error?: string;
}

export async function deployToAws(experimentConfig: unknown, experimentId: string): Promise<DeployResult> {
  const res = await fetch('/api/aws/deploy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ experimentConfig, experimentId }),
  });
  const data = await res.json();
  if (!res.ok) {
    return { success: false, steps: data.steps || [], error: data.error || `HTTP ${res.status}` };
  }
  return data as DeployResult;
}

export async function askGemini(question: string, experiment: unknown): Promise<string> {
  const res = await fetch('/api/gemini/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, experiment }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data.answer as string;
}


export interface LiveTask { depth: number; condition: string; taskArn: string; }
export interface LiveResult extends LiveTask { status: string; fidelity?: number; shots?: number; }

export async function submitLiveBenchmark(depths?: number[], shots?: number): Promise<{ tasks: LiveTask[]; shots: number; noiseP: number }> {
  const res = await fetch('/api/braket/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ depths, shots }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export async function pollLiveBenchmark(tasks: LiveTask[]): Promise<{ complete: boolean; results: LiveResult[] }> {
  const res = await fetch('/api/braket/status', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tasks }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/* ---- v0.3 compiler assessment (3-way: raw vs optimized vs exact ideal) ---- */

export interface AssessRun { depth: number; variant: 'raw' | 'optimized' | 'ift_adaptive'; qasm: string; }
export interface AssessCircuits {
  runs: AssessRun[];
  ideals: Record<string, number[]>;
  metrics: Record<string, { raw_gates: number; opt_gates: number; ift_gates: number; raw_1q: number; raw_2q: number; opt_1q: number; opt_2q: number; ift_1q: number; ift_2q: number; reduction_pct: number; ift_reduction_pct: number; ift_cnot_reduction_pct: number; ift_surgeries: number; ift_blocks_removed: number; seed: number }>;
  n_qubits: number;
  ansatz: string;
  noise: { p1q: number; p2q: number };
}
export interface AssessTask { depth: number; variant: string; taskArn: string; }
export interface AssessResult extends AssessTask { status: string; fidelity?: number; shots?: number; }

export async function buildAssessmentCircuits(depths?: number[], seed?: number, ansatz?: 'brickwork' | 'qaoa'): Promise<AssessCircuits> {
  const res = await fetch('/api/quantum/circuits', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ depths, seed, ansatz: ansatz ?? 'brickwork' }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export async function submitAssessmentRuns(runs: AssessRun[], shots?: number): Promise<{ tasks: AssessTask[]; s3Prefix: string; estimatedCostUsd: number; device: string }> {
  const res = await fetch('/api/braket/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ runs, shots: shots ?? 500, s3Prefix: 'braket-results/compiler-assessment' }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export async function pollAssessment(tasks: AssessTask[], ideals: Record<string, number[]>, s3Prefix: string): Promise<{ complete: boolean; results: AssessResult[] }> {
  // submit returns `condition`; poll accepts `variant` or `condition` — normalize here
  const normalized = tasks.map((t: any) => ({ depth: t.depth, variant: t.variant || t.condition, taskArn: t.taskArn }));
  const res = await fetch('/api/quantum/poll', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tasks: normalized, ideals, s3Prefix }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
