import type { PoolClient } from 'pg';
import type { AttentionItem } from './attention.js';
export interface GatewayAttentionPort {
  attention(client:PoolClient,memberIds:readonly string[],date:string,timezone:string):Promise<AttentionItem[]>;
}
