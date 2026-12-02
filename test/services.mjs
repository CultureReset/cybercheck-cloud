import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { connect, close, one } from '../src/db.js';
import { register, createSession } from '../src/identity.js';
import { createServer } from '../src/http/server.js';
import { resolveSecret } from '../src/secrets.js';

test('identity linking, encrypted credentials and private artifacts', {timeout:20000}, async t => {
  await connect();
  const servers=[];
  t.after(async()=>{
    await Promise.all(servers.map(server=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();})));
    await close();
    delete process.env.NEXTGENT_SECRET_KEY;
    delete process.env.NEXTGENT_IDENTITY_PROVIDERS;
    delete process.env.NEXTGENT_CONNECTORS;
    delete process.env.CONNECTOR_TEST_KEY;
  });
  const suffix=randomUUID();
  const user=await register({name:'Services',email:suffix+'@example.test',password:'service-testing-password',organizationName:'Services '+suffix});
  const second=await register({name:'Second',email:'second-'+suffix+'@example.test',password:'service-testing-password',organizationName:'Second '+suffix});
  const session=await createSession(user.user.id);
  const secondSession=await createSession(second.user.id);
  const server=createServer().listen(0,'127.0.0.1');servers.push(server);await once(server,'listening');
  const platform='http://127.0.0.1:'+server.address().port;
  const ws='/v1/workspaces/'+user.workspace.id;
  async function api(path,method='GET',body,status=200,token=session.token){
    const response=await fetch(platform+path,{
      method,headers:{'content-type':'application/json',authorization:'Bearer '+token},
      body:body===undefined?undefined:JSON.stringify(body),
    });
    assert.equal(response.status,status,method+' '+path);
    return response.headers.get('content-type')?.includes('application/octet-stream') ? Buffer.from(await response.arrayBuffer()) : response.json();
  }
  const keys=await generateKeyPair('RS256');
  const jwk={...await exportJWK(keys.publicKey),kid:'test-key',alg:'RS256',use:'sig'};
  const identity=express();
  identity.get('/jwks',(_req,res)=>res.json({keys:[jwk]}));
  const identityServer=identity.listen(0,'127.0.0.1');servers.push(identityServer);await once(identityServer,'listening');
  const issuer='http://127.0.0.1:'+identityServer.address().port;
  process.env.NEXTGENT_IDENTITY_PROVIDERS=JSON.stringify([{id:'test-issuer',issuer,audience:'authenticated',jwksUrl:issuer+'/jwks'}]);
  const jwt=(subject,audience='authenticated')=>new SignJWT({email:user.user.email}).setProtectedHeader({alg:'RS256',kid:'test-key'})
    .setIssuer(issuer).setSubject(subject).setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(keys.privateKey);
  const external=await jwt('external-owner');
  await t.test('external login requires an explicit proven link and verifies audience',async()=>{
    await api('/v1/auth/exchange-external','POST',{providerId:'test-issuer',token:external},401);
    await api('/v1/auth/link-external','POST',{providerId:'test-issuer',token:external},201);
    const exchanged=await api('/v1/auth/exchange-external','POST',{providerId:'test-issuer',token:external});
    assert.equal(exchanged.user.id,user.user.id);
    const me=await api('/v1/auth/me','GET',undefined,200,exchanged.session.token);
    assert.equal(me.user.id,user.user.id);
    await api('/v1/auth/exchange-external','POST',{providerId:'test-issuer',token:await jwt('external-owner','other-service')},401);
    await api('/v1/auth/link-external','POST',{providerId:'test-issuer',token:external},409,secondSession.token);
    // A verified token carrying the same email has no authority to claim an existing account.
    await api('/v1/auth/exchange-external','POST',{providerId:'test-issuer',token:await jwt('unlinked-subject')},401);
    await api('/v1/auth/unlink-external','POST',{providerId:'test-issuer'});
    await api('/v1/auth/exchange-external','POST',{providerId:'test-issuer',token:external},401);
  });
  await t.test('credential values are encrypted, tenant-bound and omitted from API reads',async()=>{
    await api(ws+'/secrets','POST',{name:'model-key',value:'private-test-value'},503);
    process.env.NEXTGENT_SECRET_KEY='a'.repeat(64);
    await api(ws+'/secrets','POST',{name:'model-key',value:'private-test-value'},201);
    const stored=await one('select ciphertext,nonce,tag from platform.secrets where workspace_id=$1 and name=$2',[user.workspace.id,'model-key']);
    assert.ok(!stored.ciphertext.includes(Buffer.from('private-test-value')));
    assert.equal(await resolveSecret(user.workspace.id,'model-key'),'private-test-value');
    assert.equal(await resolveSecret(second.workspace.id,'model-key'),null);
    const listed=JSON.stringify(await api(ws+'/secrets'));
    assert.ok(!listed.includes('private-test-value'));assert.ok(!listed.includes('ciphertext'));
    await api(ws+'/secrets','GET',undefined,404,secondSession.token);
    await api(ws+'/secrets/model-key','DELETE');
    assert.equal(await resolveSecret(user.workspace.id,'model-key'),null);
  });
  await t.test('files preserve bytes across reconnect and reject cross-tenant reads',async()=>{
    const bytes=Buffer.from('Private note attachment\n');
    const {file}=await api(ws+'/files','POST',{name:'notes.txt',base64:bytes.toString('base64')},201);
    assert.deepEqual(await api(ws+'/files/'+file.id),bytes);
    await api(ws+'/files/'+file.id,'GET',undefined,404,secondSession.token);
    await api('/v1/workspaces/'+second.workspace.id+'/files/'+file.id,'GET',undefined,404,secondSession.token);
    await api(ws+'/files','POST',{name:'../escape',base64:'eA=='},400);
    await api(ws+'/files','POST',{name:'bad',base64:'not-base64'},400);
    await close();await connect();
    assert.deepEqual(await api(ws+'/files/'+file.id),bytes);
    const exported=await api(ws+'/export');
    assert.equal(exported.schemaVersion,1);
    assert.equal(exported.workspace.id,user.workspace.id);
    assert.equal(exported.files[0].content,bytes.toString('base64'));
    assert.equal(exported.secrets,undefined);
    await api(ws+'/export','GET',undefined,404,secondSession.token);
  });
  await t.test('MCP connectors enforce tenant mapping, operator allowlists and remote read-only declarations',async()=>{
    const remote=express();remote.use(express.json());
    let readOnly=true;let calls=0;
    remote.all('/mcp',async(req,res)=>{
      if(req.get('authorization')!=='Bearer test-connector-key') return res.sendStatus(401);
      const server=new Server({name:'knowledge-fixture',version:'1.0.0'},{capabilities:{tools:{}}});
      server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[{
        name:'search',description:'Search fixture',inputSchema:{type:'object',properties:{query:{type:'string'}}},
        annotations:{readOnlyHint:readOnly},
      }]}));
      server.setRequestHandler(CallToolRequestSchema,async({params})=>{
        calls++;
        return {content:[{type:'text',text:'Source-backed fixture result for '+params.arguments.query}]};
      });
      const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
      res.once('close',()=>void server.close());
      await server.connect(transport);
      await transport.handleRequest(req,res,req.body);
    });
    const remoteServer=remote.listen(0,'127.0.0.1');servers.push(remoteServer);await once(remoteServer,'listening');
    process.env.CONNECTOR_TEST_KEY='test-connector-key';
    process.env.NEXTGENT_CONNECTORS=JSON.stringify([{
      id:'knowledge',workspaceId:user.workspace.id,url:'http://127.0.0.1:'+remoteServer.address().port+'/mcp',
      apiKeyEnv:'CONNECTOR_TEST_KEY',readTools:[{name:'search',capability:'knowledge.search'}],
    }]);
    const path=ws+'/connectors/knowledge/read';
    const result=await api(path,'POST',{capability:'knowledge.search',arguments:{query:'customer'}});
    assert.match(result.content[0].text,/customer/);
    await api(path,'POST',{capability:'knowledge.delete',arguments:{}},403);
    assert.equal(calls,1);
    await api('/v1/workspaces/'+second.workspace.id+'/connectors/knowledge/read','POST',{
      capability:'knowledge.search',arguments:{},
    },404,secondSession.token);
    readOnly=false;
    await api(path,'POST',{capability:'knowledge.search',arguments:{}},403);
    assert.equal(calls,1);
  });

  await t.test('the Python SDK reaches the authorized task and notification APIs',async()=>{
    const code = "import os,sys; sys.path.insert(0, 'sdk/python'); from nextgent import Client; c=Client(os.environ['SDK_URL'],os.environ['SDK_TOKEN'],os.environ['SDK_WORKSPACE']); print(len(c.tasks()),len(c.notifications()))";
    const result=await promisify(execFile)('python3',['-c',code],{env:{
      ...process.env,SDK_URL:platform,SDK_TOKEN:session.token,SDK_WORKSPACE:user.workspace.id,
    }});
    assert.match(result.stdout,/^0 0\s*$/);
  });

});
