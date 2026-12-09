'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const {execute}=require('./retry-executor.cjs')
const date='2026-09-07'
const task=n=>({id:`WW_Moreactivities_RewardsApp_offer_20260907_${n}`,title:`task${n}`,complete:false,current:0,max:10})
function fixture(n=1){
 const items=Array.from({length:n},(_,i)=>task(i+1)),events=[]
 let balance=100
 const complete=p=>{Object.assign(items.find(x=>x.id===p.id),{complete:true,current:10});balance+=10}
 return {items,events,complete,args:{date,now:()=>date,read:async()=>({balance,more:structuredClone(items)}),pause:async ms=>events.push(ms),randomDelay:()=>7000,log:()=>{},recover:async mode=>events.push(mode)}}
}
test('successful tasks share an App and get a random interval with no recovery',async()=>{
 const f=fixture(3),clicked=[]
 const r=await execute({...f.args,click:async p=>{clicked.push(p.id);f.complete(p)}})
 assert.equal(r.pending,0);assert.equal(clicked.length,3)
 assert.equal(f.events.filter(x=>x===7000).length,2)
 assert.ok(!f.events.includes('refresh')&&!f.events.includes('restart'))
})
test('no points triggers refresh then restart, with a maximum of three clicks',async()=>{
 const f=fixture();let clicks=0
 const r=await execute({...f.args,click:async p=>{if(++clicks===3)f.complete(p)}})
 assert.equal(clicks,3);assert.equal(r.pending,0)
 assert.deepEqual(f.events.filter(x=>typeof x==='string'),['refresh','restart'])
})
test('delayed completion during the interval prevents another click after refresh',async()=>{
 const f=fixture();let clicks=0
 const r=await execute({...f.args,click:async()=>clicks++,recover:async()=>f.complete(f.items[0])})
 assert.equal(clicks,1);assert.equal(r.pending,0)
})
test('a click timeout is queried before retry; completed tasks are not clicked again',async()=>{
 const f=fixture();let clicks=0
 const r=await execute({...f.args,click:async p=>{clicks++;f.complete(p);throw Object.assign(Error('test'),{name:'TimeoutError'})}})
 assert.equal(clicks,1);assert.equal(r.pending,0)
})
test('failed task is bounded and independent later tasks continue',async()=>{
 const f=fixture(2),clicks=[0,0]
 const r=await execute({...f.args,click:async p=>{const i=p.id===f.items[0].id?0:1;clicks[i]++;if(i)f.complete(p)}})
 assert.deepEqual(clicks,[3,1]);assert.equal(r.pending,1)
})
test('identity failures stop immediately; cancellation interrupts interval before another click',async()=>{
 const f=fixture(2);let clicks=0
 await assert.rejects(execute({...f.args,click:async()=>{throw Error('ACCOUNT_MISMATCH')}}),/ACCOUNT_MISMATCH/)
 await assert.rejects(execute({...f.args,pause:async ms=>{if(ms===7000)throw Error('CANCELLED')},click:async p=>{clicks++;f.complete(p)}}),/CANCELLED/)
 assert.equal(clicks,1)
})
test('official full completion is not retried when balance has not synchronized',async()=>{
 const f=fixture();let clicks=0
 const r=await execute({...f.args,click:async()=>{clicks++;Object.assign(f.items[0],{complete:true,current:10})}})
 assert.equal(clicks,1);assert.equal(r.pending,0)
})
test('refresh actionability failure escalates to restart without another click on the failed page',async()=>{
 const f=fixture();let clicks=0;const recovery=[]
 const r=await execute({...f.args,recover:async mode=>{recovery.push(mode);if(mode==='refresh')throw Object.assign(Error('test'),{name:'TimeoutError'})},click:async p=>{if(++clicks===2)f.complete(p)}})
 assert.deepEqual(recovery,['refresh','restart']);assert.equal(clicks,2);assert.equal(r.pending,0)
})
test('a date rollover during the random interval prevents the next click',async()=>{
 const f=fixture(2);let dateNow=date,clicks=0
 await assert.rejects(execute({...f.args,now:()=>dateNow,pause:async ms=>{if(ms===7000)dateNow='2026-09-08'},click:async p=>{clicks++;f.complete(p)}}),/DATE_CHANGED/)
 assert.equal(clicks,1)
})
const {executeQuest}=require('./retry-executor.cjs')
const child=(n,extra={})=>({id:`WW_pcchild${n}_urlreward_Sunday_RewardsApp_weekly_Exclusive_Septw4_2026_punchcard`,title:`quest${n}`,href:'https://www.bing.com/search?q=x&form=ML2Y2H',complete:false,locked:false,...extra})
function qfixture(n=1,extra={}){
 const items=Array.from({length:n},(_,i)=>child(i+1,{questId:'q',...extra})),events=[]
 return {items,events,args:{date,now:()=>date,read:async()=>({quest:{id:'q',children:structuredClone(items),readStatus:'fresh',progress:{current:n-items.length,max:n}}}),pause:async ms=>events.push(ms),randomDelay:()=>7000,log:()=>{},recover:async mode=>events.push(mode)}}
}
test('quest child click is verified by the official complete flag',async()=>{
 const f=qfixture(),clicked=[]
 const r=await executeQuest({...f.args,click:async p=>{clicked.push(p.id);Object.assign(f.items.find(x=>x.id===p.id),{complete:true})}})
 assert.deepEqual(clicked,[f.items[0].id]);assert.equal(r.pending,0)
 assert.equal(r.outcomes[0].status,'verified')
})
test('locked quest children are never clicked',async()=>{
 const f=qfixture(2,{locked:true}),clicked=[]
 const r=await executeQuest({...f.args,click:async p=>{clicked.push(p.id);f.items.find(x=>x.id===p.id).complete=true}})
 assert.equal(clicked.length,0);assert.equal(r.pending,0);assert.equal(r.outcomes.length,0)
})
test('unverifiable quest child stops after three clicks with refresh and restart recovery',async()=>{
 const f=qfixture();let clicks=0
 const r=await executeQuest({...f.args,click:async()=>{clicks++}})
 assert.equal(clicks,3);assert.equal(r.pending,1)
 assert.deepEqual(f.events.filter(x=>typeof x==='string'),['refresh','restart'])
})
test('mid-run lock transition skips the child without another click',async()=>{
 const f=qfixture();let clicks=0
 const r=await executeQuest({...f.args,click:async p=>{clicks++;Object.assign(f.items[0],{locked:true})}})
 assert.equal(clicks,1);assert.equal(r.pending,0)
 assert.equal(r.outcomes[0].status,'locked')
})
test('a date rollover during a quest poll stops the weekly run',async()=>{
 const f=qfixture();let dateNow=date,clicks=0
 await assert.rejects(executeQuest({...f.args,now:()=>dateNow,pause:async ms=>{if(ms===3000)dateNow='2026-09-08'},click:async()=>{clicks++}}),/DATE_CHANGED/)
 assert.equal(clicks,1)
})
test('a child vanishing after the click is the official completion signal, not an error',async()=>{
 const f=qfixture();let clicks=0
 const r=await executeQuest({...f.args,click:async p=>{clicks++;f.items.length=0}})
 assert.equal(clicks,1);assert.equal(r.pending,0)
 assert.equal(r.outcomes[0].status,'verified')
})
test('a child listed at first but gone before any click is still an error',async()=>{
 const f=qfixture();let reads=0
 const read=f.args.read
 await assert.rejects(executeQuest({...f.args,read:async()=>{const s=await read();if(++reads===2)s.quest.children=[];return s},click:async()=>assert.fail('no click')}),/TASK_DISAPPEARED/)
})
test('empty children without an increased official count cannot verify completion',async()=>{
 const f=qfixture();let clicked=false
 const read=f.args.read
 await assert.rejects(executeQuest({...f.args,read:async()=>{const s=await read();if(clicked)s.quest.children=[];return s},
   click:async()=>{clicked=true}}),/OFFICIAL_COMPLETION_UNVERIFIED/)
})
test('failed or stale App reads stop polling instead of completing a vanished child',async()=>{
 for(const readStatus of ['failed','stale']){
  const f=qfixture();let clicked=false
  const read=f.args.read
  await assert.rejects(executeQuest({...f.args,read:async()=>{const s=await read();if(clicked){s.quest.children=[];s.quest.readStatus=readStatus}return s},
    click:async()=>{clicked=true}}),/UNKNOWN_TASK_STATE/)
 }
})
test('a prior task click does not authorize treating the next vanished task as completed',async()=>{
 const f=qfixture(2);let clicked=false
 const read=f.args.read
 await assert.rejects(executeQuest({...f.args,read:async()=>{const s=await read();if(clicked){s.quest.children=[];s.quest.progress.current=2}return s},
    click:async()=>{clicked=true}}),/TASK_DISAPPEARED/)
})
