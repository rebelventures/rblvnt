import {once} from 'node:events'
const after=Number(process.env.AFTER||0)
if(!process.env.LAB_KEY||!Number.isSafeInteger(after)||after<0)throw Error('Set LAB_KEY and optionally AFTER')
let before
do{
 const r=await fetch('https://agents.rblvnt.com/lab',{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+process.env.LAB_KEY,'Content-Type':'application/json'},body:JSON.stringify({op:'search',args:{limit:50,fields:'full',before,after:after||undefined}})})
 if(!r.ok)throw Error('Incomplete backup. HTTP '+r.status)
 const page=await r.json()
 for(const row of page.items)if(!process.stdout.write(JSON.stringify(row)+'\n'))await once(process.stdout,'drain')
 before=page.before
}while(before)
