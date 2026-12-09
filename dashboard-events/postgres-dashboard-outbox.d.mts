export function prismaAdapter(db: unknown): unknown;
export function startPgDashboard(product: string, db: unknown, env?: NodeJS.ProcessEnv): Promise<{stop():void}|undefined>;

export function installPgOutbox(product: string, db: unknown): Promise<{
 pending(limit: number): Promise<{account_ref:string;event_id:string;organization_ref:string}[]>;
 ack(account: string, id: string): Promise<unknown>;
}>;
