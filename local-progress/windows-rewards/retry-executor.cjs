'use strict'
const {tasks, questPending, questChildren}=require('./core.cjs')
const {day}=require('../model.cjs')
// Reuse the upstream delay implementation and its promotion interval.
const utils=new (require('../../dist/util/Utils.js').default)()
const done=p=>p.complete===true && p.current>=p.max
function currentTask(snapshot,id,date) {
 const p=tasks(snapshot,date).find(p=>p.id===id)
 if(!p)throw Error('TASK_DISAPPEARED')
 if(typeof p.complete!=='boolean'||!Number.isFinite(p.current)||!Number.isFinite(p.max)||p.max<=0)throw Error('UNKNOWN_TASK_STATE')
 return p
}
async function execute({read,click,recover,date=day(),now=day,limit=5,pause=ms=>new Promise(r=>setTimeout(r,ms)),randomDelay=()=>utils.randomDelay(5000,15000),log=()=>{}}) {
 if(!Number.isInteger(limit)||limit<1||limit>5)throw Error('INVALID_LIMIT')
 const check=()=>{if(now()!==date)throw Error('DATE_CHANGED')}
 const query=async()=>{check();const s=await read();check();return s}
 let snapshot=await query(), hasAttempt=false
 const initial=tasks(snapshot,date)
 if(!initial.length)throw Error('NO_WINDOWS_TASK_DATA')
 initial.forEach(p=>currentTask(snapshot,p.id,date))
 const outcomes=[]
 for(const task of initial.filter(p=>!done(p)).slice(0,limit)) {
   let verified=false
   for(let attempt=0;attempt<3;attempt++) {
     snapshot=await query()
     let p=currentTask(snapshot,task.id,date)
     if(done(p)){outcomes.push({id:p.id,status:'already-complete'});verified=true;break}
     if(hasAttempt){
       const ms=randomDelay()
       if(!Number.isInteger(ms)||ms<5000||ms>15000)throw Error('INVALID_DELAY')
       log(`任务间隔：随机等待 ${(ms/1000).toFixed(1)} 秒。`)
       await pause(ms);check()
     }
     if(attempt){
       log(`${task.title}：${attempt===1?'刷新积分页面':'重启本次 App'}后再检查并重试（${attempt+1}/3）。`)
       try { await recover(attempt===1?'refresh':'restart',task) }
       catch(error) {
         if(attempt!==1 || (error.name!=='TimeoutError'&&!['ACCOUNT_ID_UNAVAILABLE','ACCOUNT_PROFILE_NOT_READY','ACCOUNT_PROFILE_CLICK_FAILED','ACCOUNT_DIALOG_OPEN_FAILED','ACCOUNT_DIALOG_CLOSE_FAILED'].includes(error.message)))throw error
         log('刷新页面后仍无法操作；下一步重启本次 App。')
         continue
       }
     }
     snapshot=await query();p=currentTask(snapshot,task.id,date)
     if(done(p)){outcomes.push({id:p.id,status:'already-complete'});verified=true;break}
     // A full task counter with a delayed completion flag needs more observation,
     // not another click. The balance can also change for unrelated activities.
     const balanceBefore=snapshot.balance
     if(p.current<p.max && !p.complete){
       check();hasAttempt=true
       log(`${task.title}：第 ${attempt+1}/3 次尝试。`)
       try {await click(p)} catch(error) {
         if(error.name!=='TimeoutError'&&!['CARD_NOT_UNIQUE','APP_PAGE_CHANGED'].includes(error.message))throw error
         log(`点击检查异常：${error.name==='TimeoutError'?'TIMEOUT':error.message}；先查询官方状态。`)
       }
     }
     for(let poll=0;poll<3;poll++) {
       await pause(3000);snapshot=await query();p=currentTask(snapshot,task.id,date)
       const delta=Number.isFinite(balanceBefore)&&Number.isFinite(snapshot.balance)?snapshot.balance-balanceBefore:'未知'
       log(`${task.title}：核验 ${poll+1}/3；余额变化 ${delta} 分；任务 ${p.current}/${p.max} 分；完成标记 ${p.complete}。`)
       if(done(p)){
         outcomes.push({id:p.id,status:'verified',current:p.current,max:p.max})
         if(delta===0)log('官方任务已完成且任务积分已满；余额可能尚未同步，不重复点击已完成任务。')
         verified=true;break
       }
     }
     if(verified)break
   }
   if(!verified){outcomes.push({id:task.id,status:'unverified'});log(`${task.title}：三次尝试后仍未完成，保留失败状态，继续其他任务。`)}
 }
 snapshot=await query()
 return {snapshot,outcomes,pending:tasks(snapshot,date).filter(p=>!done(p)).length}
}
// Punch-card children carry no per-child point values in the page data, so verification is the
// official complete flag on the App's own card page. The weekly card's locked children belong to
// later days of its schedule and are never clicked; every card is executed on its own via questId.
async function executeQuest({read,click,recover,date=day(),now=day,limit=5,questId=null,pause=ms=>new Promise(r=>setTimeout(r,ms)),randomDelay=()=>utils.randomDelay(5000,15000),log=()=>{}}) {
 if(!Number.isInteger(limit)||limit<1||limit>5)throw Error('INVALID_LIMIT')
 const check=()=>{if(now()!==date)throw Error('DATE_CHANGED')}
 const metaOf=s=>(s.quests||[]).find(q=>q.id===(questId||s.quest?.id))||s.quest
 const query=async()=>{check();const s=await read();check();const meta=metaOf(s);if(meta?.readStatus&&meta.readStatus!=='fresh')throw Error('UNKNOWN_TASK_STATE');return s}
 const currentChild=(snapshot,id)=>{
  const p=questChildren(snapshot,{questId}).find(p=>p.id===id)
  if(!p)throw Error('TASK_DISAPPEARED')
  return p
 }
 // 轮询期的消失可能就是完成信号；只有点击前的消失才视为异常。
 const currentChildOrGone=(snapshot,id)=>questChildren(snapshot,{questId}).find(p=>p.id===id)||null
 let snapshot=await query(), hasAttempt=false
 const initial=questPending(snapshot,{questId})
 const outcomes=[]
 for(const task of initial.slice(0,limit)) {
  let verified=false,lockedAway=false,taskAttempted=false,progressAtClick=null
  const verifyGone=s=>{
    if(!taskAttempted)throw Error('TASK_DISAPPEARED')
    const meta=metaOf(s)
    if(meta?.readStatus!=='fresh'||!Number.isFinite(progressAtClick)||!(meta.progress?.current>progressAtClick))throw Error('OFFICIAL_COMPLETION_UNVERIFIED')
  }
  for(let attempt=0;attempt<3;attempt++) {
   snapshot=await query()
   let p=currentChildOrGone(snapshot,task.id)
   if(!p){
    verifyGone(snapshot)
    log(`${task.title}：已从任务卡清单消失（官方完成后的正常表现）；按完成处理。`)
    outcomes.push({id:task.id,status:'verified'});verified=true;break
   }
   if(p.complete===true){outcomes.push({id:p.id,status:'already-complete'});verified=true;break}
   if(p.locked===true){outcomes.push({id:p.id,status:'locked'});lockedAway=true;break}
   if(hasAttempt){
    const ms=randomDelay()
    if(!Number.isInteger(ms)||ms<5000||ms>15000)throw Error('INVALID_DELAY')
    log(`任务间隔：随机等待 ${(ms/1000).toFixed(1)} 秒。`)
    await pause(ms);check()
   }
   if(attempt){
    log(`${task.title}：${attempt===1?'刷新任务卡页面':'重启本次 App'}后再检查并重试（${attempt+1}/3）。`)
    try { await recover(attempt===1?'refresh':'restart',task) }
    catch(error) {
     if(attempt!==1 || (error.name!=='TimeoutError'&&!['ACCOUNT_ID_UNAVAILABLE','ACCOUNT_PROFILE_NOT_READY','ACCOUNT_PROFILE_CLICK_FAILED','ACCOUNT_DIALOG_OPEN_FAILED','ACCOUNT_DIALOG_CLOSE_FAILED'].includes(error.message)))throw error
     log('刷新页面后仍无法操作；下一步重启本次 App。')
     continue
    }
   }
   snapshot=await query();p=currentChildOrGone(snapshot,task.id)
   if(!p){
    verifyGone(snapshot)
    log(`${task.title}：已从任务卡清单消失（官方完成后的正常表现）；按完成处理。`)
    outcomes.push({id:task.id,status:'verified'});verified=true;break
   }
   if(p.complete===true){outcomes.push({id:p.id,status:'already-complete'});verified=true;break}
   if(p.locked===true){outcomes.push({id:p.id,status:'locked'});lockedAway=true;break}
   check();hasAttempt=true;taskAttempted=true;progressAtClick=metaOf(snapshot)?.progress?.current??null
   log(`${task.title}：第 ${attempt+1}/3 次尝试。`)
   try {await click(p)} catch(error) {
    if(error.name!=='TimeoutError'&&!['CARD_NOT_UNIQUE','APP_PAGE_CHANGED','QUEST_CARD_NOT_FOUND'].includes(error.message))throw error
    log(`点击检查异常：${error.name==='TimeoutError'?'TIMEOUT':error.message}；先查询官方状态。`)
   }
   for(let poll=0;poll<3;poll++) {
    await pause(3000);snapshot=await query();p=currentChildOrGone(snapshot,task.id)
    if(!p){
     verifyGone(snapshot)
     // 官方完成会把子任务从任务卡页面清单中移除（与安装项完成后的表现一致）；
     // 刚点击过就消失，是完成信号而不是异常。
     log(`${task.title}：已从任务卡清单消失（官方完成后的正常表现）；按完成处理。`)
     outcomes.push({id:task.id,status:'verified'});verified=true;break
    }
    log(`${task.title}：核验 ${poll+1}/3；完成标记 ${p.complete}。`)
    if(p.complete===true){outcomes.push({id:p.id,status:'verified'});verified=true;break}
   }
   if(verified)break
  }
  if(!verified&&!lockedAway){outcomes.push({id:task.id,status:'unverified'});log(`${task.title}：三次尝试后仍未完成，保留失败状态，继续其他任务。`)}
 }
 snapshot=await query()
 return {snapshot,outcomes,pending:questPending(snapshot,{questId}).length}
}
module.exports={execute,executeQuest}
