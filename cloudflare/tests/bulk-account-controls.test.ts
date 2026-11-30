import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {env} from "cloudflare:workers";
import {reset,applyD1Migrations,createExecutionContext,waitOnExecutionContext} from "cloudflare:test";
import {saveAccount,listAccounts,getAccount,setPaused,deleteAccount} from "../src/storage";
import {enqueue,processJob,dispatch,advanceBatch} from "../src/jobs";
import {cleanupExpiredAccounts,purgeGrantedAccount} from "../src/expiry";
import {adminHeaders} from "./helpers";
import worker from "../src/index";
import type {Env} from "../src/types";
const bindings=env as unknown as Env&{TEST_MIGRATIONS:any[]},DAY=86400000;let e:Env,now:number,headers:Record<string,string>;
beforeEach(async()=>{
  await reset();await applyD1Migrations(bindings.DB,bindings.TEST_MIGRATIONS);now=Date.now();vi.spyOn(Date,"now").mockImplementation(()=>now);
  e={...bindings,JRXY_INTERVAL:"0",JOBS:{send:vi.fn().mockResolvedValue(undefined)} as any};headers=await adminHeaders(e);
  await e.DB.prepare("INSERT INTO redemption_batches(id,note,school_name,task_type,longitude,latitude,address,duration_seconds,created_at) VALUES('batch','','模拟学校',2,120,30,'合成位置',86400,?)").bind(now).run();
});
afterEach(()=>vi.restoreAllMocks());
async function user(name:string,until:number|null=now+DAY){
  await saveAccount(e,name,{schoolName:"模拟学校",username:"student-"+name,password:"synthetic-password",type:2,deviceId:"fixed-"+name},true);
  if(until!==null){
    await e.DB.prepare("INSERT INTO redemption_codes(id,batch_id,code_hash,suffix,status,used_at,authorization_until) VALUES(?,'batch',?,'123456','used',?,?)").bind("code-"+name,"hash-"+name,now-DAY,until).run();
    await e.DB.prepare("UPDATE accounts SET grant_code_id=?,authorization_from=?,authorization_until=? WHERE name=?").bind("code-"+name,now-DAY,until,name).run();
  }
}
async function row(name:string){return e.DB.prepare("SELECT * FROM accounts WHERE name=?").bind(name).first<any>();}
async function request(path:string,body:any,auth=headers){const ctx=createExecutionContext(),response=await worker.fetch(new Request("https://manager.example"+path,{method:"POST",headers:auth,body:JSON.stringify(body)}),e,ctx);await waitOnExecutionContext(ctx);return {status:response.status,body:await response.json() as any};}
const extend=(names:string[],durationValue=1,durationUnit="days",requestId=crypto.randomUUID())=>request("/api/accounts/authorization/extend",{names,durationValue,durationUnit,requestId});
const pause=(names:string[],paused:boolean)=>request("/api/accounts/pause/batch",{names,paused});
describe("bulk authorization and account controls",()=>{
  it("adds equal duration to different deadlines and preserves encrypted config, device and pause",async()=>{
    await user("a",now+DAY);await user("b",now+3*DAY);await setPaused(e,"b",true);const beforeA=await row("a"),beforeB=await row("b");
    const response=await extend(["a","b"],2);expect(response.status).toBe(200);expect(response.body).toMatchObject({updated:2,skipped:0});
    for(const [name,before] of [["a",beforeA],["b",beforeB]] as const){const after=await row(name);expect(after.authorization_until).toBe(before.authorization_until+2*DAY);expect(after.config).toBe(before.config);expect(after.device_id).toBe(before.device_id);expect(after.paused).toBe(before.paused);expect(after.pause_version).toBe(before.pause_version);
      expect(await e.DB.prepare("SELECT authorization_until FROM redemption_codes WHERE id=?").bind("code-"+name).first("authorization_until")).toBe(after.authorization_until);}
    expect(await e.DB.prepare("SELECT count(*) FROM jobs").first("count(*)")).toBe(0);
  });
  it("makes repeated extension idempotent and independently authorized requests cumulative",async()=>{
    await user("a");const id=crypto.randomUUID();const responses=await Promise.all([extend(["a"],12,"hours",id),extend(["a"],12,"hours",id)]);
    expect(responses.every(response=>response.status===200)).toBe(true);expect(responses[0].body).toEqual(responses[1].body);expect((await row("a")).authorization_until).toBe(now+1.5*DAY);
    const conflict=await extend(["a"],1,"days",id);expect(conflict.status).toBe(409);
    await Promise.all([extend(["a"],1),extend(["a"],1)]);expect((await row("a")).authorization_until).toBe(now+3.5*DAY);
    const stored=JSON.stringify((await e.DB.prepare("SELECT * FROM account_operations").all()).results);expect(stored).not.toMatch(/student-|synthetic-password|fixed-a|code-a/);
  });
  it("reports unlimited, missing, retention-expired and insufficient extensions without changing them",async()=>{
    await user("unlimited",null);await user("old",now-7*DAY);await user("short",now-2*DAY);await user("ok",now-DAY);
    const response=await extend(["unlimited","missing","old","short","ok"],2);expect(response.status).toBe(200);expect(response.body).toMatchObject({updated:1,skipped:4,reasons:{unlimited:1,unavailable:1,retentionExpired:1,insufficient:1}});
    expect((await row("short")).authorization_until).toBe(now-2*DAY);expect((await row("ok")).authorization_until).toBe(now+DAY);
    expect((await row("ok")).resume_after).toBe(now);expect((await row("unlimited")).authorization_until).toBeNull();
  });
  it("retains expired accounts for seven days but immediately blocks school execution",async()=>{
    await user("a");const [id]=await enqueue(e,["a"],"submit");const before=await row("a");now+=DAY+1;
    const run=vi.fn();await processJob(e,id,run);await cleanupExpiredAccounts(e);expect(run).not.toHaveBeenCalled();expect((await row("a")).config).toBe(before.config);
    await expect(getAccount(e,"a")).rejects.toMatchObject({code:410});await expect(enqueue(e,["a"],"submit")).rejects.toMatchObject({code:410});
    const accounts=await listAccounts(e);expect(accounts[0]).toMatchObject({name:"a",expired:true,renewable:true,cleanup_at:before.authorization_until+7*DAY});
    expect(await e.DB.prepare("SELECT status FROM jobs WHERE id=?").bind(id).first("status")).toBe("done");
    await advanceBatch(e,(await e.DB.prepare("SELECT batch_id FROM jobs WHERE id=?").bind(id).first<string>("batch_id"))!);
    expect(await e.DB.prepare("SELECT finished_at FROM batches").first("finished_at")).not.toBeNull();
  });
  it("removes data only at the retention boundary and never restores a used code",async()=>{
    await user("a",now-DAY);const original=await row("a");now=original.authorization_until+7*DAY-1;await cleanupExpiredAccounts(e);expect(await row("a")).not.toBeNull();
    now++;await cleanupExpiredAccounts(e);expect(await row("a")).toBeNull();headers=await adminHeaders(e);const response=await extend(["a"]);expect(response.body).toMatchObject({updated:0,reasons:{unavailable:1}});
    expect(await e.DB.prepare("SELECT status FROM redemption_codes WHERE id='code-a'").first("status")).toBe("used");
  });
  it("renewal cancels old attempts and cannot make an in-flight pre-expiry job submit",async()=>{
    await user("a",now+1000);const [id]=await enqueue(e,["a"],"submit");let submitted=false;
    await processJob(e,id,async(_account,_device,_mode,options)=>{now+=1001;expect((await extend(["a"],2)).body.updated).toBe(1);
      try{await options!.beforeSubmit!({signInstanceWid:"target",signWid:"sign"});submitted=true;}catch{}
      return {status:"success",message:"stale execution must not overwrite cancellation"};
    });expect(submitted).toBe(false);const old=await e.DB.prepare("SELECT status,result FROM jobs WHERE id=?").bind(id).first<any>();expect(old.status).toBe("done");expect(JSON.parse(old.result).status).toBe("expired");
    const [fresh]=await enqueue(e,["a"],"submit");expect(fresh).not.toBe(id);
  });
  it("retains unresolved submission checkpoints across expiry and renewal",async()=>{
    await user("a",now+1000);const [id]=await enqueue(e,["a"],"submit"),checkpoint={signInstanceWid:"target",signWid:"sign"};
    await processJob(e,id,async(_a,_d,_m,options)=>{await options!.beforeSubmit!(checkpoint);now+=1001;return{status:"uncertain",message:"unknown",retryable:true};});
    expect(JSON.parse((await row("a")).submission_checkpoint)).toEqual(checkpoint);await extend(["a"],2);
    const [fresh]=await enqueue(e,["a"],"submit");expect(JSON.parse((await e.DB.prepare("SELECT checkpoint FROM jobs WHERE id=?").bind(fresh).first<string>("checkpoint"))!)).toEqual(checkpoint);
  });
  it("bulk pause cancels queued submits without affecting dry/login and restore never revives cancelled jobs",async()=>{
    await user("a");await user("b");await user("c",null);const ids=await enqueue(e,["a","b"],"submit");const [dry]=await enqueue(e,["c"],"dry");await dispatch(e);
    const response=await pause(["a","b","c"],true);expect(response.status).toBe(200);expect(response.body).toMatchObject({updated:3,unchanged:0,skipped:0});
    expect((await e.DB.prepare("SELECT status FROM jobs WHERE mode='submit'").all<any>()).results.every(job=>job.status==="done")).toBe(true);expect(await e.DB.prepare("SELECT status FROM jobs WHERE id=?").bind(dry).first("status")).toBe("pending");
    const version=(await row("a")).pause_version;expect((await pause(["a","b","c"],true)).body.unchanged).toBe(3);expect((await row("a")).pause_version).toBe(version);
    now+=1000;await pause(["a","b","c"],false);const resumed=await row("a");expect(resumed.resume_after).toBe(now);await pause(["a"],false);expect((await row("a")).resume_after).toBe(resumed.resume_after);
    const run=vi.fn();for(const id of ids)await processJob(e,id,run);expect(run).not.toHaveBeenCalled();
  });
  it("bulk resume skips expired accounts and only removes manual pause",async()=>{
    await user("a");await user("b",now-1);await setPaused(e,"a",true);await e.DB.prepare("UPDATE accounts SET paused=1 WHERE name='b'").run();
    const response=await pause(["a","b","missing"],false);expect(response.body).toMatchObject({updated:1,skipped:2,reasons:{expired:1,unavailable:1}});expect((await row("b")).paused).toBe(1);
    expect(await e.DB.prepare("SELECT count(*) FROM jobs").first("count(*)")).toBe(0);
  });
  it("reports in-flight submissions and retains their execution capacity until they finish",async()=>{
    await user("a");const [id]=await enqueue(e,["a"],"submit");
    await processJob(e,id,async(_a,_d,_m,options)=>{await options!.beforeSubmit!({signInstanceWid:"t",signWid:"s"});const response=await pause(["a"],true);expect(response.body.inFlight).toBe(1);
      expect(await e.DB.prepare("SELECT count(*) FROM execution_slots WHERE task_id=? AND owner IS NOT NULL").bind(id).first("count(*)")).toBe(1);return{status:"success",message:"already issued"};});
    expect(JSON.parse((await e.DB.prepare("SELECT result FROM jobs WHERE id=?").bind(id).first<string>("result"))!).status).toBe("success");
  });
  it("a stale cleanup candidate cannot delete an account renewed before its purge transaction",async()=>{
    await user("a",now-7*DAY+1);const selectedAt=now+1;expect((await extend(["a"],8)).body.updated).toBe(1);
    await purgeGrantedAccount(e,"a",selectedAt-7*DAY);expect(await row("a")).not.toBeNull();expect((await row("a")).authorization_until).toBe(now+DAY+1);
  });
  it("rolls back account, code, logs and idempotency receipt when a later write fails",async()=>{
    await user("a");const id=crypto.randomUUID(),before=await row("a");
    await e.DB.exec("CREATE TRIGGER reject_extension BEFORE UPDATE OF authorization_until ON accounts BEGIN SELECT RAISE(ABORT,'synthetic extension failure'); END;");
    expect((await extend(["a"],1,"days",id)).status).toBe(500);expect((await row("a")).authorization_until).toBe(before.authorization_until);
    expect(await e.DB.prepare("SELECT authorization_until FROM redemption_codes WHERE id='code-a'").first("authorization_until")).toBe(before.authorization_until);
    expect(await e.DB.prepare("SELECT count(*) FROM account_operations").first("count(*)")).toBe(0);expect(await e.DB.prepare("SELECT count(*) FROM sign_log WHERE kind='授权延期'").first("count(*)")).toBe(0);
    await e.DB.exec("DROP TRIGGER reject_extension;");expect((await extend(["a"],1,"days",id)).body.updated).toBe(1);
  });
  it("updates a still-existing enrollment receipt and reserves the identity during retention",async()=>{
    await user("a",now-1);await e.DB.prepare("INSERT INTO enrollment_attempts(id,code_id,receipt_hash,request_hash,status,account_name,created_at,expires_at,authorization_until) VALUES('receipt','code-a','receipt-hash','request-hash','succeeded','a',?,?,?)")
      .bind(now-1000,now+600000,now-1).run();
    await expect(saveAccount(e,"other",{schoolName:"模拟学校",username:"student-a",password:"synthetic-password",type:2},true)).rejects.toThrow("重复添加");
    expect((await extend(["a"],1)).body.updated).toBe(1);expect(await e.DB.prepare("SELECT authorization_until FROM enrollment_attempts WHERE id='receipt'").first("authorization_until")).toBe(now+DAY-1);
    expect(await e.DB.prepare("SELECT status FROM redemption_codes WHERE id='code-a'").first("status")).toBe("used");
  });
  it("does not catch up a schedule slot from the expired interval after renewal",async()=>{
    await user("a",now-1);const time=new Date(now+8*3600000).toISOString().slice(11,16);await e.DB.prepare("UPDATE schedule SET enabled=1,initialized=1,effective_after=0,time=?").bind(time).run();
    await extend(["a"]);const {tick}=await import("../src/scheduler");await tick(e,now);expect(await e.DB.prepare("SELECT count(*) FROM jobs").first("count(*)")).toBe(0);
  });
  it("does not replace a persisted success when authorization expires before report recovery",async()=>{
    await user("a");const [id]=await enqueue(e,["a"],"submit");await e.DB.prepare("UPDATE jobs SET status='done',report_pending=1,result=?,attempts=1,finished_at=? WHERE id=?")
      .bind(JSON.stringify({status:"success",message:"confirmed before expiry"}),now,id).run();
    await e.DB.prepare("UPDATE accounts SET authorization_until=? WHERE name='a'").bind(now-1).run();await cleanupExpiredAccounts(e);
    const job=await e.DB.prepare("SELECT status,result,report_pending FROM jobs WHERE id=?").bind(id).first<any>();expect(JSON.parse(job.result).status).toBe("success");expect(job.report_pending).toBe(0);
  });
  it("keeps the submitted request's slot until return even when renewed during its response",async()=>{
    await user("a",now+1000);const [id]=await enqueue(e,["a"],"submit");let owner:string|undefined;
    await processJob(e,id,async(_a,_d,_m,options)=>{
      await options!.beforeSubmit!({signInstanceWid:"t",signWid:"s"});owner=await e.DB.prepare("SELECT owner FROM execution_slots WHERE task_id=?").bind(id).first<string>("owner")??undefined;
      now+=1001;await extend(["a"],1);expect(await e.DB.prepare("SELECT owner FROM execution_slots WHERE task_id=?").bind(id).first("owner")).toBe(owner);
      return{status:"uncertain",message:"late response"};
    });expect(await e.DB.prepare("SELECT count(*) FROM execution_slots WHERE task_id=?").bind(id).first("count(*)")).toBe(0);
    expect((await row("a")).submission_checkpoint).not.toBeNull();
  });
  it("keeps bulk statement counts fixed when many accounts are selected",async()=>{
    const names=Array.from({length:100},(_,index)=>"bulk"+index);for(const name of names)await user(name);
    const {extendAuthorizations,setPausedBatch}=await import("../src/storage"),raw=e.DB;let queries=0;
    const wrap=(s:any):any=>({raw:s,bind:(...v:any[])=>wrap(s.bind(...v)),first:async(...v:any[])=>{queries++;return s.first(...v);},run:async()=>{queries++;return s.run();},all:async()=>{queries++;return s.all();}});
    const measured={...e,DB:{prepare:(sql:string)=>wrap(raw.prepare(sql)),batch:async(statements:any[])=>{queries+=statements.length;return raw.batch(statements.map(s=>s.raw));}} as any};
    expect((await extendAuthorizations(measured,{names,durationValue:1,durationUnit:"days",requestId:crypto.randomUUID()})).updated).toBe(100);expect(queries).toBeLessThanOrEqual(15);
    queries=0;expect((await setPausedBatch(measured,{names,paused:true})).updated).toBe(100);expect(queries).toBeLessThanOrEqual(10);
    queries=0;expect((await setPausedBatch(measured,{names,paused:false})).updated).toBe(100);expect(queries).toBeLessThanOrEqual(10);
  },15000);
  it("manual deletion remains immediate during retention",async()=>{await user("a",now-1);await deleteAccount(e,"a");expect(await row("a")).toBeNull();});
  it("validates inputs and administrator CSRF without changing deadlines",async()=>{
    await user("a");for(const body of [{names:[],durationValue:1,durationUnit:"days",requestId:crypto.randomUUID()},{names:["a"],durationValue:0,durationUnit:"days",requestId:crypto.randomUUID()},{names:["a"],durationValue:366,durationUnit:"days",requestId:crypto.randomUUID()},{names:["a"],durationValue:1.5,durationUnit:"hours",requestId:crypto.randomUUID()},{names:["a"],durationValue:1,durationUnit:"days",requestId:"bad"}])expect((await request("/api/accounts/authorization/extend",body)).status).toBe(400);
    for(const names of [Array(101).fill("a"),["a","invalid name"]]){
      expect((await request("/api/accounts/pause/batch",{names,paused:true})).status).toBe(400);
      expect((await request("/api/accounts/authorization/extend",{names,durationValue:1,durationUnit:"days",requestId:crypto.randomUUID()})).status).toBe(400);
    }
    expect((await request("/api/accounts/pause/batch",{names:["a"],paused:"true"})).status).toBe(400);
    expect((await request("/api/accounts/authorization/extend",{names:["a"],durationValue:1,durationUnit:"days",requestId:crypto.randomUUID()},{"Content-Type":"application/json",Origin:"https://manager.example"})).status).toBe(401);
    expect((await request("/api/accounts/pause/batch",{names:["a"],paused:true},{...headers,"X-CSRF-Token":"bad"})).status).toBe(403);expect((await row("a")).authorization_until).toBe(now+DAY);
  });
});
