// Optional co-approval by an external, action-bound approval gateway.
//
// When NEXTGENT_APPROVAL_GATEWAY_URL is set, a physical action is dispatched only
// after the gateway confirms it approved *this exact* input hash. The wire
// contract below is this platform's assumption, not a verified description of
// any deployed gateway: POST {url}/check with a bearer key and
//   { taskId, workspaceId, action, deviceId, inputHash }
// expecting { approved: true, inputHash } where inputHash echoes the request.
// Aligning it with the live gateway is a live-acceptance item.

const loopback = ['localhost', '127.0.0.1', '[::1]'];

export function gatewayConfig() {
  const raw = process.env.NEXTGENT_APPROVAL_GATEWAY_URL;
  if (!raw) return null;
  const url = new URL(raw);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && loopback.includes(url.hostname))) ||
      url.username || url.password || url.search || url.hash) throw new Error('NEXTGENT_APPROVAL_GATEWAY_URL must be HTTPS or loopback');
  return { url: url.href.replace(/\/$/, ''), key: process.env.NEXTGENT_APPROVAL_GATEWAY_KEY ?? null };
}

// Returns { required: false } | { required: true, approved: boolean }.
export async function gatewayApproval({ task, deviceId, action, inputHash }) {
  const gateway = gatewayConfig();
  if (!gateway) return { required: false };
  try {
    const response = await fetch(gateway.url + '/check', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', ...(gateway.key && { authorization: 'Bearer ' + gateway.key }) },
      body: JSON.stringify({ taskId: task.id, workspaceId: task.workspace_id, action, deviceId, inputHash }),
    });
    if (!response.ok) return { required: true, approved: false };
    const body = await response.json();
    return { required: true, approved: body?.approved === true && body.inputHash === inputHash };
  } catch {
    // An unreachable gateway is a denial, never a pass.
    return { required: true, approved: false };
  }
}
