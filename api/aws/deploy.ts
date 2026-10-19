import { createHash, createHmac } from 'crypto';

// ---------------------------------------------------------------------------
// Minimal SigV4 signer (no AWS SDK) — keeps the serverless bundle tiny.
// ---------------------------------------------------------------------------

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

interface SigV4Params {
  method: string;
  host: string;
  path: string;
  query?: string;
  headers: Record<string, string>;
  body?: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
}

function signV4(p: SigV4Params): Record<string, string> {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
  const dateStamp = amzDate.slice(0, 8);

  // S3 rejects requests where x-amz-* headers are present but unsigned —
  // so x-amz-date must be part of the signed headers, not added after.
  const headersToSign: Record<string, string> = { ...p.headers, 'x-amz-date': amzDate };
  const headerNames = Object.keys(headersToSign).map((h) => h.toLowerCase()).sort();
  const canonicalHeaders = headerNames
    .map((h) => `${h}:${headersToSign[h].trim().replace(/\s+/g, ' ')}\n`)
    .join('');
  const signedHeaders = headerNames.join(';');
  const payloadHash = sha256Hex(p.body || '');

  const canonicalRequest = [
    p.method,
    p.path,
    p.query || '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${p.region}/${p.service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac('AWS4' + p.secretAccessKey, dateStamp);
  const kRegion = hmac(kDate, p.region);
  const kService = hmac(kRegion, p.service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = hmac(kSigning, stringToSign).toString('hex');

  const out: Record<string, string> = { ...p.headers, 'x-amz-date': amzDate };
  out['Authorization'] =
    `AWS4-HMAC-SHA256 Credential=${p.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return out;
}

async function awsFetch(opts: {
  method: string;
  url: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  body?: string;
  contentType?: string;
}): Promise<Response> {
  const u = new URL(opts.url);
  const headers: Record<string, string> = { host: u.host };
  if (opts.body !== undefined) headers['content-type'] = opts.contentType || 'application/octet-stream';
  // S3 requires x-amz-content-sha256 on all requests (InvalidRequest 400 without it)
  headers['x-amz-content-sha256'] = sha256Hex(opts.body || '');
  const signed = signV4({
    method: opts.method,
    host: u.host,
    path: u.pathname || '/',
    query: u.search ? u.search.slice(1) : '',
    headers,
    body: opts.body,
    region: opts.region,
    service: opts.service,
    accessKeyId: opts.accessKeyId,
    secretAccessKey: opts.secretAccessKey,
  });
  return fetch(opts.url, { method: opts.method, headers: signed, body: opts.body });
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

interface Step { stage: string; message: string; }

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID || '';
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY || '';
  if (!accessKeyId || !secretAccessKey) {
    return res.status(503).json({ error: 'AWS credentials not configured on the server.' });
  }
  const region = process.env.AWS_REGION || 'us-east-1';
  const { experimentConfig, experimentId } = req.body || {};
  const steps: Step[] = [];

  try {
    // 1. Validate credentials via STS
    const stsBody = 'Action=GetCallerIdentity&Version=2011-06-15';
    const stsRes = await awsFetch({
      method: 'POST',
      url: 'https://sts.amazonaws.com/',
      region: 'us-east-1',
      service: 'sts',
      accessKeyId,
      secretAccessKey,
      body: stsBody,
      contentType: 'application/x-www-form-urlencoded; charset=utf-8',
    });
    if (!stsRes.ok) throw new Error(`STS validation failed (HTTP ${stsRes.status})`);
    const stsXml = await stsRes.text();
    const accountId = (stsXml.match(/<Account>([^<]+)<\/Account>/) || [])[1] || 'unknown';
    const arn = (stsXml.match(/<Arn>([^<]+)<\/Arn>/) || [])[1] || 'unknown';
    steps.push({ stage: 'iam', message: `[STS] Credentials valid. Account ${accountId}, identity ${arn}.` });

    // 2. Ensure S3 bucket for experiment artifacts
    const bucket = `ift-quantum-lab-artifacts-${accountId}`.toLowerCase();
    const s3Host = region === 'us-east-1' ? 's3.amazonaws.com' : `s3.${region}.amazonaws.com`;
    const headRes = await awsFetch({
      method: 'HEAD', url: `https://${bucket}.${s3Host}/`,
      region, service: 's3', accessKeyId, secretAccessKey,
    });
    if (headRes.ok) {
      steps.push({ stage: 's3', message: `[S3] Bucket s3://${bucket} already exists — reusing.` });
    } else {
      const createBody = region === 'us-east-1' ? '' :
        `<?xml version="1.0" encoding="UTF-8"?><CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>${region}</LocationConstraint></CreateBucketConfiguration>`;
      const createRes = await awsFetch({
        method: 'PUT', url: `https://${bucket}.${s3Host}/`,
        region, service: 's3', accessKeyId, secretAccessKey,
        body: createBody, contentType: 'application/xml',
      });
      if (!createRes.ok && createRes.status !== 409) {
        throw new Error(`S3 bucket creation failed (HTTP ${createRes.status})`);
      }
      steps.push({ stage: 's3', message: `[S3] Created bucket s3://${bucket} in ${region}.` });
    }

    // 3. Persist the experiment config to S3
    const expId = experimentId || `exp_${Date.now()}`;
    const key = `experiments/${expId}/config.json`;
    const payload = JSON.stringify(
      { experimentId: expId, savedAt: new Date().toISOString(), config: experimentConfig || {} }, null, 2);
    const putRes = await awsFetch({
      method: 'PUT', url: `https://${bucket}.${s3Host}/${key}`,
      region, service: 's3', accessKeyId, secretAccessKey,
      body: payload, contentType: 'application/json',
    });
    if (!putRes.ok) throw new Error(`S3 upload failed (HTTP ${putRes.status})`);
    steps.push({ stage: 's3', message: `[S3] Saved experiment config to s3://${bucket}/${key}.` });

    return res.status(200).json({
      success: true, accountId, region, bucket, configKey: key,
      experimentId: expId, steps,
      consoleUrl: `https://s3.console.aws.amazon.com/s3/buckets/${bucket}?region=${region}`,
    });
  } catch (err: any) {
    console.error('AWS deploy error:', err?.message);
    steps.push({ stage: 'error', message: `[ERROR] ${err?.message || 'Unknown AWS error'}` });
    return res.status(500).json({ success: false, steps, error: err?.message || 'AWS request failed.' });
  }
}
