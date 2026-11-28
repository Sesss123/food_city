import assert from 'node:assert/strict';
const base=process.env.API_URL ?? 'http://localhost:3000';
for(const path of ['/api/v1/health/live','/api/v1/health/ready']) {
 const response=await fetch(base+path);assert.equal(response.status,200,path);
 assert.equal((await response.json()).status,'ok');
 assert.match(response.headers.get('x-correlation-id'),/^[a-zA-Z0-9-]{1,64}$/);
}
const unauthorized=await fetch(base+'/api/v1/identity/me');assert.equal(unauthorized.status,401);
assert.equal((await unauthorized.json()).code,'HTTP_401');
const deniedCors=await fetch(base+'/api/v1/health/live',{headers:{Origin:'https://untrusted.example'}});
assert.equal(deniedCors.headers.get('access-control-allow-origin'),null);
const allowedCors=await fetch(base+'/api/v1/health/live',{headers:{Origin:'http://localhost:5173','x-correlation-id':'integration-check'}});
assert.equal(allowedCors.headers.get('access-control-allow-origin'),'http://localhost:5173');
assert.equal(allowedCors.headers.get('x-correlation-id'),'integration-check');
console.log('PASS: live, readiness, correlation, authorization, allowed and denied CORS');
