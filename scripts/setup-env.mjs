import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const postgres=randomBytes(32).toString('hex');
const redis=randomBytes(32).toString('hex');
writeFileSync('.env',`NODE_ENV=development
PORT=3000
POSTGRES_USER=retail
POSTGRES_PASSWORD=${postgres}
POSTGRES_DB=retail
DATABASE_URL=postgresql://retail:${postgres}@localhost:5432/retail?schema=public
REDIS_PASSWORD=${redis}
REDIS_URL=redis://:${redis}@localhost:6379
CORS_ORIGINS=http://localhost:5173,http://localhost:5174,http://localhost:5175
ENABLE_PAYMENTS=false
ENABLE_HARDWARE=false
`,{flag:'wx',mode:0o600});
console.log('Created .env with random local service credentials. Existing files are never overwritten.');
