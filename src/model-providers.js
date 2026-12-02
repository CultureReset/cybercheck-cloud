import { resolveSecret } from './secrets.js';
import { badRequest, forbidden, notFound, PlatformError } from './errors.js';
import { enforceQuota, recordUsage } from './usage.js';

export function modelProviders() {
  const raw = JSON.parse(process.env.NEXTGENT_MODELS ?? '[]');
  if (!Array.isArray(raw)) throw new Error('NEXTGENT_MODELS must be an array');
  const providers = new Map();
  for (const model of raw) {
    const url = new URL(model.baseUrl);
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(model.id) ||
        typeof model.model !== 'string' || !model.model ||
        !['local', 'cloud'].includes(model.profile) ||
        !Array.isArray(model.workspaceIds) || !model.workspaceIds.length ||
        !['http:', 'https:'].includes(url.protocol) ||
        (model.profile === 'cloud' && url.protocol !== 'https:') ||
        url.username || url.password || url.search || url.hash || providers.has(model.id) ||
        (model.apiKeyEnv && !/^[A-Z][A-Z0-9_]*$/.test(model.apiKeyEnv)) ||
        (model.secretName && !/^[a-z][a-z0-9._-]{0,63}$/.test(model.secretName)) ||
        (model.apiKeyEnv && model.secretName)) {
      throw new Error('Invalid NEXTGENT_MODELS entry');
    }
    providers.set(model.id, { ...model, baseUrl: url.href.replace(/\/$/, '') });
  }
  return providers;
}

export function listModels(workspaceId) {
  return [...modelProviders().values()]
    .filter(model => model.workspaceIds.includes(workspaceId))
    .map(({ id, profile, label }) => ({ id, profile, label: label ?? id }));
}

const MAX_OUTPUT_TOKENS = 2048;
const estimateTokens = text => Math.ceil(text.length / 4);

async function prepare({ workspaceId, id, prompt, maxTokens }) {
  const model = modelProviders().get(id);
  if (!model || !model.workspaceIds.includes(workspaceId)) throw notFound('Model is unavailable to this workspace');
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 12_000) {
    throw badRequest('Prompt must contain between 1 and 12000 characters');
  }
  if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > MAX_OUTPUT_TOKENS)) {
    throw badRequest(`maxTokens must be an integer between 1 and ${MAX_OUTPUT_TOKENS}`);
  }
  const key = model.secretName ? await resolveSecret(workspaceId,model.secretName)
    : model.apiKeyEnv ? process.env[model.apiKeyEnv] : null;
  if ((model.apiKeyEnv || model.secretName || model.profile === 'cloud') && !key) throw forbidden('Model credentials are unavailable');
  // Refuse before spending anything: the request meter counts this call, the
  // token meter only has to be below its limit.
  await enforceQuota({ workspaceId, meter: 'model.requests', quantity: 1 });
  await enforceQuota({ workspaceId, meter: 'model.tokens', quantity: 1 });
  return { model, key };
}

function upstream(model, key, prompt, maxTokens) {
  return fetch(model.baseUrl + '/chat/completions', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model: model.model, messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens ?? 512 }),
  });
}

const unavailable = () => new PlatformError(502, 'model_unavailable', 'The model provider did not complete the request');

// Tokens as the provider reports them, or an explicit character-based estimate
// when it reports none. The ledger notes which, so a bill is never mistaken for a measurement.
function tokensUsed(usage, prompt, output) {
  const total = Number.isFinite(usage?.total_tokens) ? usage.total_tokens : null;
  return total !== null
    ? { tokens: total, source: 'provider', promptTokens: usage.prompt_tokens ?? null, completionTokens: usage.completion_tokens ?? null }
    : { tokens: estimateTokens(prompt) + estimateTokens(output), source: 'estimate' };
}

async function account(workspaceId, id, prompt, output, usage, extra = {}) {
  const used = tokensUsed(usage, prompt, output);
  await recordUsage({ workspaceId, meter: 'model.requests', quantity: 1, detail: { model: id, ...extra } });
  await recordUsage({ workspaceId, meter: 'model.tokens', quantity: used.tokens, detail: { model: id, source: used.source, ...extra } });
  return used;
}

export async function complete({ workspaceId, id, prompt, maxTokens }) {
  const { model, key } = await prepare({ workspaceId, id, prompt, maxTokens });
  let response, body;
  try {
    response = await upstream(model, key, prompt, maxTokens);
    if (!response.ok) throw new Error('Upstream returned an error');
    body = await response.json();
  } catch {
    throw unavailable();
  }
  const output = body.choices?.[0]?.message?.content;
  if (typeof output !== 'string') throw unavailable();
  const used = await account(workspaceId, id, prompt, output, body.usage);
  return { model: id, text: output, usage: { tokens: used.tokens, source: used.source } };
}

// Server-sent events to the caller: {"delta":"..."} per chunk, then one
// {"done":true,"usage":{...}}. Only content crosses the boundary; the
// provider's raw chunks, ids and headers do not. A caller that disconnects
// aborts the upstream request, and whatever was produced is still accounted.
export async function stream({ workspaceId, id, prompt, maxTokens, res, signal }) {
  const { model, key } = await prepare({ workspaceId, id, prompt, maxTokens });
  const controller = new AbortController();
  signal?.addEventListener('abort', () => controller.abort());
  let response;
  try {
    response = await fetch(model.baseUrl + '/chat/completions', {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]),
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ model: model.model, messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens ?? 512,
        stream: true, stream_options: { include_usage: true } }),
    });
    if (!response.ok || !response.body) throw new Error('Upstream returned an error');
  } catch {
    throw unavailable();
  }
  res.status(200).set({ 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  res.flushHeaders();
  const send = value => res.write(`data: ${JSON.stringify(value)}\n\n`);
  let output = '', usage = null, completed = false, failed = false, buffer = '';
  const handle = line => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '[DONE]') { completed = true; return; }
    let chunk;
    try { chunk = JSON.parse(data); } catch { return; }
    if (chunk.usage) usage = chunk.usage;
    const delta = chunk.choices?.[0]?.delta?.content;
    if (typeof delta === 'string' && delta) {
      output += delta;
      if (output.length > 200_000) throw new Error('Response too large');
      send({ delta });
    }
  };
  try {
    const decoder = new TextDecoder();
    for await (const part of response.body) {
      buffer += decoder.decode(part, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        handle(buffer.slice(0, newline).replace(/\r$/, ''));
        buffer = buffer.slice(newline + 1);
      }
    }
    if (buffer) handle(buffer.replace(/\r$/, ''));
  } catch {
    failed = true;
    controller.abort();
  }
  const used = await account(workspaceId, id, prompt, output, usage, { streamed: true, completed: completed && !failed });
  if (!res.writableEnded && !res.destroyed) {
    if (failed || !completed) send({ error: 'model_unavailable', partial: true, usage: { tokens: used.tokens, source: used.source } });
    else send({ done: true, usage: { tokens: used.tokens, source: used.source } });
    res.end();
  }
}
