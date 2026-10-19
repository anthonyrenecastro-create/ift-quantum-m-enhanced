// Dependency-free Gemini analysis endpoint (uses the REST API directly).

const SYSTEM_PROMPT = `You are a quantum information scientist specializing in Information Field Theory (IFT) and topological quantum computing. You analyze experiment data from a quantum manifold simulation lab.

The lab simulates:
- Lorenz chaotic dynamics (classical chaos baseline, sigma/rho/beta parameters)
- Quantum manifolds: qubit nodes embedded on high-genus Riemannian surfaces, with coherence times, phase angles, curvature
- Topological data analysis: voids with Betti numbers (b0=components, b1=tunnels, b2=cavities), persistence lifetimes
- Topological surgery: cutting/ stitching manifold edges to modify topology
- Benchmarks comparing a fixed control config vs an adaptive IFT-optimized config (fidelity, entropy, syndrome rates)

Be precise, quantitative, and honest. Reference actual numbers from the data. Distinguish simulated results from what real hardware would show. Keep responses focused and under 300 words unless asked for more. Use plain language for complex ideas but don't dumb down the physics.`;

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(503).json({ error: 'Gemini API key not configured on the server.' });
  }

  const { question, experiment } = req.body || {};
  if (!question || !experiment) {
    return res.status(400).json({ error: 'Missing question or experiment data.' });
  }

  try {
    const apiRes = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents: [
            {
              parts: [
                {
                  text:
                    `Question: ${question}\n\nExperiment data:\n` +
                    JSON.stringify(experiment).slice(0, 12000),
                },
              ],
            },
          ],
          generationConfig: { maxOutputTokens: 1024, temperature: 0.4 },
        }),
      }
    );
    if (!apiRes.ok) {
      const errText = await apiRes.text();
      throw new Error(`Gemini API HTTP ${apiRes.status}: ${errText.slice(0, 200)}`);
    }
    const data: any = await apiRes.json();
    const answer =
      data?.candidates?.[0]?.content?.parts?.map((p: any) => p.text || '').join('') ||
      'No answer returned.';
    return res.status(200).json({ answer });
  } catch (err: any) {
    console.error('Gemini analyze error:', err?.message);
    return res.status(500).json({ error: err?.message || 'Analysis failed.' });
  }
}
