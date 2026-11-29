import { createHash } from 'node:crypto';
/**
 * Send switch (owner, 2026-11-29). OFF unless Setting `cs_send_transport_v1`
 * holds exactly the executor's name. With it off, an approved reply stays
 * queued and is sent by hand; with it on, the VPS queue executor
 * (ops/customer-service/cs_reply_exec.py: clipboard paste, clipboard
 * read-back, one Send, re-read after reload) may claim it.
 * A Setting row rather than a constant, so the switch is also the kill switch.
 */
export const SEND_TRANSPORT_KEY='cs_send_transport_v1';
export const SEND_TRANSPORT_MODE='screen_clipboard_v1';
/** An approval older than this must be given again before anything is sent. */
export const SEND_APPROVAL_TTL_H=24;
type SettingReader={setting:{findUnique(args:{where:{key:string}}):Promise<{value:string}|null>}};
export async function sendTransportEnabled(db:SettingReader):Promise<boolean>{
 const row=await db.setting.findUnique({where:{key:SEND_TRANSPORT_KEY}});
 return row?.value===SEND_TRANSPORT_MODE;
}
export interface SentVerification {source?:string;method?:string;storeIndex?:number;orderId?:string;bodySha256?:string;observedAt?:string;sentAt?:string;sellerMessageVisible?:boolean;evidenceRef?:string;processingResponse?:boolean;afterReload?:boolean;followsBuyerMessage?:boolean}
/** The executor's own record of the Send click: after the claim, not after the observation. */
function validSentAt(p:SentVerification,claimedAt:Date|null,observedAt:number){const t=Date.parse(p.sentAt||'');return Number.isFinite(t)&&Boolean(claimedAt)&&t>=claimedAt!.getTime()&&t<=observedAt;}
/**
 * Proof that the approved text is in the thread. Both methods must re-read
 * the thread after a reload with "Processing Response" gone. The automated
 * path (clipboard_read) must also attest that the reply stands after the
 * buyer's message and give the time of the Send click — the observation
 * time is later, and using it as "sent at" could swallow a follow-up that
 * arrived in between.
 */
export function verifySentEvidence(task:{storeIndex:number;amazonOrderId:string|null;payloadJson:string;claimedAt:Date|null},result:Record<string,unknown>|undefined,now=new Date()) {
 const p=result?.sentVerification as SentVerification|undefined;
 const body=JSON.parse(task.payloadJson).body;
 const at=Date.parse(p?.observedAt||'');
 if(!p || p.source!=='seller_central_screen'||!['screen_read','clipboard_read'].includes(p.method||'')||p.processingResponse!==false||p.afterReload!==true||(p.method==='clipboard_read'&&(p.followsBuyerMessage!==true||!validSentAt(p,task.claimedAt,at)))||p.storeIndex!==task.storeIndex||!task.amazonOrderId||p.orderId!==task.amazonOrderId||p.sellerMessageVisible!==true||!p.evidenceRef?.trim()||p.bodySha256!==createHash('sha256').update(body).digest('hex')||!Number.isFinite(at)||!task.claimedAt||at<task.claimedAt.getTime()||at>now.getTime()||now.getTime()-at>3600000)throw Error('Sent requires fresh in-thread screen confirmation bound to account, order and exact approved body');
 return p;
}
export function executionState(task:{status:string;approvedAt:Date|null;resultJson:string|null}) {
 if(task.status==='SENT_VERIFIED')return 'sent_verified';
 if(task.status==='CLAIMED')return 'pending';
 if(['FAILED','UNKNOWN','CANCELLED','BLOCKED','DONE'].includes(task.status))return 'blocked';
 return task.approvedAt?'approved':'blocked';
}
