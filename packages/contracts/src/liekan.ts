export interface LiekanStatus {
  enabled:boolean;gateway:boolean;oidc:boolean;portalUrl?:string;
  outputs:readonly{sourceId:string;project:string}[];
  lastPull?:{date:string;status:'running'|'complete'|'failed';calls:number;finishedAt:string|null}|null;
}
export interface LiekanReconciliation {
  date:string;unmatchedCalls:number;nextCursor:string|null;
  items:readonly{memberId:string;memberName:string;model:string;gatewayTokens:string;localTokens:string;difference:string;costCents:string}[];
}
