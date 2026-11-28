export type AppKind = 'pos' | 'admin' | 'warehouse';
export interface Health {
    status: 'ok' | 'unavailable';
    dependencies: {
        postgres: boolean;
        redis: boolean;
    };
}
export interface ApiError {
    statusCode: number;
    code: string;
    message: string;
    correlationId: string;
}
export interface Principal {
    userId: string;
    organizationId: string;
    permissions: readonly string[];
}
export interface DomainEvent {
    id: string;
    organizationId: string;
    type: string;
    version: number;
    occurredAt: string;
    payload: Record<string, unknown>;
}

export * from './hardware.js';
