import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const base = process.env.LAUNCH_TEST_URL ?? 'http://localhost:4000';
const url = new URL(base);
if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
  throw new Error('Launch tests create synthetic records and require a loopback development deployment');
}
const stateFile = process.env.LAUNCH_STATE_FILE;
if (!stateFile) throw new Error('Set LAUNCH_STATE_FILE to a private temporary file');
const phase = process.argv[2] ?? 'create';
if (!['create', 'recover'].includes(phase)) throw new Error('Choose create or recover');
const state = phase === 'recover' ? JSON.parse(await readFile(stateFile, 'utf8')) : {
  email: `launch-${randomUUID()}@example.test`, password: 'launch-acceptance-password',
};
const launchOptions = { headless: true };
if (process.env.CHROMIUM_PATH) launchOptions.executablePath = process.env.CHROMIUM_PATH;
if (process.env.CHROMIUM_ARGS) launchOptions.args = JSON.parse(process.env.CHROMIUM_ARGS);
if ((launchOptions.args ?? []).some(arg => arg === '--disable-web-security')) {
  throw new Error('Launch browser tests require normal browser origin security');
}
const browser = await chromium.launch(launchOptions);
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1140, height: 900 } });
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', async response => {
    const path = new URL(response.url()).pathname;
    if (response.status() >= 400 && path.startsWith('/v1/') && path !== '/v1/auth/me') {
      const headers = await response.request().allHeaders();
      const error = await response.json().catch(() => null);
      console.error('API failure', response.status(), path, 'origin', headers.origin ?? 'absent', 'site', headers['sec-fetch-site'] ?? 'absent', 'code', error?.error?.code, 'message', error?.error?.message);
    }
  });
  await page.goto(base + '/node/');
  if (phase === 'create') {
    await page.getByRole('button', { name: 'Create account' }).click();
    const form = page.locator('#register');
    await form.getByLabel('Name', { exact: true }).fill('Launch Test Owner');
    await form.getByLabel('Workspace name').fill('Launch Test Workspace');
    await form.getByLabel('Email').fill(state.email);
    await form.getByLabel('Password').fill(state.password);
    await form.getByRole('button', { name: 'Create workspace' }).click();
  } else {
    const form = page.locator('#sign-in');
    await form.getByLabel('Email').fill(state.email);
    await form.getByLabel('Password').fill(state.password);
    await form.getByRole('button', { name: 'Sign in', exact: true }).click();
  }
  await page.getByRole('heading', { name: 'Applications', exact: true }).waitFor();
  state.workspaceId = await page.locator('#workspaces').inputValue();
  if (phase === 'create') {
    const response = await page.request.post(base + '/v1/workspaces/' + state.workspaceId + '/secrets', {
      headers: { origin: base },
      data: { name: 'launch-fixture', value: 'launch-secret-fixture' },
    });
    assert.equal(response.status(), 201);
  } else {
    const response = await page.request.get(base + '/v1/workspaces/' + state.workspaceId + '/secrets');
    assert.equal(response.status(), 200);
    assert.ok((await response.json()).secrets.some(item => item.name === 'launch-fixture'));
  }
  for (const name of ['Business CRM', 'Personal Notes', 'Smart Calendar']) {
    const card = page.locator('article').filter({ has: page.getByRole('heading', { name, exact: true }) });
    if (phase === 'create') {
      await card.getByRole('button', { name: 'Install', exact: true }).click();
      await card.getByRole('button', { name: 'Confirm installation' }).waitFor();
      for (const box of await card.getByRole('checkbox').all()) await box.check();
      await card.getByRole('button', { name: 'Confirm installation' }).click();
    }
    await card.getByRole('button', { name: 'Open ' + name }).click();
    const frame = page.frameLocator(`iframe[title="${name}"]`);
    if (name === 'Business CRM') {
      if (phase === 'create') {
        await frame.getByLabel('Name').fill('Launch Customer');
        await frame.getByLabel('Email').fill('launch-customer@example.test');
        await frame.getByRole('button', { name: 'Save contact' }).click();
      }
      await frame.getByText('Launch Customer', { exact: false }).waitFor();
    }
    if (name === 'Personal Notes') {
      if (phase === 'create') {
        await frame.getByLabel('Title').fill('Launch persistence note');
        await frame.getByLabel('Note', { exact: true }).fill('Retain this across restart and database recovery.');
        await frame.getByRole('button', { name: 'Save note' }).click();
        await frame.getByLabel('File (up to 256 KiB)').setInputFiles({
          name: 'launch-note.txt', mimeType: 'text/plain', buffer: Buffer.from('Launch attachment bytes'),
        });
        await frame.getByRole('button', { name: 'Upload file' }).click();
      }
      await frame.getByText('Launch persistence note', { exact: false }).waitFor();
      await frame.getByRole('button', { name: 'launch-note.txt' }).waitFor();
      const downloadPromise = page.waitForEvent('download');
      await frame.getByRole('button', { name: 'launch-note.txt' }).click();
      const download = await downloadPromise;
      const chunks = [];
      for await (const chunk of await download.createReadStream()) chunks.push(chunk);
      assert.equal(Buffer.concat(chunks).toString('utf8'), 'Launch attachment bytes');
    }
    if (name === 'Smart Calendar') {
      if (phase === 'create') {
        await frame.getByLabel('Title').fill('Launch event reminder');
        const localStart = await page.evaluate(() => {
          const date = new Date(Date.now() - 60000);
          date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
          return date.toISOString().slice(0, 16);
        });
        await frame.getByLabel('Starts').fill(localStart);
        await frame.getByRole('button', { name: 'Add event' }).click();
      }
      await frame.getByText('Launch event reminder', { exact: false }).waitFor();
      await frame.getByText('Shared contacts').click();
      await frame.getByText('Launch Customer', { exact: true }).waitFor();
    }
    console.log(`${phase}: ${name} passed`);
  }
  await page.getByRole('button', { name: 'Tasks', exact: true }).click();
  await page.getByRole('heading', { name: 'Launch event reminder' }).waitFor();
  // Wait on the running worker's visible result rather than forcing task execution from the test.
  const deadline = Date.now() + 20000;
  await page.getByRole('button', { name: 'Notifications', exact: true }).click();
  for (;;) {
    try {
      await page.getByRole('heading', { name: 'Launch event reminder' }).waitFor({ timeout: 1000 });
      break;
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
      if (Date.now() > deadline) throw new Error('The background worker did not deliver the reminder');
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    }
  }
  if (phase === 'create') {
    await page.getByRole('button', { name: 'Mark read' }).click();
    await page.getByRole('button', { name: 'Devices', exact: true }).click();
    await page.locator('#panel').getByLabel('Name', { exact: true }).fill('Launch device');
    await page.getByRole('button', { name: 'Register', exact: true }).click();
    await page.getByText('Copy this credential now.', { exact: false }).waitFor();
    state.deviceToken = await page.locator('#panel pre').textContent();
  } else {
    assert.equal(await page.getByRole('button', { name: 'Mark read' }).count(), 0);
  }
  const heartbeat = await fetch(base + '/v1/devices/heartbeat', {
    method: 'POST', headers: { authorization: 'Bearer ' + state.deviceToken },
  });
  assert.equal(heartbeat.status, 200);
  if (phase === 'create') await writeFile(stateFile, JSON.stringify(state), { mode: 0o600 });
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log(`${phase}: reminder, read state, device credential and sign-out passed`);
} finally {
  await browser.close();
}
