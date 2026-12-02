import { mountSurface } from '/sdk/host.js';

const element = id => document.getElementById(id);
const panel = element('panel');
const status = element('status');
const workspaceList = element('workspaces');
let workspaces = [];
let view = 'apps';
let opened;
let renderVersion = 0;
const isAdmin = () => ['owner', 'admin'].includes(workspaces.find(w => w.id === workspaceList.value)?.role);
const route = path => `/v1/workspaces/${workspaceList.value}${path}`;

async function api(path, method = 'GET', body) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const parsed = await res.json();
  if (!res.ok) {
    const error = new Error(parsed.error?.message ?? 'Request failed');
    error.status = res.status;
    throw error;
  }
  return parsed;
}

function node(tag, text) {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  return item;
}

function button(text, action) {
  const item = node('button', text);
  item.type = 'button';
  item.addEventListener('click', async () => {
    status.textContent = '';
    item.disabled = true;
    try { await action(); } catch (error) { status.textContent = error.message; }
    finally { item.disabled = false; }
  });
  return item;
}

function field(label, name, tag = 'input') {
  const item = node('label', label);
  const input = node(tag);
  input.name = name;
  input.required = true;
  item.append(input);
  return item;
}

function formSubmit(form, action) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    status.textContent = '';
    const submit = form.querySelector('button:not([type=button])');
    submit.disabled = true;
    try { await action(Object.fromEntries(new FormData(form))); }
    catch (error) { status.textContent = error.message; }
    finally { submit.disabled = false; }
  });
}

function showAuth(authenticated) {
  renderVersion++;
  opened?.destroy();
  opened = undefined;
  panel.replaceChildren();
  element('auth').hidden = authenticated;
  element('workspace').hidden = !authenticated;
  element('sign-out').hidden = !authenticated;
  if (!authenticated) {
    element('register').hidden = true;
    element('sign-in').hidden = false;
    element('register').reset();
    element('sign-in').reset();
  }
}

async function session() {
  try {
    const me = await api('/v1/auth/me');
    workspaces = me.workspaces;
    workspaceList.replaceChildren(...workspaces.map(workspace => {
      const option = node('option', workspace.name);
      option.value = workspace.id;
      return option;
    }));
    showAuth(true);
    await render();
  } catch (error) {
    if (error.status !== 401) status.textContent = error.message;
    showAuth(false);
  }
}

async function render() {
  const version = ++renderVersion;
  opened?.destroy();
  opened = undefined;
  panel.replaceChildren();
  for (const item of document.querySelectorAll('nav button')) {
    item.setAttribute('aria-current', String(item.dataset.view === view));
    item.hidden = !['apps', 'notifications'].includes(item.dataset.view) && !isAdmin();
  }
  if (!workspaceList.value) {
    panel.append(node('p', 'No active workspace.'));
    return;
  }
  try {
    const content = await ({ apps: appsView, devices: devicesView, models: modelsView, tasks: tasksView, notifications: notificationsView })[view]();
    if (version === renderVersion) panel.replaceChildren(content);
  } catch (error) {
    if (version === renderVersion) status.textContent = error.message;
  }
}

async function appsView() {
  const [{ apps }, { installations }] = await Promise.all([
    api(`/v1/catalog/apps?workspace=${workspaceList.value}`),
    api(route('/installations')),
  ]);
  const byApp = new Map(installations.map(item => [item.app_id, item]));
  const list = node('div');
  list.className = 'cards';
  for (const app of apps) {
    const install = byApp.get(app.id);
    const card = node('article');
    const controls = node('div');
    controls.className = 'actions';
    card.append(node('h3', app.name), node('p', app.summary ?? ''), controls);
    if (install?.enabled) {
      for (const surface of install.surfaces.filter(item => item.enabled && item.kind === 'dashboard')) {
        controls.append(button(`Open ${surface.title ?? app.name}`, () => {
          opened?.destroy();
          const path = route(`/installations/${install.id}/surfaces/${surface.surface_id}/handoff`);
          opened = mountSurface(element('surface'), { title: app.name, handoff: () => api(path, 'POST') });
          element('surface').scrollIntoView({ block: 'nearest' });
        }));
      }
    }
    if (isAdmin() && !install) controls.append(button('Install', () => consent(card, app)));
    if (isAdmin() && install) {
      const path = route(`/installations/${install.id}`);
      controls.append(button(install.enabled ? 'Disable' : 'Enable', async () => {
        await api(path + '/enabled', 'POST', { enabled: !install.enabled });
        await render();
      }));
      if (install.updateAvailable) controls.append(button('Upgrade', () => consent(card, app, install)));
      controls.append(button('Remove', async () => {
        if (!confirm(`Remove ${app.name} from this workspace and keep its records?`)) return;
        await api(path, 'DELETE');
        await render();
      }));
    }
    list.append(card);
  }
  const section = node('section');
  section.append(node('h2', 'Applications'), apps.length ? list : node('p', 'No applications have been published.'));
  return section;
}

async function consent(card, app, install) {
  if (card.querySelector('form')) return;
  const detail = await api(`/v1/catalog/apps/${encodeURIComponent(app.id)}?workspace=${workspaceList.value}`);
  const form = node('form');
  if (detail.permissions.length) form.append(node('p', 'Allow these permissions for this workspace.'));
  for (const item of detail.permissions) {
    const label = node('label');
    const input = node('input');
    input.type = 'checkbox';
    input.name = item.permission_id;
    input.required = !item.optional;
    input.checked = Boolean(install?.permissions.some(permission => permission.permission_id === item.permission_id));
    label.append(input, node('span', item.reason));
    form.append(label);
  }
  const submit = node('button', install ? 'Apply upgrade' : 'Confirm installation');
  submit.type = 'submit';
  form.append(submit, button('Cancel', () => form.remove()));
  card.append(form);
  formSubmit(form, async values => {
    const grants = Object.keys(values);
    if (install) {
      await api(route(`/installations/${install.id}/update`), 'POST', { grants });
    } else {
      const result = await api(route('/installations'), 'POST', { appId: app.id, grants });
      await api(route(`/installations/${result.installationId}/enabled`), 'POST', { enabled: true });
    }
    await render();
  });
}

async function devicesView() {
  const [{ devices }, { tasks }] = await Promise.all([api(route('/devices')), api(route('/agent-reads'))]);
  const section = node('section');
  const form = node('form');
  const kind = field('Type', 'kind', 'select');
  for (const type of ['device', 'agent']) {
    const option = node('option', type === 'device' ? 'Device' : 'Agent client');
    option.value = type;
    kind.firstElementChild.append(option);
  }
  const scope = field('Allowed capabilities (comma-separated)', 'capabilities');
  scope.firstElementChild.required = false;
  scope.hidden = true;
  kind.firstElementChild.addEventListener('change', event => { scope.hidden = event.target.value !== 'agent'; });
  const submit = node('button', 'Register');
  submit.type = 'submit';
  form.append(field('Name', 'label'), kind, scope, submit);
  formSubmit(form, async values => {
    const result = await api(route('/devices'), 'POST', {
      ...values,
      capabilities: values.kind === 'agent' ? values.capabilities.split(',').map(id => id.trim()).filter(Boolean) : [],
    });
    await render();
    if (view === 'devices') panel.append(node('p', 'Copy this credential now. It is displayed once.'), node('pre', result.token));
  });
  section.append(node('h2', 'Devices'), form);
  for (const device of devices) {
    const row = node('p', `${device.label} · ${device.kind}${device.revoked_at ? ' · Revoked' : ' '}`);
    if (!device.revoked_at) row.append(button('Revoke', async () => {
      await api(route(`/devices/${device.id}`), 'DELETE');
      await render();
    }));
    section.append(row);
  }
  if (tasks.length) {
    section.append(node('h3', 'Agent read history'));
    for (const task of tasks) section.append(node('p', `${task.capability} · ${task.status} · ${new Date(task.created_at).toLocaleString()}`));
  }
  return section;
}

async function modelsView() {
  const { models } = await api(route('/models'));
  const section = node('section');
  section.append(node('h2', 'Models'));
  if (!models.length) {
    section.append(node('p', 'There are no model providers configured for this workspace.'));
    return section;
  }
  const form = node('form');
  const model = field('Model', 'model', 'select');
  for (const provider of models) {
    const option = node('option', `${provider.label} · ${provider.profile}`);
    option.value = provider.id;
    model.firstElementChild.append(option);
  }
  const submit = node('button', 'Send');
  submit.type = 'submit';
  const output = node('pre');
  output.setAttribute('aria-live', 'polite');
  form.append(model, field('Prompt', 'prompt', 'textarea'), submit);
  formSubmit(form, async values => {
    output.textContent = 'Waiting for the model…';
    try {
      const result = await api(route(`/models/${encodeURIComponent(values.model)}/complete`), 'POST', { prompt: values.prompt });
      output.textContent = result.text;
    } catch (error) {
      output.textContent = '';
      throw error;
    }
  });
  section.append(form, output);
  return section;
}

async function tasksView() {
  const [{ tasks }, { runtimes }] = await Promise.all([api(route('/tasks')), api(route('/runtimes'))]);
  const section = node('section');
  section.append(node('h2', 'Tasks'), button('Refresh', render));
  if (runtimes.length) {
    const form = node('form');
    const select = field('Agent service', 'runtimeId', 'select');
    for (const runtime of runtimes) {
      const option = node('option', runtime.label);
      option.value = runtime.id;
      select.firstElementChild.append(option);
    }
    const submit = node('button', 'Prepare request');
    submit.type = 'submit';
    form.append(select, field('Title', 'title'), field('Request', 'prompt', 'textarea'), submit);
    formSubmit(form, async input => {
      await api(route('/tasks'), 'POST', { kind: 'runtime', input, idempotencyKey: crypto.randomUUID() });
      await render();
    });
    section.append(form);
  } else {
    section.append(node('p', 'No agent services are configured for this workspace.'));
  }
  for (const task of tasks) {
    const card = node('article');
    card.append(node('h3', task.input.title ?? task.input.capability ?? task.kind),
      node('p', task.state.replaceAll('_', ' ')));
    if (task.state === 'awaiting_approval') {
      card.append(node('pre', task.input.prompt));
      card.append(button('Approve this request', async () => {
        await api(route(`/tasks/${task.id}/approve`), 'POST', { inputHash: task.inputHash });
        await render();
      }));
    }
    if (['queued', 'awaiting_approval'].includes(task.state)) {
      card.append(button('Cancel', async () => {
        await api(route(`/tasks/${task.id}/cancel`), 'POST');
        await render();
      }));
    }
    if (task.error_code) card.append(node('p', task.error_code.replaceAll('_', ' ')));
    if (task.result) card.append(node('pre', JSON.stringify(task.result, null, 2)));
    section.append(card);
  }
  if (!tasks.length) section.append(node('p', 'No tasks yet.'));
  return section;
}

async function notificationsView() {
  const { notifications } = await api(route('/notifications'));
  const section = node('section');
  section.append(node('h2', 'Notifications'), button('Refresh', render));
  for (const notification of notifications) {
    const card = node('article');
    card.append(node('h3', notification.title), node('p', notification.body),
      node('p', new Date(notification.created_at).toLocaleString()));
    if (!notification.read_at) card.append(button('Mark read', async () => {
      await api(route(`/notifications/${notification.id}/read`), 'POST');
      await render();
    }));
    section.append(card);
  }
  if (!notifications.length) section.append(node('p', 'No notifications yet.'));
  return section;
}

formSubmit(element('sign-in'), async values => { await api('/v1/auth/sign-in', 'POST', values); await session(); });
formSubmit(element('register'), async values => { await api('/v1/auth/register', 'POST', values); await session(); });
element('show-register').onclick = () => { element('register').hidden = false; element('sign-in').hidden = true; };
element('show-sign-in').onclick = () => { element('register').hidden = true; element('sign-in').hidden = false; };
element('sign-out').onclick = async () => {
  try { await api('/v1/auth/sign-out', 'POST'); showAuth(false); }
  catch (error) { status.textContent = error.message; }
};
for (const item of document.querySelectorAll('nav button')) item.onclick = () => { view = item.dataset.view; void render(); };
workspaceList.onchange = () => { if (!isAdmin()) view = 'apps'; void render(); };
await session();
