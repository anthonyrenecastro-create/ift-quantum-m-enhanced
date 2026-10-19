import React, { useState, useEffect, useRef } from 'react';
import { useExperiment } from '../../context/ExperimentContext.tsx';
import type { BenchmarkMetrics } from '../../types/ift.ts';
import { submitLiveBenchmark, pollLiveBenchmark, type LiveTask, type LiveResult } from '../../lib/api.ts';
import {
  BarChart3,
  FileJson,
  Zap,
} from 'lucide-react';

/**
 * v0.2 honest benchmark dashboard.
 *
 * Provenance rules enforced here:
 * - LIVE mode: every number is measured on AWS Braket DM1 (task ARNs recorded).
 * - ILLUSTRATIVE mode: scripted curves, clearly badged, one click from real data.
 * - No fabricated claims: no "Classiq", no "physical hardware", no "topological
 *   entropy", no divide-by-floor ratios, no hardcoded compression factors.
 *
 * What the two lines actually are (both modes):
 *   noisy: 4-qubit mirror circuit with depolarizing noise after each 2-qubit gate
 *   ideal: the SAME circuit with no noise (reference — trivially uncomputes)
 */

// Gates per unit of circuit depth: 3 CNOT pairs + 4 Rx, forward and inverse.
const GATES_PER_DEPTH = 14;

interface HonestGains {
  fidelityAdvantagePp: number;
  noisyFidelityAtMaxDepth: number;
  idealFidelityAtMaxDepth: number;
  gateCountAtMaxDepth: number;
  maxDepth: number;
}

function calculateGains(metrics: BenchmarkMetrics[]): HonestGains {
  if (metrics.length === 0) {
    return { fidelityAdvantagePp: 0, noisyFidelityAtMaxDepth: 0, idealFidelityAtMaxDepth: 0, gateCountAtMaxDepth: 0, maxDepth: 0 };
  }
  const last = metrics[metrics.length - 1];
  return {
    fidelityAdvantagePp: (last.optimizedFidelity - last.hardwareFidelity) * 100,
    noisyFidelityAtMaxDepth: last.hardwareFidelity,
    idealFidelityAtMaxDepth: last.optimizedFidelity,
    gateCountAtMaxDepth: last.depth * GATES_PER_DEPTH,
    maxDepth: last.depth,
  };
}

export const BenchmarkDashboardSection: React.FC = () => {
  const {
    benchmarkSeries,
    selectedStep,
    setSelectedStep,
    configData,
    configMode,
  } = useExperiment();

  const [activeMetricTab, setActiveMetricTab] = useState<'fidelity' | 'infidelity'>('fidelity');
  const [showJsonInspector, setShowJsonInspector] = useState(false);

  // Live Braket benchmark state
  const [liveSeries, setLiveSeries] = useState<BenchmarkMetrics[] | null>(null);
  const [liveStatus, setLiveStatus] = useState<'idle' | 'submitting' | 'running' | 'done' | 'error'>('idle');
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveMeta, setLiveMeta] = useState<{ shots: number; noiseP: number; taskCount: number } | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const isLive = !!liveSeries;
  const displaySeries = liveSeries || benchmarkSeries;

  useEffect(() => () => { if (pollRef.current) clearInterval(pollRef.current); }, []);

  const toBenchmarkMetrics = (results: LiveResult[]): BenchmarkMetrics[] => {
    const byDepth = new Map<number, { noisy?: number; ideal?: number }>();
    for (const r of results) {
      if (r.fidelity == null) continue;
      const e = byDepth.get(r.depth) || {};
      if (r.condition === 'noisy') e.noisy = r.fidelity;
      else e.ideal = r.fidelity;
      byDepth.set(r.depth, e);
    }
    return [...byDepth.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([depth, e], i) => {
        const hw = e.noisy ?? 0;
        const opt = e.ideal ?? 0;
        return {
          timestamp: Date.now() + i,
          depth,
          hardwareFidelity: hw,
          optimizedFidelity: opt,
          // infidelity proxies derived from measured fidelity (labeled as such)
          hardwareEntropy: 1 - hw,
          optimizedEntropy: 1 - opt,
          syndromeRateHardware: 0,
          syndromeRateOptimized: 0,
        };
      });
  };

  const runLiveBenchmark = async () => {
    setLiveStatus('submitting');
    setLiveError(null);
    try {
      const { tasks, shots, noiseP } = await submitLiveBenchmark();
      setLiveMeta({ shots, noiseP, taskCount: tasks.length });
      setLiveStatus('running');
      const pollOnce = async () => {
        try {
          const { complete, results } = await pollLiveBenchmark(tasks);
          const done = results.filter((r) => r.status === 'COMPLETED' && r.fidelity != null);
          if (done.length > 0) setLiveSeries(toBenchmarkMetrics(results));
          if (complete) {
            if (pollRef.current) clearInterval(pollRef.current);
            setLiveSeries(toBenchmarkMetrics(results));
            setLiveStatus('done');
          }
        } catch (e: any) {
          if (pollRef.current) clearInterval(pollRef.current);
          setLiveStatus('error');
          setLiveError(String(e?.message || e).slice(0, 200));
        }
      };
      await pollOnce();
      pollRef.current = setInterval(pollOnce, 12000);
    } catch (e: any) {
      setLiveStatus('error');
      setLiveError(String(e?.message || e).slice(0, 200));
    }
  };

  const resetToIllustrative = () => {
    if (pollRef.current) clearInterval(pollRef.current);
    setLiveSeries(null);
    setLiveStatus('idle');
    setLiveError(null);
    setLiveMeta(null);
  };

  const gain = calculateGains(displaySeries);
  const currentMetric = displaySeries[Math.min(selectedStep, displaySeries.length - 1)];

  // Chart coordinates calculation for SVG
  const width = 640;
  const height = 240;
  const padding = 36;
  const plotWidth = width - padding * 2;
  const plotHeight = height - padding * 2;

  // Build SVG path data for benchmark curves
  const getPoints = (getValue: (m: BenchmarkMetrics) => number) => {
    return displaySeries.map((m, i) => {
      const x = padding + (i / (displaySeries.length - 1)) * plotWidth;
      const val = getValue(m);
      const y = padding + (1 - val) * plotHeight;
      return `${x},${y}`;
    }).join(' ');
  };

  const hwPoints = getPoints((m: BenchmarkMetrics) => activeMetricTab === 'fidelity' ? m.hardwareFidelity : m.hardwareEntropy);
  const optPoints = getPoints((m: BenchmarkMetrics) => activeMetricTab === 'fidelity' ? m.optimizedFidelity : m.optimizedEntropy);

  // Mode-aware copy
  const noisyLabel = isLive ? 'Noisy run (DM1)' : 'Noisy run (illustrative)';
  const idealLabel = isLive ? 'Ideal reference (DM1)' : 'Ideal reference (illustrative)';
  const noisyDesc = isLive
    ? `Measured on AWS Braket DM1 (density-matrix simulator, us-east-1). 4-qubit mirror circuit with depolarizing noise p=${liveMeta?.noiseP} after each 2-qubit gate, ${liveMeta?.shots} shots per task. Fidelity = P(|0000⟩).`
    : 'Scripted illustration of decoherence (exponential decay + jitter). Not measured. Run live on Braket DM1 for real data.';
  const idealDesc = isLive
    ? 'The same mirror circuit executed without noise — a reference that trivially uncomputes itself. It is not an optimized or error-corrected run.'
    : 'Scripted illustration of a noiseless reference. Not measured. Run live on Braket DM1 for real data.';

  // Waveform bars from the displayed series (measured in live mode)
  const waveBars = displaySeries.map((m) => m.hardwareFidelity);
  const waveBarsIdeal = displaySeries.map((m) => m.optimizedFidelity);

  return (
    <section id="benchmark-section" className="py-14 lg:py-20 border-b border-slate-900 bg-slate-950">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">

        {/* Section Header */}
        <div className="flex flex-col md:flex-row md:items-end justify-between mb-8 gap-4">
          <div>
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-cyan-950/70 border border-cyan-800/60 text-xs font-mono text-cyan-400 mb-3">
              <BarChart3 className="w-3.5 h-3.5" />
              <span>src/experiments/benchmark_v2.py • 4-arm rigorous benchmark</span>
            </div>
            <h2 className="text-2xl sm:text-4xl font-extrabold text-white tracking-tight font-sans">
              Dual-View <span className="text-transparent bg-clip-text bg-gradient-to-r from-rose-400 via-amber-300 to-emerald-400">Benchmark Dashboard</span>
            </h2>
            <p className="text-slate-400 text-sm sm:text-base mt-2 max-w-2xl">
              Mirror-circuit fidelity vs depth: a depolarizing-noise run against a noiseless reference of the same circuit.
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {isLive ? (
              <span className="px-3 py-1.5 rounded-full bg-emerald-950/70 border border-emerald-700/60 text-xs font-mono text-emerald-300 flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                LIVE: AWS Braket DM1{liveMeta ? ` · ${liveMeta.shots} shots · noise p=${liveMeta.noiseP}` : ''}
              </span>
            ) : (
              <span className="px-3 py-1.5 rounded-full bg-amber-950/70 border border-amber-700/60 text-xs font-mono text-amber-300">
                Illustrative preview — scripted curves, not measured
              </span>
            )}
            {liveStatus === 'idle' || liveStatus === 'error' ? (
              <button
                onClick={runLiveBenchmark}
                className="px-3.5 py-2 rounded-xl bg-cyan-950 hover:bg-cyan-900 border border-cyan-700 text-cyan-200 font-mono text-xs flex items-center gap-2 transition"
              >
                <Zap className="w-4 h-4 text-cyan-300" />
                <span>Run live on Braket DM1</span>
              </button>
            ) : liveStatus === 'done' ? (
              <button
                onClick={resetToIllustrative}
                className="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 font-mono text-xs flex items-center gap-2 transition"
              >
                <span>Back to illustrative</span>
              </button>
            ) : (
              <span className="px-3.5 py-2 rounded-xl bg-slate-900 border border-slate-700 text-slate-300 font-mono text-xs flex items-center gap-2">
                <span className="w-3 h-3 border-2 border-cyan-400 border-t-transparent rounded-full animate-spin" />
                <span>{liveStatus === 'submitting' ? 'Submitting quantum tasks…' : 'DM1 executing… (polling)'}</span>
              </span>
            )}
            <button
              onClick={() => setShowJsonInspector(!showJsonInspector)}
              className="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 font-mono text-xs flex items-center gap-2 transition"
            >
              <FileJson className="w-4 h-4 text-cyan-400" />
              <span>{showJsonInspector ? 'Hide Config JSON' : 'Inspect Config JSON'}</span>
            </button>
          </div>
          {liveError && (
            <div className="mt-3 px-4 py-2.5 rounded-xl bg-rose-950/60 border border-rose-800/60 text-rose-200 font-mono text-xs">
              Live run failed: {liveError}
            </div>
          )}
          {isLive && (
            <p className="mt-3 text-[11px] font-mono text-slate-500">
              Mirror-circuit fidelity P(|0000⟩) vs depth · 4 qubits · depolarizing noise p={liveMeta?.noiseP} on the noisy line ·
              ideal line is the same circuit without noise (reference, not an optimization) · simulator: braket DM1 (density-matrix, us-east-1)
            </p>
          )}
        </div>

        {/* JSON Inspector Modal or Drawer (Collapsible) */}
        {showJsonInspector && (
          <div className="mb-8 p-4 rounded-2xl bg-slate-900/90 border border-cyan-500/40 font-mono text-xs text-slate-300 shadow-2xl overflow-x-auto">
            <div className="flex justify-between items-center pb-2 mb-2 border-b border-slate-800 text-cyan-400 font-bold">
              <span>ACTIVE CONFIGURATION: {configMode}</span>
              <span className="text-[11px] text-slate-400">JSON Provenance Record</span>
            </div>
            <pre className="text-slate-300 text-[11px] leading-relaxed">
              {JSON.stringify(configData, null, 2)}
            </pre>
          </div>
        )}

        {/* Side-by-Side Dual Pane Comparative Cards */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 mb-8">

          {/* Left Pane: Noisy run */}
          <div className="bg-slate-900/80 border border-rose-900/50 rounded-2xl p-5 shadow-xl relative overflow-hidden">
            <div className="absolute top-0 right-0 w-32 h-32 bg-rose-500/5 rounded-full blur-2xl pointer-events-none" />

            <div className="flex items-center justify-between pb-3 mb-4 border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <div className="w-3 h-3 rounded-full bg-rose-500"></div>
                <h3 className="font-mono text-sm font-bold text-white">
                  {noisyLabel}
                </h3>
              </div>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-rose-950 text-rose-300 border border-rose-800">
                api/braket/submit.ts
              </span>
            </div>

            <p className="text-xs text-slate-400 mb-4 leading-relaxed">
              {noisyDesc}
            </p>

            <div className="grid grid-cols-3 gap-3 font-mono text-center mb-4">
              <div className="p-3 bg-slate-950/90 rounded-xl border border-slate-800/80">
                <span className="text-[10px] text-slate-400 block">Noisy Fidelity</span>
                <span className="text-base font-bold text-rose-400">
                  {(currentMetric.hardwareFidelity * 100).toFixed(1)}%
                </span>
              </div>
              <div className="p-3 bg-slate-950/90 rounded-xl border border-slate-800/80">
                <span className="text-[10px] text-slate-400 block">Noisy Infidelity (1−F)</span>
                <span className="text-base font-bold text-cyan-400">
                  {currentMetric.hardwareEntropy.toFixed(3)}
                </span>
              </div>
              <div className="p-3 bg-slate-950/90 rounded-xl border border-slate-800/80">
                <span className="text-[10px] text-slate-400 block">Shots</span>
                <span className="text-base font-bold text-slate-200">
                  {isLive && liveMeta ? liveMeta.shots : '—'}
                </span>
              </div>
            </div>

            {/* Measured Signal Waveform */}
            <div className="p-3 bg-slate-950/70 rounded-xl border border-slate-800/60 font-mono text-[11px] text-slate-400">
              <span className="text-rose-400 font-semibold block mb-1">
                Noisy fidelity by depth{isLive ? ' (measured)' : ' (illustrative)'}:
              </span>
              <div className="flex items-center gap-1 h-6">
                {waveBars.map((v, i) => (
                  <div
                    key={i}
                    className="flex-1 bg-rose-500/80 rounded-t transition-all"
                    style={{ height: `${Math.max(2, v * 100)}%` }}
                    title={`depth ${displaySeries[i]?.depth}: ${(v * 100).toFixed(1)}%`}
                  />
                ))}
              </div>
            </div>
          </div>

          {/* Right Pane: Ideal reference */}
          <div className="bg-slate-900/80 border border-emerald-900/50 rounded-2xl p-5 shadow-xl relative overflow-hidden">
            <div className="absolute top-0 right-0 w-32 h-32 bg-emerald-500/5 rounded-full blur-2xl pointer-events-none" />

            <div className="flex items-center justify-between pb-3 mb-4 border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <div className="w-3 h-3 rounded-full bg-emerald-400"></div>
                <h3 className="font-mono text-sm font-bold text-white">
                  {idealLabel}
                </h3>
              </div>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-800">
                api/braket/status.ts
              </span>
            </div>

            <p className="text-xs text-slate-400 mb-4 leading-relaxed">
              {idealDesc}
            </p>

            <div className="grid grid-cols-3 gap-3 font-mono text-center mb-4">
              <div className="p-3 bg-slate-950/90 rounded-xl border border-slate-800/80">
                <span className="text-[10px] text-slate-400 block">Ideal Fidelity</span>
                <span className="text-base font-bold text-emerald-400">
                  {(currentMetric.optimizedFidelity * 100).toFixed(1)}%
                </span>
              </div>
              <div className="p-3 bg-slate-950/90 rounded-xl border border-slate-800/80">
                <span className="text-[10px] text-slate-400 block">Ideal Infidelity (1−F)</span>
                <span className="text-base font-bold text-cyan-400">
                  {currentMetric.optimizedEntropy.toFixed(3)}
                </span>
              </div>
              <div className="p-3 bg-slate-950/90 rounded-xl border border-slate-800/80">
                <span className="text-[10px] text-slate-400 block">Circuit Depth</span>
                <span className="text-base font-bold text-slate-200">
                  {currentMetric.depth}
                </span>
              </div>
            </div>

            {/* Measured Signal Waveform */}
            <div className="p-3 bg-slate-950/70 rounded-xl border border-slate-800/60 font-mono text-[11px] text-slate-400">
              <span className="text-emerald-400 font-semibold block mb-1">
                Ideal fidelity by depth{isLive ? ' (measured)' : ' (illustrative)'}:
              </span>
              <div className="flex items-center gap-1 h-6">
                {waveBarsIdeal.map((v, i) => (
                  <div
                    key={i}
                    className="flex-1 bg-emerald-400/80 rounded-t transition-all"
                    style={{ height: `${Math.max(2, v * 100)}%` }}
                    title={`depth ${displaySeries[i]?.depth}: ${(v * 100).toFixed(1)}%`}
                  />
                ))}
              </div>
            </div>
          </div>

        </div>

        {/* Chart + controls */}
        <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 shadow-xl">
          {/* Metric Tabs */}
          <div className="flex items-center gap-2 mb-4">
            <button
              onClick={() => setActiveMetricTab('fidelity')}
              className={`px-3 py-1.5 rounded-lg font-mono text-xs transition ${activeMetricTab === 'fidelity' ? 'bg-cyan-600 text-white font-semibold' : 'text-slate-400 hover:text-white'}`}
            >
              Fidelity P(|0000⟩)
            </button>
            <button
              onClick={() => setActiveMetricTab('infidelity')}
              className={`px-3 py-1.5 rounded-lg font-mono text-xs transition ${activeMetricTab === 'infidelity' ? 'bg-cyan-600 text-white font-semibold' : 'text-slate-400 hover:text-white'}`}
            >
              Infidelity (1−F)
            </button>
            <span className="text-[10px] font-mono text-slate-500 ml-2">
              {isLive ? 'measured on Braket DM1' : 'illustrative values'}
            </span>
          </div>

          <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-auto">
            <polyline
              fill="none"
              stroke="#f43f5e"
              strokeWidth="2.5"
              points={hwPoints}
            />
            <polyline
              fill="none"
              stroke="#10b981"
              strokeWidth="2.5"
              points={optPoints}
            />
          </svg>

          {/* Graph Legend */}
          <div className="flex items-center justify-center gap-6 mt-3 font-mono text-xs">
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-full bg-rose-500"></span>
              <span className="text-slate-300">Noisy run{isLive ? ' (DM1 measured)' : ' (illustrative)'}</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-full bg-emerald-400"></span>
              <span className="text-slate-300">Ideal reference{isLive ? ' (DM1 measured)' : ' (illustrative)'}</span>
            </div>
          </div>

          {/* Interactive Circuit Depth Slider */}
          <div className="mt-5 pt-4 border-t border-slate-800">
            <div className="flex justify-between items-center text-xs font-mono text-slate-300 mb-2">
              <span>Scrub Circuit Depth: {currentMetric.depth} Cycles</span>
              <span className="text-cyan-400">
                Fidelity gap: +{((currentMetric.optimizedFidelity - currentMetric.hardwareFidelity) * 100).toFixed(1)} pp
              </span>
            </div>
            <input
              type="range"
              min="0"
              max={displaySeries.length - 1}
              value={selectedStep}
              onChange={(e) => setSelectedStep(parseInt(e.target.value, 10))}
              className="w-full h-2 bg-slate-800 rounded-lg appearance-none cursor-pointer accent-cyan-500"
            />
          </div>

          {/* Summary Metric Badges — all computed from displayed data, no hardcoded factors */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mt-6 pt-6 border-t border-slate-800 font-mono text-center">
            <div className="p-3 bg-slate-950 rounded-xl border border-slate-800">
              <span className="text-[11px] text-slate-400 block">Fidelity gap @ max depth</span>
              <span className="text-lg font-bold text-emerald-400">+{gain.fidelityAdvantagePp.toFixed(1)} pp</span>
            </div>
            <div className="p-3 bg-slate-950 rounded-xl border border-slate-800">
              <span className="text-[11px] text-slate-400 block">Noisy fidelity @ depth {gain.maxDepth}</span>
              <span className="text-lg font-bold text-rose-400">{(gain.noisyFidelityAtMaxDepth * 100).toFixed(1)}%</span>
            </div>
            <div className="p-3 bg-slate-950 rounded-xl border border-slate-800">
              <span className="text-[11px] text-slate-400 block">Circuit size @ max depth</span>
              <span className="text-lg font-bold text-purple-400">{gain.gateCountAtMaxDepth} gates</span>
            </div>
          </div>
          <p className="mt-3 text-[10px] font-mono text-slate-500 text-center">
            {isLive
              ? 'All values measured on AWS Braket DM1. The ideal line is a noiseless reference, not an optimization result.'
              : 'Illustrative preview — values are scripted, not measured. Press "Run live on Braket DM1" for real data.'}
          </p>

        </div>

      </div>
    </section>
  );
};
