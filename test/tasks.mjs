import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import { connect, close, one, q } from '../src/db.js';
import { createServer } from '../src/http/server.js';
import { ensureStore, publish } from '../src/catalog.js';
import { signingKey } from '../src/tokens.js';
import { register, createSession } from '../src/identity.js';
import { install, setEnabled } from '../src/installs.js';
import { emit, deliverPending } from '../src/events.js';
import { submitTask, inputHash } from '../src/task-queue.js';
import { workTasks } from '../src/task-worker.js';

test('durable work preserves authorization and delivery across failures', { timeout: 30000 }, async t => {
  await connect();
  const servers = [];
  t.after(async () => {
    await Promise.all(servers.map(server => new Promise(resolve => {
      server.close(resolve); server.closeAllConnections();
    })));
    await close();
    delete process.env.NEXTGENT_RUNTIMES;
    delete process.env.TEST_RUNTIME_KEY;
  });
  await signingKey();
  await ensureStore({ slug: 'official', name: 'Official Store' });
  const uid = randomUUID().slice(0,8);
  const owner = await register({ name: 'Task owner', email: `tasks-${uid}@example.test`, password: 'task-testing-password', organizationName: 'Tasks ' + uid });
  const outsider = await register({ name: 'Other owner', email: `other-tasks-${uid}@example.test`, password: 'task-testing-password', organizationName: 'Other ' + uid });
  const ownerSession = await createSession(owner.user.id);
  const outsiderSession = await createSession(outsider.user.id);
  const platform = createServer().listen(0, '127.0.0.1');
  servers.push(platform); await once(platform,'listening');
  const baseUrl = `http://127.0.0.1:${platform.address().port}`;
  process.env.PLATFORM_URL = baseUrl;
  const ws = '/v1/workspaces/' + owner.workspace.id;
  const input = { title: 'Meeting reminder', body: 'Starts now' };
  const future = new Date(Date.now() + 3600000).toISOString();
  async function api(path, method = 'GET', body, status = 200, token = ownerSession.token) {
    const response = await fetch(baseUrl + path, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  const submit = (key, extra = {}) => submitTask({
    workspaceId: owner.workspace.id, userId: owner.user.id, kind: 'notification', input, idempotencyKey: uid + key, ...extra,
  });

  await t.test('concurrent duplicate requests create one task and one notification', async () => {
    const tasks = await Promise.all(Array.from({ length: 6 }, () => submit('dedupe')));
    assert.equal(new Set(tasks.map(item => item.id)).size,1);
    await Promise.all([workTasks(),workTasks(),workTasks()]);
    const count = await one('select count(*)::int as n from platform.notifications where task_id = $1',[tasks[0].id]);
    assert.equal(count.n,1);
    const orphan=await submit('orphan',{userId:null});
    await workTasks();
    assert.equal((await one('select state from platform.tasks where id=$1',[orphan.id])).state,'cancelled');
    await assert.rejects(submit('dedupe', { input: { ...input, title: 'Different' } }),error => error.status === 409);
  });

  await t.test('scheduled tasks wait, can be cancelled, and read state belongs to each user', async () => {
    const task = await submit('later',{runAt:future});
    await workTasks();
    assert.equal((await one('select state from platform.tasks where id=$1',[task.id])).state,'queued');
    await api(ws + '/tasks/' + task.id + '/cancel','POST');
    assert.equal((await one('select state from platform.tasks where id=$1',[task.id])).state,'cancelled');
    const {notifications} = await api(ws + '/notifications');
    assert.equal(notifications[0].read_at,null);
    await api(ws + '/notifications/' + notifications[0].id + '/read','POST');
    assert.ok((await api(ws + '/notifications')).notifications[0].read_at);
    await api(ws + '/notifications','GET',undefined,404,outsiderSession.token);
  });

  let appInstall;
  await t.test('an app reminder requires grants and stops when its app is disabled', async () => {
    const manifest = {
      schema_version:1,id:'task.reminders-' + uid,name:'Reminder app',version:'1.0.0',publisher:'task',
      runtime:{type:'service',base_url:'http://127.0.0.1:49999'},
      permissions:[
        {id:'tasks.schedule',reason:'Schedule reminders owned by this application.'},
        {id:'notifications.create',reason:'Deliver reminders to the workspace inbox.'},
      ],
    };
    await publish({manifest});
    appInstall = await install({workspaceId:owner.workspace.id,userId:owner.user.id,appId:manifest.id,grants:manifest.permissions.map(item=>item.id)});
    await setEnabled({workspaceId:owner.workspace.id,userId:owner.user.id,installationId:appInstall.installationId,enabled:true});
    const grant = await api('/v1/oauth/token','POST',{
      grant_type:'client_credentials',installation_id:appInstall.installationId,client_secret:appInstall.clientSecret,
    });
    const task = (await api('/v1/app/tasks','POST',{input,runAt:future,idempotencyKey:uid+'app'},202,grant.access_token)).task;
    await setEnabled({workspaceId:owner.workspace.id,userId:owner.user.id,installationId:appInstall.installationId,enabled:false});
    await q("update platform.tasks set run_at=now() where id=$1",[task.id]);
    await workTasks();
    assert.equal((await one('select state from platform.tasks where id=$1',[task.id])).state,'cancelled');
  });

  await t.test('the application lifecycle CLI uses the same permission-checked API',async()=>{
    const directory=await mkdtemp(path.join(os.tmpdir(),'nextgent-cli-'));
    t.after(()=>rm(directory,{recursive:true,force:true}));
    await mkdir(path.join(directory,'cybercheck'),{recursive:true});
    await writeFile(path.join(directory,'cybercheck','credentials.json'),JSON.stringify({
      [baseUrl]:{token:ownerSession.token},
    }),{mode:0o600});
    const result=await promisify(execFile)(process.execPath,[
      'bin/cc.mjs','app','enable','task.reminders-'+uid,'--workspace',owner.workspace.id,
    ],{env:{...process.env,CC_PLATFORM:baseUrl,XDG_CONFIG_HOME:directory}});
    assert.equal(JSON.parse(result.stdout).enabled,true);
    const target=path.join(directory,'new-app');
    await promisify(execFile)(process.execPath,[
      'bin/cc.mjs','create','app',target,'--publisher','testing','--name','Created app',
    ],{env:{...process.env,CC_PLATFORM:baseUrl}});
    const {readFile}=await import('node:fs/promises');
    assert.equal(JSON.parse(await readFile(path.join(target,'manifest.json'),'utf8')).name,'Created app');
  });

  await t.test('expired leases recover without repeating completed effects', async () => {
    const task = await submit('recovery');
    await q("update platform.tasks set state='running',lease_token=gen_random_uuid(),lease_until=now()-interval '1 second' where id=$1",[task.id]);
    await workTasks();
    assert.equal((await one('select state from platform.tasks where id=$1',[task.id])).state,'completed');
    assert.equal((await one('select count(*)::int as n from platform.notifications where task_id=$1',[task.id])).n,1);
  });

  const remote = express();
  remote.use(express.json());
  let created = 0;
  const companyId = randomUUID();
  const agentId = randomUUID();
  remote.use((req,res,next)=>{
    assert.equal(req.get('authorization'),'Bearer testing-runtime-key');
    next();
  });
  remote.post('/v1/runs',(req,res)=>{
    created++;
    assert.equal(typeof req.body.input,'string');
    assert.ok(req.get('idempotency-key'));
    if(req.body.input === 'ambiguous') return res.status(500).json({error:'internal'});
    res.status(201).json({run_id:'hermes-fixture'});
  });
  remote.get('/v1/runs/hermes-fixture',(_req,res)=>res.json({status:'completed',output:'Fixture run finished'}));
  remote.post('/api/companies/:companyId/issues',(req,res)=>{
    assert.equal(req.params.companyId,companyId);
    assert.equal(req.body.assigneeAgentId,agentId);
    res.status(201).json({id:'paperclip-fixture'});
  });
  remote.get('/api/issues/paperclip-fixture',(_req,res)=>res.json({status:'done',companyId}));
  const remoteServer = remote.listen(0,'127.0.0.1');
  servers.push(remoteServer); await once(remoteServer,'listening');
  process.env.TEST_RUNTIME_KEY = 'testing-runtime-key';
  process.env.NEXTGENT_RUNTIMES = JSON.stringify(['hermes','paperclip'].map(type=>({
    id:type,type,baseUrl:`http://127.0.0.1:${remoteServer.address().port}`,
    workspaceId:owner.workspace.id,apiKeyEnv:'TEST_RUNTIME_KEY',
    ...(type==='paperclip'?{companyId,agentId}:{}),
  })));

  await t.test('human approval binds a runtime request before one dispatch and polling',async()=>{
    for(const runtimeId of ['hermes','paperclip']){
      const runtimeInput={runtimeId,title:'Acceptance job',prompt:'Read permitted data'};
      const {task}=await api(ws+'/tasks','POST',{kind:'runtime',input:runtimeInput,idempotencyKey:uid+runtimeId},202);
      assert.equal(task.state,'awaiting_approval');
      const before=created;
      await workTasks();
      assert.equal(created,before);
      await api(ws+'/tasks/'+task.id+'/approve','POST',{inputHash:'wrong'},409);
      await api(ws+'/tasks/'+task.id+'/approve','POST',{inputHash:inputHash(runtimeInput)});
      await workTasks();
      const running=await one('select * from platform.tasks where id=$1',[task.id]);
      assert.equal(running.state,'waiting_external');
      assert.ok(running.external_id);
      await q('update platform.tasks set run_at=now() where id=$1',[task.id]);
      await workTasks();
      const result=await api(ws+'/tasks/'+task.id);
      assert.equal(result.task.state,'completed');
      assert.ok(result.history.some(item=>item.detail.approvedBy===owner.user.id));
    }
  });

  await t.test('ambiguous remote creation stops for reconciliation and does not create twice',async()=>{
    const runtimeInput={runtimeId:'hermes',title:'Ambiguous job',prompt:'ambiguous'};
    const {task}=await api(ws+'/tasks','POST',{kind:'runtime',input:runtimeInput,idempotencyKey:uid+'ambiguous'},202);
    await api(ws+'/tasks/'+task.id+'/approve','POST',{inputHash:inputHash(runtimeInput)});
    const before=created;
    await workTasks(); await workTasks();
    assert.equal(created,before+1);
    assert.equal((await api(ws+'/tasks/'+task.id)).task.state,'uncertain');
    await api(ws+'/tasks/'+task.id+'/reconcile','POST',{externalId:'hermes-fixture'});
    await workTasks();
    assert.equal((await api(ws+'/tasks/'+task.id)).task.state,'completed');
    assert.equal(created,before+1);
    await api('/v1/workspaces/'+outsider.workspace.id+'/tasks','POST',{
      kind:'runtime',input:runtimeInput,idempotencyKey:uid+'scope',
    },404,outsiderSession.token);
  });

  await t.test('subscriber failures retry independently and concurrent workers preserve completed deliveries',async()=>{
    const counts={good:0,bad:0}; let fail=true;
    const receiver=express();receiver.use(express.json());
    for(const name of ['good','bad']) receiver.post('/'+name,(req,res)=>{
      counts[name]++;
      assert.ok(req.get('idempotency-key'));assert.ok(req.body.id);
      res.sendStatus(name==='bad'&&fail?503:204);
    });
    const receiverServer=receiver.listen(0,'127.0.0.1');servers.push(receiverServer);await once(receiverServer,'listening');
    const event='test.happened';
    const base={schema_version:1,publisher:'events',version:'1.0.0',runtime:{type:'service',base_url:`http://127.0.0.1:${receiverServer.address().port}`}};
    const publisher={...base,id:'events.publisher-'+uid,name:'Emitter',permissions:[{id:'events.emit',reason:'Emit events for delivery testing.'}],events:{emits:[event]}};
    await publish({manifest:publisher});
    const emitter=await install({workspaceId:owner.workspace.id,userId:owner.user.id,appId:publisher.id,grants:['events.emit']});
    for(const name of ['good','bad']){
      const manifest={...base,id:'events.'+name+'-'+uid,name,permissions:[{id:'events.subscribe',reason:'Receive subscribed test events.'}],events:{subscribes:[{event,path:'/'+name}]}};
      await publish({manifest});
      const item=await install({workspaceId:owner.workspace.id,userId:owner.user.id,appId:manifest.id,grants:['events.subscribe']});
      await setEnabled({workspaceId:owner.workspace.id,userId:owner.user.id,installationId:item.installationId,enabled:true});
    }
    const item=await emit({workspaceId:owner.workspace.id,installationId:emitter.installationId,event,payload:{test:true}});
    await Promise.all([deliverPending(),deliverPending()]);
    assert.deepEqual(counts,{good:1,bad:1});
    fail=false;
    await q("update platform.event_deliveries set next_attempt_at=now() where event_id=$1 and state='queued'",[item.queued]);
    await Promise.all([deliverPending(),deliverPending()]);
    assert.deepEqual(counts,{good:1,bad:2});
    assert.ok((await one('select delivered_at from platform.event_outbox where id=$1',[item.queued])).delivered_at);
  });
});
