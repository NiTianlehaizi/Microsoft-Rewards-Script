'use strict'
// Daily-set streak timestamps are not App check-in receipts.
function resolveCheckInState(promotions,country,now=new Date()){
 return originalResolver(promotions.filter(p=>p.name!=='Gamification_Streak_Counter_Promotion'),country,now)
}
const target=require('../dist/functions/activities/app/CheckInState.js'),originalResolver=target.resolveCheckInState
function install(){const previous=target.resolveCheckInState;target.resolveCheckInState=resolveCheckInState;return ()=>{target.resolveCheckInState=previous}}
module.exports={resolveCheckInState,install}
