import {beforeEach,describe,expect,it,vi} from "vitest";
import {env} from "cloudflare:workers";
import {reset,applyD1Migrations} from "cloudflare:test";
import {saveAccount} from "../src/storage";
import {advanceBatch,dispatch,enqueue,processJob} from "../src/jobs";
import {updateExecution} from "../src/execution";
import type {Env,Result} from "../src/types";
const bindings=env as unknown as Env&{TEST_MIGRATIONS:any[]};let e:Env;
beforeEach(async()=>{await reset();await applyD1Migrations(bindings.DB,bindings.TEST_MIGRATIONS);e={...bindings,JRXY_INTERVAL:"10",RETRY_DELAY_SECONDS:"300",JOBS:{send:vi.fn().mockResolvedValue(undefined)} as any};});
async function users(){const names=Array.from({length:100},(_,i)=>"load"+String(i).padStart(3,"0"));for(const name of names)await saveAccount(e,name,{schoolName:"模拟学校",username:name,password:"synthetic",type:2},true);return names;}
describe("larger serial batches",()=>{
  it("keeps round decisions and final summaries small even when every task has a large diagnostic",async()=>{
    await updateExecution(e,{parallelism:3});const ids=await enqueue(e,await users(),"submit","批量");
    const id=await e.DB.prepare("SELECT batch_id FROM jobs WHERE id=?").bind(ids[0]).first<string>("batch_id");
    const result=JSON.stringify({status:"success",message:"ok",detail:"synthetic ".repeat(3000)});
    await e.DB.prepare("UPDATE jobs SET status='done',attempts=1,result=?").bind(result).run();
    await e.DB.prepare("UPDATE jobs SET status='pending',result=?,next_at=? WHERE id=?").bind(JSON.stringify({status:"error",message:"timeout",transientFailure:true,detail:"trace ".repeat(4000)}),Date.now()+600000,ids[0]).run();
    await e.DB.prepare("UPDATE jobs SET status='pending',attempts=0,result=NULL WHERE id=?").bind(ids[99]).run();
    const raw=e.DB;let bytes=0,largest=0;
    const measure=(value:any)=>{const n=new TextEncoder().encode(JSON.stringify(value)).length;bytes+=n;largest=Math.max(largest,n);return value;};
    const wrap=(statement:any):any=>({raw:statement,bind:(...values:any[])=>wrap(statement.bind(...values)),first:async(...args:any[])=>measure(await statement.first(...args)),all:async()=>measure(await statement.all()),run:()=>statement.run()});
    const measured={...e,DB:{prepare:(sql:string)=>wrap(raw.prepare(sql)),batch:(statements:any[])=>raw.batch(statements.map(s=>s.raw))}} as Env;
    await advanceBatch(measured,id!);expect(await raw.prepare("SELECT round FROM batches WHERE id=?").bind(id).first("round")).toBe(1);
    await raw.prepare("UPDATE jobs SET status='done',attempts=1,result=? WHERE id=?").bind(result,ids[99]).run();
    const due=await raw.prepare("SELECT next_at FROM jobs WHERE id=?").bind(ids[0]).first<number>("next_at");
    await advanceBatch(measured,id!);expect(await raw.prepare("SELECT round,round_due,concurrency_limit FROM batches WHERE id=?").bind(id).first()).toEqual({round:2,round_due:due,concurrency_limit:1});
    await raw.prepare("UPDATE jobs SET status='done',result=? WHERE id=?").bind(result,ids[0]).run();
    await advanceBatch(measured,id!);await advanceBatch(measured,id!);
    expect(await raw.prepare("SELECT summary FROM batches WHERE id=?").bind(id).first("summary")).toBe("签到成功 100");
    expect(await raw.prepare("SELECT count(*) FROM sign_log WHERE batch_id=? AND kind='批量汇总'").bind(id).first("count(*)")).toBe(1);
    expect(largest).toBeLessThan(64*1024);expect(bytes).toBeLessThan(128*1024);
    console.log("100-account round/summary D1 response bytes:",bytes,"largest:",largest);
  },30000);
  it("drains 100 accounts serially through timeouts, duplicates, lost delivery and report recovery",async()=>{
    const names=await users(),ids=await enqueue(e,names,"submit","定时");
    await e.DB.prepare("UPDATE jobs SET trigger='schedule',max_attempts=6").run();await e.DB.prepare("UPDATE batches SET trigger='schedule'").run();
    let clock=Date.now(),active=0,peak=0,lost=false,reportFailed=false,sendFailed=false;
    const outbox:Array<{id:string;deliveryToken:string;due:number}>=[],attempts=new Map<string,number>(),starts:Array<{name:string;at:number}>=[];
    (e.JOBS.send as any).mockImplementation(async(body:any,options:any)=>{if(body.id===ids[10]&&!sendFailed){sendFailed=true;throw new Error("synthetic queue unavailable");}outbox.push({...body,due:clock+(options?.delaySeconds??0)*1000});});
    const now=vi.spyOn(Date,"now").mockImplementation(()=>clock);
    const run=vi.fn(async(account:any):Promise<Result>=>{
      active++;peak=Math.max(peak,active);starts.push({name:account.username,at:clock});
      const n=(attempts.get(account.username)??0)+1;attempts.set(account.username,n);
      await Promise.resolve();const fail=account.username===names[25]||(account.username===names[0]&&n<3);clock+=fail?60000:1000;active--;
      return fail?{status:"error",message:"synthetic timeout",retryable:true,transientFailure:true}:{status:"success",message:"ok"};
    });
    const raw=e.DB;
    const wrap=(statement:any,sql:string):any=>({raw:statement,sql,bind:(...values:any[])=>wrap(statement.bind(...values),sql),first:(...args:any[])=>statement.first(...args),all:()=>statement.all(),run:()=>statement.run()});
    const broken={...e,DB:{prepare:(sql:string)=>wrap(raw.prepare(sql),sql),batch:async(statements:any[])=>{if(!reportFailed&&statements.some(s=>s.sql.startsWith("INSERT INTO sign_log(ts,account,kind,result,detail,batch_id,"))){reportFailed=true;throw new Error("synthetic report interruption");}return raw.batch(statements.map(s=>s.raw));}}} as Env;
    try{
      for(let step=0;step<140;step++){
        if(await raw.prepare("SELECT finished_at FROM batches").first("finished_at"))break;
        if(!outbox.length)await Promise.all([dispatch(e),dispatch(e)]);
        if(!outbox.length){const due=await raw.prepare("SELECT min(max(j.next_at,b.round_due)) AS due FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.status='pending' AND j.attempts<b.round").first<number>("due");clock=Math.max(clock+1,due??clock+121000);continue;}
        expect(outbox).toHaveLength(1);const item=outbox.shift()!;clock=Math.max(clock,item.due);
        if(item.id===ids[20]&&!lost){lost=true;clock+=121000;await dispatch(e);const count=run.mock.calls.length;await processJob(e,item.id,run,item.deliveryToken);expect(run).toHaveBeenCalledTimes(count);continue;}
        const current=item.id===ids[40]&&!reportFailed?broken:e;
        const results=await Promise.allSettled([processJob(current,item.id,run,item.deliveryToken),processJob(current,item.id,run,item.deliveryToken)]);
        if(current===broken)expect(results.some(value=>value.status==="rejected")).toBe(true);else expect(results.every(value=>value.status==="fulfilled")).toBe(true);
      }
      expect(peak).toBe(1);expect(starts.slice(0,100).map(item=>item.name)).toEqual(names);
      for(let i=1;i<100;i++)expect(starts[i].at-starts[i-1].at).toBeGreaterThanOrEqual(11000);
      expect(attempts.get(names[0])).toBe(3);expect(attempts.get(names[25])).toBe(6);
      for(const name of names.filter(name=>name!==names[0]&&name!==names[25]))expect(attempts.get(name)).toBe(1);
      expect(await raw.prepare("SELECT count(*) FROM jobs WHERE status='done' AND report_pending=0").first("count(*)")).toBe(100);
      expect(await raw.prepare("SELECT count(*) FROM execution_slots WHERE task_id IS NOT NULL").first("count(*)")).toBe(0);
      expect(await raw.prepare("SELECT count(*) FROM account_locks").first("count(*)")).toBe(0);
      const batch=await raw.prepare("SELECT finished_at,round,summary FROM batches").first<any>();expect(batch.finished_at).toBeGreaterThan(0);expect(batch.round).toBe(6);expect(batch.summary).toContain("签到成功 99");expect(batch.summary).toContain("执行异常 1");
      expect(lost&&reportFailed&&sendFailed).toBe(true);console.log("100-account serial batch:",starts.length,"executions, peak",peak,"rounds",batch.round);
    }finally{now.mockRestore();}
  },60000);
});
