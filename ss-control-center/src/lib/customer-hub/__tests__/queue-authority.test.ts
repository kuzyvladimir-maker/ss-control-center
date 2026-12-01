import test from 'node:test';import assert from 'node:assert/strict';
import {queueView,validateScreenSnapshot,type ScreenSnapshot} from '../queue-authority';
import {verifySentEvidence,verifyScreenObservation,executionState,sendTransportEnabled,claimMark,SEND_TRANSPORT_KEY,SEND_TRANSPORT_MODE} from '../send-verification';
import {createHash} from 'node:crypto';
const now=new Date('2026-11-18T18:00:00Z');
const snapshot:ScreenSnapshot={source:'seller_central_screen',method:'screen_read',storeIndex:1,account:'Salutem Solutions',evidenceRef:'test-screen.png',observedAt:now.toISOString(),metrics:{unread:0,responseNeeded:2,overSla:2,reportedUnresolved:1},threads:[{order:'112-8162702-1044245',buyer:'MJ',deadline:null,overSla:true},{order:'111-1111111-1111111',buyer:'Other',deadline:null,overSla:true}]};
test('missing source is unknown, never zero',()=>{const q=queueView(null,now);assert.equal(q.state,'unknown');assert.equal(q.metrics.responseNeeded,null);assert.deepEqual(q.threads,[])});
test('expired source retains last success but exposes no current figures',()=>{const q=queueView(snapshot,new Date(now.getTime()+3600000));assert.equal(q.state,'stale');assert.equal(q.metrics.responseNeeded,null);assert.equal(q.lastSuccessfulCheckAt,now.toISOString());assert.equal(q.threads.length,0)});
test('2 Response needed plus 1 unresolved is still 2, unread independent',()=>{const q=queueView(snapshot,now);assert.equal(q.metrics.responseNeeded,2);assert.equal(q.metrics.reportedUnresolved,1);assert.equal(q.metrics.unread,0);assert.equal(q.threads.length,2)});
test('mail history 27 and needs_review cannot establish queue',()=>{const mail={source:'amazon_mail',threads:Array(27).fill({status:'needs_review'}),observedAt:now.toISOString()} as unknown as ScreenSnapshot;assert.equal(queueView(mail,now).state,'unknown');assert.throws(()=>validateScreenSnapshot(mail,now))});
test('incomplete list and wrong account fail closed',()=>{assert.throws(()=>validateScreenSnapshot({...snapshot,threads:[]},now));assert.throws(()=>validateScreenSnapshot({...snapshot,storeIndex:2},now))});
const task={storeIndex:1,amazonOrderId:'112-8162702-1044245',payloadJson:JSON.stringify({body:'Approved reply'}),claimedAt:new Date(now.getTime()-1000)};
const proof={source:'seller_central_screen',method:'screen_read',storeIndex:1,orderId:task.amazonOrderId,bodySha256:createHash('sha256').update('Approved reply').digest('hex'),observedAt:now.toISOString(),sellerMessageVisible:true,evidenceRef:'test-sent-screen.png',processingResponse:false,afterReload:true};
test('a screen observation needs exact in-thread proof, never just success or screenshot URL',()=>{assert.throws(()=>verifyScreenObservation(task,{},now));assert.throws(()=>verifyScreenObservation(task,{sentVerification:{...proof,bodySha256:'wrong'}},now));assert.throws(()=>verifyScreenObservation(task,{sentVerification:{...proof,orderId:'other'}},now));assert.doesNotThrow(()=>verifyScreenObservation(task,{sentVerification:proof},now))});
const settingDb=(value:string|null)=>({setting:{findUnique:async({where}:{where:{key:string}})=>where.key===SEND_TRANSPORT_KEY&&value!==null?{value}:null}});
test('send switch is off unless the setting names the executor exactly',async()=>{assert.equal(await sendTransportEnabled(settingDb(null)),false);assert.equal(await sendTransportEnabled(settingDb('on')),false);assert.equal(await sendTransportEnabled(settingDb('screen_clipboard_v1')),false,'the retired screenshot sender enables nothing');assert.equal(await sendTransportEnabled(settingDb(SEND_TRANSPORT_MODE)),true)});
test('an observation needs the re-read after reload; a send task is never completed by a screen or clipboard reading',()=>{const bare={...proof,processingResponse:undefined,afterReload:undefined};assert.throws(()=>verifyScreenObservation(task,{sentVerification:bare},now));assert.throws(()=>verifyScreenObservation(task,{sentVerification:{...proof,method:'ocr'}},now));const clip={...proof,method:'clipboard_read',followsBuyerMessage:true,sentAt:new Date(now.getTime()-500).toISOString()};assert.throws(()=>verifySentEvidence(task,{sentVerification:proof},now));assert.throws(()=>verifySentEvidence(task,{sentVerification:clip},now));assert.throws(()=>verifySentEvidence(task,{sentVerification:{...clip,method:'uia_read'}},now),'no permit was issued')});
test('legacy DONE is not verified and disabled transport cannot resume',()=>{assert.equal(executionState({status:'DONE',approvedAt:now,resultJson:null}),'blocked');assert.equal(executionState({status:'CLAIMED',approvedAt:now,resultJson:null}),'pending');assert.equal(executionState({status:'QUEUED',approvedAt:now,resultJson:null}),'approved')});

import {prisma} from '@/lib/prisma';
import {completeTask,claimTask,nothingSent} from '../cs-tasks';
test('repeated completion writes one verified reply; repeat claim cannot send',async()=>{
 const at=new Date();const permit={id:'permit-1',claim:claimMark('tok'),issuedAt:new Date(at.getTime()-900).toISOString(),expiresAt:new Date(at.getTime()+60000).toISOString(),orderId:task.amazonOrderId,bodySha256:proof.bodySha256};
 const row={...task,id:'test-task',kind:'SEND',status:'CLAIMED',buyerMessageId:'m',cardId:null,claimedAt:new Date(at.getTime()-1000),claimedBy:'screen#tok',resultJson:JSON.stringify({permit})};
 let writes=0;
 const tx={csTask:{updateMany:async({data}:{data:{status:string}})=>{if(row.status!=='CLAIMED')return {count:0};row.status=data.status;return {count:1}}},buyerMessage:{findUnique:async()=>({id:'m',channel:'Amazon',storeIndex:1}),update:async()=>({}),upsert:async()=>{writes++;return {}}}};
 const db={setting:{findUnique:async()=>null},csTask:{findUnique:async()=>row,findUniqueOrThrow:async()=>row},$transaction:async(fn:(db:typeof tx)=>Promise<unknown>)=>fn(tx)} as unknown as typeof prisma;
 const result={sentVerification:{...proof,method:'uia_read',followsBuyerMessage:true,permit:'permit-1',sentAt:new Date(at.getTime()-500).toISOString(),observedAt:at.toISOString()}};
 await assert.rejects(()=>completeTask('test-task','DONE',{result:{sentVerification:{...result.sentVerification,permit:'other'}},claimToken:'tok'},db),/send permit/);
 await completeTask('test-task','DONE',{result,claimToken:'tok'},db);await completeTask('test-task','DONE',{result,claimToken:'tok'},db);assert.equal(writes,1);
 await assert.rejects(()=>claimTask('test-task','screen',db),/blocked/);await assert.rejects(()=>claimTask('test-task','screen',db),/blocked/);assert.equal(writes,1);
});
test('failed screen read invalidates even a recent success without losing last success',()=>{
 const failed={...snapshot,lastFailure:{observedAt:new Date(now.getTime()+1000).toISOString(),reason:'RDP disconnected 0x5'}};
 const q=queueView(failed,new Date(now.getTime()+2000));
 assert.equal(q.state,'unknown');assert.equal(q.stale,true);assert.equal(q.metrics.responseNeeded,null);assert.deepEqual(q.threads,[]);assert.equal(q.lastSuccessfulCheckAt,snapshot.observedAt);assert.match(q.reason!,/0x5/);
 assert.equal(queueView({...snapshot,observedAt:new Date(now.getTime()+3000).toISOString()},new Date(now.getTime()+4000)).state,'fresh');
});
test('one unreadable SLA preserves both identities and independent metrics',()=>{
 const partial:ScreenSnapshot={...snapshot,metrics:{...snapshot.metrics,overSla:null},threads:[snapshot.threads[0],{...snapshot.threads[1],overSla:null}],threadErrors:[{row:1,field:'sla',reason:'OCR could not read badge'}]};
 const q=queueView(partial,now);assert.equal(q.state,'fresh');assert.equal(q.readStatus,'partial');assert.equal(q.threads.length,2);assert.equal(q.metrics.responseNeeded,2);assert.equal(q.metrics.overSla,null);assert.equal(q.errors.length,1);
 assert.throws(()=>validateScreenSnapshot({...partial,metrics:{...partial.metrics,overSla:1}},now));
});
test('identity failure retains readable branch with explicit incomplete coverage',()=>{
 const partial:ScreenSnapshot={...snapshot,metrics:{...snapshot.metrics,overSla:null},threads:[snapshot.threads[0]],threadErrors:[{row:1,field:'identity',reason:'Order unreadable'}]};
 const q=queueView(partial,now);assert.equal(q.threads.length,1);assert.equal(q.metrics.responseNeeded,2);assert.deepEqual(q.coverage,{expected:2,read:1});assert.equal(q.readStatus,'partial');
 assert.throws(()=>validateScreenSnapshot({...partial,threadErrors:[]},now));
});

test('a send that backed off before typing returns to the queue, then blocks',async()=>{
 const row={id:'t2',kind:'SEND',status:'CLAIMED',storeIndex:1,amazonOrderId:'112-8162702-1044245',buyerMessageId:'m',cardId:null,payloadJson:'{}',claimedAt:new Date(),resultJson:null as string|null};
 const db={
   $transaction: async (write: (tx: typeof prisma) => Promise<unknown>) => write(db),
   csTask:{findUnique:async()=>row,updateMany:async({data}:{data:{status:string;resultJson:string}})=>{if(row.status!=='CLAIMED')return {count:0};row.status=data.status;row.resultJson=data.resultJson;return {count:1}}},buyerMessage:{updateMany:async()=>({count:1})}
 } as unknown as typeof prisma;
 await assert.rejects(()=>completeTask('t2','NOT_ATTEMPTED',{result:{phase:'send'}},db),/before anything was typed/);
 const first=await completeTask('t2','NOT_ATTEMPTED',{result:{phase:'focus'},error:'screen busy'},db) as {stage:string;notAttempted:number};
 assert.equal(first.stage,'requeued');assert.equal(row.status,'QUEUED');
 for(let i=0;i<5;i++){row.status='CLAIMED';await completeTask('t2','NOT_ATTEMPTED',{result:{phase:'locate'}},db);}
 assert.equal(row.status,'BLOCKED');
});

test('a late report from an earlier claim cannot complete or requeue the current claim',async()=>{
 const row={id:'t3',kind:'SEND',status:'CLAIMED',storeIndex:1,amazonOrderId:'112-8162702-1044245',buyerMessageId:'m',cardId:null,payloadJson:'{}',claimedAt:new Date(),claimedBy:'salutem-vps#token-B',resultJson:null as string|null};
 const db={
   $transaction: async (write: (tx: typeof prisma) => Promise<unknown>) => write(db),
   csTask:{findUnique:async()=>row,updateMany:async({where,data}:{where:{claimedBy?:string};data:{status:string}})=>{if(row.status!=='CLAIMED'||where.claimedBy!==row.claimedBy)return {count:0};row.status=data.status;return {count:1}}},buyerMessage:{updateMany:async()=>({count:1})}
 } as unknown as typeof prisma;
 await assert.rejects(()=>completeTask('t3','NOT_ATTEMPTED',{result:{phase:'focus'},claimToken:'token-A'},db),/claim token/);
 await assert.rejects(()=>completeTask('t3','NOT_ATTEMPTED',{result:{phase:'focus'}},db),/claim token/);
 assert.equal(row.status,'CLAIMED');
 await completeTask('t3','NOT_ATTEMPTED',{result:{phase:'focus'},claimToken:'token-B'},db);assert.equal(row.status,'QUEUED');
});

test('only an attempt that provably sent nothing lets a new reply through',()=>{
 assert.equal(nothingSent({status:'BLOCKED',resultJson:null}),true);
 assert.equal(nothingSent({status:'FAILED',resultJson:JSON.stringify({phase:'fill',held:true})}),true);
 assert.equal(nothingSent({status:'FAILED',resultJson:JSON.stringify({phase:'precheck',alreadyPresent:true})}),true);
 assert.equal(nothingSent({status:'FAILED',resultJson:JSON.stringify({phase:'send'})}),false);
 assert.equal(nothingSent({status:'FAILED',resultJson:JSON.stringify({phase:'fill',sendClickedAt:'2026-11-29T20:00:00Z'})}),false);
 assert.equal(nothingSent({status:'FAILED',resultJson:null}),false,'legacy row without a phase');
 assert.equal(nothingSent({status:'UNKNOWN',resultJson:JSON.stringify({phase:'fill'})}),false);
});
