'use strict'
const path=require('node:path'),fs=require('node:fs')
const driver=require('./windows-rewards/driver.cjs'),collector=require('./collector.cjs'),m=require('./model.cjs')
const isProxyFailure=e=>/127\.0\.0\.1|\[?::1\]?/.test(e?.message||'') && /10061|ConnectionRefused|refused|积极拒绝/i.test(e.message)
function savedDesktop(bot,email){
 const file=path.resolve(m.ROOT,bot.config.sessionPath||'sessions','sessions.db')
 if(!fs.existsSync(file))return null
 const {DatabaseSync}=require('node:sqlite'),db=new DatabaseSync(file,{readOnly:true})
 try{const row=db.prepare('SELECT storage_state FROM sessions WHERE email=? AND platform=?').get(email,bot.isMobile?'desktop':'mobile');return row?JSON.parse(row.storage_state):null}finally{db.close()}
}
async function verifyFlyout(page){
 const response=await page.request.get(collector.URLS.flyout,{timeout:20000})
 if(!response.ok())throw Error('BING_SESSION_UNVERIFIED')
 const value=m.normalizeFlyout(await response.json())
 if(!Number.isFinite(value.balance))throw Error('BING_SESSION_UNVERIFIED')
 return value
}
function install(bot,account,{verify=driver.verifyAccount,desktop=savedDesktop,flyout=verifyFlyout}={}){
 if(!bot.login?.login || !bot.login?.finalizeLogin)return ()=>{}
 const originals=[],verified=new WeakSet()
 const wrap=(target,key,handler)=>{if(typeof target?.[key]!=='function')return;const original=target[key];target[key]=function(...args){return handler(original.bind(this),args)};originals.push(()=>{target[key]=original})}
 wrap(bot.login,'verifyBingSession',async(original,args)=>{
  if(!verified.has(args[0]))return original(...args)
  await flyout(args[0]);console.log('[自动登录] Bing 已有会话通过实时账户数据核验，跳过强制重新认证跳转。')
 })
 wrap(bot.login,'finalizeLogin',async(original,args)=>{
  const [page,a]=args
  await page.goto('https://rewards.bing.com/earn',{waitUntil:'domcontentloaded',timeout:25000})
  await verify(page,a.email,{timeout:10000})
  await flyout(page)
  verified.add(page)
  // Also verify password logins positively before upstream persists their state.
  return original(...args)
 })
 wrap(bot.browser?.func,'bootstrap',async(original,args)=>{
  try{return await original(...args)}catch(error){
   if(!verified.has(args[0]) || !/no section#dailyset/.test(error.message) || !bot.reactSnapshot?.offers?.length)throw error
   await verify(args[0],account.email)
   await flyout(args[0])
   console.log('[自动登录] 已核验官方账户与页面数据；兼容新版页面缺少旧 dailyset 容器。')
  }
 })
 wrap(bot.login,'login',async(original,[page,a])=>{
  const context=page.context(),initial=await context.storageState()
  const candidates=[null,desktop(bot,a.email)].filter((v,i)=>i===0||v?.cookies?.length)
  for(const candidate of candidates){
   try{
    if(candidate)await context.addCookies(candidate.cookies.filter(c=>c.expires===-1||!Number.isFinite(c.expires)||c.expires>Date.now()/1000))
    await page.goto('https://rewards.bing.com/earn',{waitUntil:'domcontentloaded',timeout:25000})
    await verify(page,a.email,{timeout:7000})
    await flyout(page)
    verified.add(page)
    console.log('[自动登录] '+(candidate?'已恢复同账户保存的'+(bot.isMobile?'桌面':'移动')+'会话':'已有会话')+'：Rewards 邮箱和 Bing 实时账户数据均核验通过，无需提交密码。')
    await bot.login.finalizeLogin(page,a)
    return
   }catch(error){
    verified.delete(page)
    if(error.message==='ACCOUNT_MISMATCH')throw error
    if(isProxyFailure(error))throw Error('LOCAL_PROXY_UNAVAILABLE')
    if(/ERR_PROXY_CONNECTION_FAILED|ERR_CONNECTION_REFUSED|ERR_NAME_NOT_RESOLVED|ECONNREFUSED|ETIMEDOUT/i.test(error.message))throw Error('NETWORK_UNAVAILABLE')
    if(candidate){await context.clearCookies();await context.addCookies(initial.cookies)}
   }
  }
  if(process.env.REWARDS_AUTH_SAVED_ONLY==='1')throw Error('SAVED_SESSION_UNAVAILABLE')
  return original(page,a)
 })
 return ()=>originals.reverse().forEach(restore=>restore())
}
module.exports={install,verifyFlyout,savedDesktop,isProxyFailure}
