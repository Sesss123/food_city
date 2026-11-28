import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as netServer } from "node:net";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createAuthClient } from "./lib/e2e-auth-client.mjs";
import { totp } from "./lib/e2e-totp.mjs";
import { cleanupServices, migrateDatabase, runCommand, startApiProcess, startServices, stopOwnedProcess } from "./lib/native-test-lifecycle.mjs";

const root=fileURLToPath(new URL("..",import.meta.url)), temp=mkdtempSync(join(tmpdir(),"retail-client-cert-e2e-"));
const {Client}=createRequire(join(root,"apps/api/package.json"))("pg");
const secret=()=>randomBytes(32).toString("hex"), database="retail_test", orgCode=`p0-03a-${secret().slice(0,10)}`;
const env={NODE_ENV:"test",MFA_ENABLED:"true",NATIVE_ACCEPTANCE_MULTI_ORG:"1",POSTGRES_USER:"retail_test",POSTGRES_DB:database,POSTGRES_PASSWORD:secret(),POSTGRES_PORT:"0",REDIS_PASSWORD:secret(),REDIS_PORT:"0",IDENTITY_CSRF_KEY:secret(),IDENTITY_MFA_KEY:secret(),IDENTITY_AUDIT_KEY:secret(),BOOTSTRAP_ORG_CODE:orgCode,BOOTSTRAP_ORG_NAME:"Client certificate acceptance",BOOTSTRAP_OWNER_EMAIL:"owner@client-cert.test",BOOTSTRAP_OWNER_PASSWORD:`Owner_${secret()}`,BOOTSTRAP_SECOND_OWNER_EMAIL:"owner2@client-cert.test",BOOTSTRAP_SECOND_OWNER_PASSWORD:`Owner2_${secret()}`};
const envFile=join(temp,"compose.env");writeFileSync(envFile,Object.entries(env).filter(([k])=>/^(POSTGRES|REDIS)_/.test(k)).map(([k,v])=>`${k}=${v}`).join("\n"),{mode:0o600});
const compose=["--env-file",envFile,"-f","infrastructure/compose.yaml","-p",`retail-client-cert-${randomUUID().slice(0,8)}`];
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const freePort=async()=>{const server=netServer();await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));const port=server.address().port;await new Promise(resolve=>server.close(resolve));return port;};
const openssl=process.env.OPENSSL_PATH??(process.platform==="win32"?"C:/Program Files/Git/usr/bin/openssl.exe":"openssl");
const runOpenSsl=args=>execFileSync(openssl,args,{cwd:temp,stdio:"ignore"});
function issueClientCertificate(name,days=1){
  const key=`${name}.key`,csr=`${name}.csr`,certificate=`${name}.crt`,ext=`${name}.ext`;
  runOpenSsl(["req","-newkey","rsa:2048","-nodes","-keyout",key,"-out",csr,"-subj",`/CN=${name}`]);
  writeFileSync(join(temp,ext),"basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=clientAuth\n");
  runOpenSsl(["x509","-req","-in",csr,"-CA","ca.crt","-CAkey","ca.key","-CAcreateserial","-out",certificate,"-days",String(days),"-extfile",ext]);
  return {key:readFileSync(join(temp,key),"utf8"),certificate:readFileSync(join(temp,certificate),"utf8")};
}
async function mtls(url,ca,identity,{method="GET",body}={}){
  return new Promise((resolve,reject)=>{
    const request=httpsRequest(url,{method,ca,cert:identity.certificate,key:identity.key,rejectUnauthorized:true,headers:body?{"content-type":"application/json"}:{}},response=>{
      const chunks=[];response.on("data",chunk=>chunks.push(chunk));response.on("end",()=>{const text=Buffer.concat(chunks).toString();let value=null;try{value=text?JSON.parse(text):null;}catch{}resolve({status:response.statusCode,body:value,raw:text});});
    });request.on("error",reject);if(body)request.write(JSON.stringify(body));request.end();
  });
}
async function assertTlsHandshakeRejected(url,ca,identity,label){
  let failure;
  try{await mtls(url,ca,identity);}catch(error){failure=error;}
  assert.ok(failure,`${label} certificate must fail during TLS handshake, before HTTP`);
  return failure.code??failure.name;
}
let api,db,provisioned=false;
try{
  // Disposable CA, TLS server identity and two rotating client identities.
  runOpenSsl(["req","-x509","-newkey","rsa:2048","-nodes","-keyout","ca.key","-out","ca.crt","-days","2","-subj","/CN=RetailNex Disposable Client CA"]);
  runOpenSsl(["req","-newkey","rsa:2048","-nodes","-keyout","server.key","-out","server.csr","-subj","/CN=127.0.0.1"]);
  writeFileSync(join(temp,"server.ext"),"basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n");
  runOpenSsl(["x509","-req","-in","server.csr","-CA","ca.crt","-CAkey","ca.key","-CAcreateserial","-out","server.crt","-days","1","-extfile","server.ext"]);
  const first=issueClientCertificate("branch-edge-a"),replacement=issueClientCertificate("branch-edge-b"),expired=issueClientCertificate("branch-edge-expired",0),untrustedCaKey="untrusted-ca.key",untrustedCa="untrusted-ca.crt";
  runOpenSsl(["req","-x509","-newkey","rsa:2048","-nodes","-keyout",untrustedCaKey,"-out",untrustedCa,"-days","2","-subj","/CN=Untrusted CA"]);
  const untrustedIdentity=(()=>{
    runOpenSsl(["req","-newkey","rsa:2048","-nodes","-keyout","untrusted.key","-out","untrusted.csr","-subj","/CN=untrusted-client"]);
    writeFileSync(join(temp,"untrusted.ext"),"basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=clientAuth\n");
    runOpenSsl(["x509","-req","-in","untrusted.csr","-CA",untrustedCa,"-CAkey",untrustedCaKey,"-CAcreateserial","-out","untrusted.crt","-days","1","-extfile","untrusted.ext"]);
    return {key:readFileSync(join(temp,"untrusted.key"),"utf8"),certificate:readFileSync(join(temp,"untrusted.crt"),"utf8")};
  })();
  const ca=readFileSync(join(temp,"ca.crt"),"utf8"),ports=startServices(compose,env,root);
  env.DATABASE_URL=`postgresql://${env.POSTGRES_USER}:${env.POSTGRES_PASSWORD}@127.0.0.1:${ports.postgres}/${database}`;
  env.REDIS_URL=`redis://:${env.REDIS_PASSWORD}@127.0.0.1:${ports.redis}`;
  migrateDatabase(env,root);runCommand("pnpm",["security:bootstrap"],env,root);
  const fixturePath=join(temp,"fixture.json");runCommand("pnpm",["--filter","@retail/api","exec","tsx","src/identity/native-provision.ts"],{...env,NATIVE_FIXTURE_FILE:fixturePath},root);
  const fixture=JSON.parse(readFileSync(fixturePath,"utf8"));env.PORT=String(await freePort());env.CORS_ORIGINS=`http://127.0.0.1:${env.PORT}`;env.BRANCH_SYNC_MTLS_PORT=String(await freePort());env.BRANCH_SYNC_MTLS_KEY=readFileSync(join(temp,"server.key"),"utf8");env.BRANCH_SYNC_MTLS_CERT=readFileSync(join(temp,"server.crt"),"utf8");env.BRANCH_SYNC_CLIENT_CA=ca;
  const origin=`http://127.0.0.1:${env.PORT}`,mtlsOrigin=`https://127.0.0.1:${env.BRANCH_SYNC_MTLS_PORT}`;api=await startApiProcess(env,root);
  const admin=createAuthClient(origin,origin);await admin.authenticate({organization:orgCode,email:fixture.requester.email,password:fixture.requester.password,secret:totp(fixture.requester.secret),deviceName:"client-certificate-admin"});
  await admin.stepUp({password:fixture.requester.password,code:totp(fixture.requester.secret,Math.floor(Date.now()/30000)+1)});
  const branch=await admin.request("security/branches",{method:"POST",body:JSON.stringify({code:"CERT01",name:"Certificate test branch",timezone:"Asia/Colombo",active:true})});
  const enrolled=await admin.request("sync/client-certificates",{method:"POST",body:JSON.stringify({branchId:branch.id,certificatePem:first.certificate})});assert.equal(enrolled.status,"active");
  const duplicate=await fetch(`${origin}/api/v1/sync/client-certificates`,{method:"POST",headers:{origin,cookie:admin.cookieHeader(),"content-type":"application/json","x-csrf-token":admin.cookies.get("retail_csrf")},body:JSON.stringify({branchId:branch.id,certificatePem:first.certificate})});assert.equal(duplicate.status,409,"duplicate certificate enrollment is rejected");
  const companyB=fixture.companyB;if(!companyB)throw new Error("Second-organization test fixture was not provisioned");
  const companyBAuth=createAuthClient(origin,origin);await companyBAuth.authenticate({organization:companyB.organizationCode,email:companyB.email,password:companyB.password,secret:totp(companyB.secret,Math.floor(Date.now()/30000)),deviceName:"certificate-tenant-isolation"});
  await companyBAuth.stepUp({password:companyB.password,code:totp(companyB.secret,Math.floor(Date.now()/30000)+1)});
  const branchB=await companyBAuth.request("security/branches",{method:"POST",body:JSON.stringify({code:"CERT02",name:"Company B certificate branch",timezone:"Asia/Colombo",active:true})});
  const crossOrgEnroll=await fetch(`${origin}/api/v1/sync/client-certificates`,{method:"POST",headers:{origin,cookie:companyBAuth.cookieHeader(),"content-type":"application/json","x-csrf-token":companyBAuth.cookies.get("retail_csrf")},body:JSON.stringify({branchId:branchB.id,certificatePem:first.certificate})});assert.equal(crossOrgEnroll.status,409,"certificate identity cannot be enrolled under a second organization");
  const crossOrgRead=await fetch(`${origin}/api/v1/sync/client-certificates/${enrolled.id}`,{headers:{cookie:companyBAuth.cookieHeader()}});assert.equal(crossOrgRead.status,404,"certificate details are tenant-scoped");
  const firstStatus=await mtls(`${mtlsOrigin}/api/v1/sync/mtls/status`,ca,first);assert.equal(firstStatus.status,200,JSON.stringify(firstStatus.body));assert.equal(firstStatus.body.deviceId,enrolled.id);
  const eventId=randomUUID(),uploaded=await mtls(`${mtlsOrigin}/api/v1/sync/mtls/events`,ca,first,{method:"POST",body:{events:[{id:eventId,branchId:branch.id,sequence:1,type:"certificate.lifecycle.acceptance",payload:{source:"disposable"},occurredAt:new Date().toISOString()}]}});assert.equal(uploaded.status,201,JSON.stringify(uploaded.body));assert.deepEqual(uploaded.body.accepted,[eventId]);
  const rejectedUntrusted=await assertTlsHandshakeRejected(`${mtlsOrigin}/api/v1/sync/mtls/status`,ca,untrustedIdentity,"unknown CA");
  const rejectedExpired=await assertTlsHandshakeRejected(`${mtlsOrigin}/api/v1/sync/mtls/status`,ca,expired,"expired");
  const rotated=await admin.request(`sync/client-certificates/${enrolled.id}/rotate`,{method:"POST",body:JSON.stringify({certificatePem:replacement.certificate})});assert.equal(rotated.status,"active");
  const oldAfterRotation=await mtls(`${mtlsOrigin}/api/v1/sync/mtls/status`,ca,first);assert.equal(oldAfterRotation.status,403,"old certificate loses access immediately after rotation");
  const newStatus=await mtls(`${mtlsOrigin}/api/v1/sync/mtls/status`,ca,replacement);assert.equal(newStatus.status,200,JSON.stringify(newStatus.body));
  const revoked=await admin.request(`sync/client-certificates/${enrolled.id}/revoke`,{method:"POST",body:JSON.stringify({reason:"Disposable certificate lifecycle acceptance revocation"})});assert.equal(revoked.status,"revoked");
  const revokedUse=await mtls(`${mtlsOrigin}/api/v1/sync/mtls/status`,ca,replacement);assert.equal(revokedUse.status,403,"revoked certificate is denied even while its TLS chain remains valid");
  const details=await admin.request(`sync/client-certificates/${enrolled.id}`);assert.deepEqual(details.events.map(item=>item.action),["enrolled","rotated","revoked"]);
  db=new Client({connectionString:env.DATABASE_URL});await db.connect();
  const persisted=(await db.query("SELECT d.status,d.last_seen_at IS NOT NULL AS refreshed,(SELECT count(*)::int FROM branch_sync.events e WHERE e.device_id=d.id) AS events,(SELECT count(*)::int FROM branch_sync.certificate_events e WHERE e.device_id=d.id) AS history,(SELECT count(*)::int FROM identity.audit_records a WHERE a.target_id=d.id::text AND a.action LIKE 'branch_sync.client_certificate.%') AS audit_events FROM branch_sync.devices d WHERE d.id=$1",[enrolled.id])).rows[0];
  assert.deepEqual(persisted,{status:"revoked",refreshed:true,events:1,history:3,audit_events:3});
  assert.ok(details.revokedAt&&Number.isFinite(Date.parse(details.revokedAt)),"revocation timestamp is returned");
  console.log("CLIENT_CERTIFICATE_MTLS_LIFECYCLE_PASS",JSON.stringify({enroll:201,duplicate:409,crossOrgEnroll:409,crossOrgRead:404,firstMtlS:200,upload:201,untrustedCaTlsReject:rejectedUntrusted,expiredCertificateTlsReject:rejectedExpired,rotation:201,oldAfterRotation:403,newAfterRotation:200,revocation:201,revokedUse:403,...persisted}));
}catch(error){console.error("CLIENT_CERTIFICATE_MTLS_LIFECYCLE_FAILED",error instanceof Error?error.message:"Unknown failure");process.exitCode=1;}
finally{if(db)await db.end();stopOwnedProcess(api);try{cleanupServices(compose,env,root);console.log("CLIENT_CERTIFICATE_DISPOSABLE_CLEANUP=PASS");}catch(error){console.error("CLIENT_CERTIFICATE_DISPOSABLE_CLEANUP=FAIL",error instanceof Error?error.message:"cleanup failed");process.exitCode=1;}rmSync(temp,{recursive:true,force:true});}
