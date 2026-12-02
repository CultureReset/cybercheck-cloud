import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { connect,close } from '../src/db.js';
import { createServer } from '../src/http/server.js';
import { register,createSession } from '../src/identity.js';

test('HTTP request boundaries preserve session authority', async t => {
  await connect();
  const owner=await register({name:'Boundary tester',email:randomUUID()+'@example.test',password:'boundary-test-password',organizationName:'Boundary'});
  const session=await createSession(owner.user.id);
  const server=createServer().listen(0,'127.0.0.1');await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port;process.env.PLATFORM_URL=base;
  t.after(async()=>{await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});await close();});
  const cookie='cc_session='+session.token;
  const body={label:'Browser device',kind:'device'};
  const path=base+'/v1/workspaces/'+owner.workspace.id+'/devices';
  await t.test('malformed and oversized JSON return client errors',async()=>{
    const malformed=await fetch(base+'/v1/auth/sign-in',{method:'POST',headers:{'content-type':'application/json'},body:'{'});
    assert.equal(malformed.status,400);
    assert.equal((await malformed.json()).error.code,'invalid_body');
    const large=await fetch(base+'/v1/auth/sign-in',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({value:'x'.repeat(1024*1024+1)})});
    assert.equal(large.status,413);
  });
  await t.test('a foreign origin cannot use a browser session to mutate a workspace',async()=>{
    for(const origin of [undefined,'http://untrusted.example']){
      const response=await fetch(path,{method:'POST',headers:{cookie,'content-type':'application/json',...(origin?{origin}:{})},body:JSON.stringify(body)});
      assert.equal(response.status,403);
    }
    const response=await fetch(path,{method:'POST',headers:{cookie,origin:base,'content-type':'application/json'},body:JSON.stringify(body)});
    assert.equal(response.status,201);
    const sameOrigin=await fetch(path,{method:'POST',headers:{cookie,'sec-fetch-site':'same-origin','content-type':'application/json'},body:JSON.stringify(body)});
    assert.equal(sameOrigin.status,201);
    const foreign=await fetch(path,{method:'POST',headers:{cookie,origin:'null','sec-fetch-site':'same-site','content-type':'application/json'},body:JSON.stringify(body)});
    assert.equal(foreign.status,403);
  });
  await t.test('an explicit bearer client remains supported without browser origin headers',async()=>{
    const response=await fetch(path,{method:'POST',headers:{authorization:'Bearer '+session.token,'content-type':'application/json'},body:JSON.stringify(body)});
    assert.equal(response.status,201);
  });
});
