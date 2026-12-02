import { resolveSecret } from './secrets.js';
import { badRequest, forbidden, notFound, PlatformError } from './errors.js';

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

export async function complete({ workspaceId, id, prompt }) {
  const model = modelProviders().get(id);
  if (!model || !model.workspaceIds.includes(workspaceId)) throw notFound('Model is unavailable to this workspace');
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 12_000) {
    throw badRequest('Prompt must contain between 1 and 12000 characters');
  }
  const key = model.secretName ? await resolveSecret(workspaceId,model.secretName)
    : model.apiKeyEnv ? process.env[model.apiKeyEnv] : null;
  if ((model.apiKeyEnv || model.secretName || model.profile === 'cloud') && !key) throw forbidden('Model credentials are unavailable');
  let response;
  try {
    response = await fetch(model.baseUrl + '/chat/completions', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
      headers: {
        'content-type': 'application/json',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({ model: model.model, messages: [{ role: 'user', content: prompt }], max_tokens: 512 }),
    });
    if (!response.ok) throw new Error('Upstream returned an error');
    const output = (await response.json()).choices?.[0]?.message?.content;
    if (typeof output !== 'string') throw new Error('Upstream returned no completion');
    return { model: id, text: output };
  } catch {
    throw new PlatformError(502, 'model_unavailable', 'The model provider did not complete the request');
  }
}
