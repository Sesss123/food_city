import {createRequire} from 'node:module';
const require=createRequire(new URL('../apps/api/package.json',import.meta.url));
const {Client}=require('pg');const {Redis}=require('ioredis');
let ok=true;
const postgres=new Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:3000,query_timeout:3000});
try{await postgres.connect();await postgres.query('SELECT 1');console.log('PostgreSQL: connected');}catch(error){ok=false;console.log('PostgreSQL: unavailable ('+(error.code ?? 'connection failed')+')');}finally{await postgres.end().catch(()=>undefined);}
const redis=new Redis(process.env.REDIS_URL,{lazyConnect:true,connectTimeout:3000,maxRetriesPerRequest:1,retryStrategy:()=>null});redis.on('error',()=>undefined);
try{await redis.connect();await redis.ping();console.log('Redis: connected');console.log('Redis version: '+(/redis_version:([0-9.]+)/.exec(await redis.info('server'))?.[1] ?? 'unknown'));}catch(error){ok=false;console.log('Redis: unavailable ('+(error.code ?? 'connection failed')+')');}finally{redis.disconnect();}
process.exitCode=ok?0:1;
