import { describe, it, expect } from 'vitest';
import { environmentSchema, healthSchema } from '../../packages/validation/src/index.js';
import { RetailApi } from '../../packages/api-client/src/index.js';
const valid = { DATABASE_URL: 'postgresql://user:pass@localhost/retail', REDIS_URL: 'redis://localhost:6379' };
describe('secure configuration', () => {
    it('rejects wildcard and non-origin CORS entries', () => { for (const origin of ['*', 'https://example.com/path', 'null'])
        expect(environmentSchema.safeParse({ ...valid, CORS_ORIGINS: origin }).success).toBe(false); });
    it('rejects unsupported payment and hardware activation', () => { expect(environmentSchema.safeParse({ ...valid, ENABLE_PAYMENTS: 'true' }).success).toBe(false); expect(environmentSchema.safeParse({ ...valid, ENABLE_HARDWARE: 'true' }).success).toBe(false); });
    it('validates dependency URLs and port', () => { expect(environmentSchema.safeParse({ ...valid, PORT: 0 }).success).toBe(false); expect(environmentSchema.safeParse({ ...valid, DATABASE_URL: 'https://example.com' }).success).toBe(false); });
});
describe('API contracts', () => {
    it('rejects malformed health responses', () => expect(healthSchema.safeParse({ status: 'ok', dependencies: { postgres: 'yes' } }).success).toBe(false));
    it('preserves degraded readiness responses', async () => { const body = { status: 'unavailable', dependencies: { postgres: false, redis: true } }; const transport = (async () => new Response(JSON.stringify(body), { status: 503 })) as typeof fetch; expect(await new RetailApi('http://localhost', transport).readiness()).toEqual(body); });
    it('never treats gateway failures as success', async () => { const transport = (async () => new Response('{}', { status: 502 })) as typeof fetch; await expect(new RetailApi('http://localhost', transport).readiness()).rejects.toThrow('502'); });
});
