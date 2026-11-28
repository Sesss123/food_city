import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
const require=createRequire(new URL('../../apps/api/package.json',import.meta.url));
const {Client}=require('pg');
const client=new Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:5000});
await client.connect();
const [orgA,orgB,user,role,branch,terminal,event]=Array.from({length:7},()=>randomUUID());
try {
 await client.query('BEGIN');
 for(const id of [orgA,orgB])await client.query('INSERT INTO "Organization" (id,code,name,"updatedAt") VALUES ($1::uuid,left($1::text,32),$1::text,now())',[id]);
 await client.query('INSERT INTO "User" (id,"organizationId",email,"displayName","updatedAt") VALUES ($1::uuid,$2::uuid,$1::text,$1::text,now())',[user,orgA]);
 await client.query('INSERT INTO "Role" (id,"organizationId",code) VALUES ($1::uuid,$2::uuid,$1::text)',[role,orgB]);
 await client.query('SAVEPOINT tenant');
 await assert.rejects(client.query('INSERT INTO "UserRole" ("organizationId","userId","roleId") VALUES ($1,$2,$3)',[orgA,user,role]),{code:'23503'});
 await client.query('ROLLBACK TO SAVEPOINT tenant');
 await client.query('INSERT INTO "Branch" (id,"organizationId",code,name,"updatedAt") VALUES ($1::uuid,$2::uuid,left($1::text,32),$1::text,now())',[branch,orgA]);
 await client.query('SAVEPOINT terminal');
 await assert.rejects(client.query('INSERT INTO "Terminal" (id,"organizationId","branchId",code,"updatedAt") VALUES ($1::uuid,$2::uuid,$3::uuid,left($1::text,32),now())',[terminal,orgB,branch]),{code:'23503'});
 await client.query('ROLLBACK TO SAVEPOINT terminal');
 await client.query('INSERT INTO "InboxEvent" (id,"organizationId","eventId",consumer) VALUES ($1,$2,$3,$4)',[randomUUID(),orgA,event,'acceptance']);
 await client.query('SAVEPOINT duplicate');
 await assert.rejects(client.query('INSERT INTO "InboxEvent" (id,"organizationId","eventId",consumer) VALUES ($1,$2,$3,$4)',[randomUUID(),orgA,event,'acceptance']),{code:'23505'});
 await client.query('ROLLBACK TO SAVEPOINT duplicate');
 console.log('PASS: cross-tenant role/terminal constraints and inbox duplicate protection');
} finally {await client.query('ROLLBACK');await client.end();}
