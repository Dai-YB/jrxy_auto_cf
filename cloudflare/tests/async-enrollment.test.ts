import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {env} from "cloudflare:workers";
import {reset,applyD1Migrations,createExecutionContext,waitOnExecutionContext,createMessageBatch,getQueueResult} from "cloudflare:test";
import worker from "../src/index";
import {dispatchEnrollments} from "../src/redemption";
import {reserveSlot,releaseSlot} from "../src/execution";
import {randomBytes} from "node:crypto";
import {createCodeBatch,publicRedemption,processEnrollment,enrollmentStatus,cleanupEnrollments,revokeCode} from "../src/redemption";
import {enqueue,processJob} from "../src/jobs";
import {getAccount,listAccounts,setPausedBatch,extendAuthorizations,deleteAccount} from "../src/storage";
import {tick} from "../src/scheduler";
import {EngineError,type Env} from "../src/types";
const bindings=env as unknown as Env&{TEST_MIGRATIONS:any[]};let e:Env,clock:number;
const key="SCTsynthetickey",name="合成显示姓名";
beforeEach(async()=>{await reset();await applyD1Migrations(bindings.DB,bindings.TEST_MIGRATIONS);clock=Date.now();vi.spyOn(Date,"now").mockImplementation(()=>clock);e={...bindings,JRXY_INTERVAL:"0",JOBS:{send:vi.fn().mockResolvedValue(undefined)} as any};});
afterEach(()=>vi.restoreAllMocks());
async function start(notify=true){
  const batch=await createCodeBatch(e,{quantity:1,schoolName:"模拟学校",type:2,lon:120,lat:30,address:"合成位置",durationValue:1,durationUnit:"days"}) as any;
  const receipt=randomBytes(32).toString("base64url"),path="/api/public/redemption/start";
  const response=await publicRedemption(new Request("https://manager.example"+path,{method:"POST",headers:{Origin:"https://manager.example","Content-Type":"application/json"},body:JSON.stringify({code:batch.codes[0],displayName:name,username:"synthetic-user",password:"synthetic-password",receipt,notifyEnabled:notify,sendKey:notify?key:"",consent:true})}),e,path);
  return{response,receipt,code:batch.codes[0],attempt:(await e.DB.prepare("SELECT * FROM enrollment_attempts ORDER BY rowid DESC LIMIT 1").first<any>())!};
}
const transient=()=>new EngineError("synthetic timeout","error",true,{stage:"login_submit",kind:"timeout"});
const ok=()=>vi.fn().mockResolvedValue({});
async function attempt(id:string){return (await e.DB.prepare("SELECT * FROM enrollment_attempts WHERE id=?").bind(id).first<any>())!;}
describe("immediate admission and bounded background verification",()=>{
  it("immediately lists a fixed-device pending account without claiming activation or school access",async()=>{
    const transport=vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("must not contact school"));const {response,receipt,attempt:a}=await start();
    expect(response.status).toBe(202);expect(await response.json()).toMatchObject({status:"pending",accepted:true});expect(transport).not.toHaveBeenCalled();
    const users=await listAccounts(e);expect(users).toHaveLength(1);expect(users[0]).toMatchObject({displayName:name,verification_status:"pending",verified:false,authorization_until:null});
    expect(users[0].deviceId).toMatch(/^[a-f0-9-]{36}$/);expect(await e.DB.prepare("SELECT status FROM redemption_codes").first("status")).toBe("reserved");
    expect(await enrollmentStatus(e,receipt)).toMatchObject({status:"pending",accepted:true,attempts:0,maxAttempts:3});
    const stored=await e.DB.prepare("SELECT config,device_id FROM accounts").first<any>();expect(stored.config).not.toMatch(/synthetic-password|synthetic-user|合成显示姓名|SCTsynthetickey/);expect(a.expires_at-a.created_at).toBeGreaterThanOrEqual(3600000);
  });
  it("never admits a pending identity through manual, batch, schedule, resume, edit or extension",async()=>{
    const {attempt:a}=await start(false);const row=await e.DB.prepare("SELECT * FROM accounts").first<any>();
    await expect(enqueue(e,[row.name],"submit")).rejects.toThrow("验证");await expect(getAccount(e,row.name)).rejects.toThrow("验证");
    expect(await enqueue(e,[row.name],"submit","批量")).toEqual([]);
    expect((await setPausedBatch(e,{names:[row.name],paused:false})).updated).toBe(0);
    expect((await extendAuthorizations(e,{names:[row.name],durationValue:1,durationUnit:"days",requestId:crypto.randomUUID()})).updated).toBe(0);
    const time=new Date(clock+8*3600000).toISOString().slice(11,16);await e.DB.prepare("UPDATE schedule SET enabled=1,initialized=1,effective_after=0,time=?").bind(time).run();await tick(e,clock);
    expect(await e.DB.prepare("SELECT count(*) FROM jobs").first("count(*)")).toBe(0);expect((await attempt(a.id)).status).toBe("pending");
  });
  it("retries two transient failures, keeps the same device, and sends exactly one success notice on the third attempt",async()=>{
    const transport=vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({code:0}));const {attempt:a,receipt}=await start();
    const before=await e.DB.prepare("SELECT * FROM accounts").first<any>(),devices:string[]=[];
    const login=vi.fn(async()=>{devices.push((await e.DB.prepare("SELECT device_id FROM accounts").first<any>()).device_id);if(devices.length<3)throw transient();return {} as any;});
    for(let i=1;i<=3;i++){
      await processEnrollment(e,a.id,login);expect(login).toHaveBeenCalledTimes(i);
      const state=await attempt(a.id);expect(state.attempts).toBe(i);
      if(i<3){expect(state.status).toBe("pending");expect(transport).not.toHaveBeenCalled();await processEnrollment(e,a.id,login);expect(login).toHaveBeenCalledTimes(i);clock=state.next_at;}
    }
    expect(new Set(devices)).toEqual(new Set([before.device_id]));const account=await e.DB.prepare("SELECT * FROM accounts").first<any>();expect(account.verified).toBe(1);expect(account.authorization_from).toBe(clock);expect(account.authorization_until-clock).toBe(86400000);
    expect(await enrollmentStatus(e,receipt)).toMatchObject({status:"succeeded",attempts:3});expect(await attempt(a.id)).toMatchObject({error_code:null,diagnostic:null,next_at:0});expect(transport).toHaveBeenCalledTimes(1);
    const form=new URLSearchParams(String(transport.mock.calls[0][1]?.body));expect(form.get("title")).toBe(name+" 授权成功");expect(form.get("desp")).not.toMatch(/synthetic-user|synthetic-password|u_[a-f0-9]+/);
    await processEnrollment(e,a.id,login);await cleanupEnrollments(e,clock);expect(login).toHaveBeenCalledTimes(3);expect(transport).toHaveBeenCalledTimes(1);
    expect((await attempt(a.id)).notification_payload).toBe("");expect(await e.DB.prepare("SELECT count(*) FROM jobs").first("count(*)")).toBe(0);
  });
  it("releases a code only after all three temporary failures and sends one final failure notice",async()=>{
    const transport=vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({code:0})),{attempt:a,receipt,code}=await start(),login=vi.fn().mockRejectedValue(transient());
    for(let i=1;i<=3;i++){await processEnrollment(e,a.id,login);if(i<3){expect(transport).not.toHaveBeenCalled();expect(await e.DB.prepare("SELECT status FROM redemption_codes").first("status")).toBe("reserved");clock=(await attempt(a.id)).next_at;}}
    expect(await enrollmentStatus(e,receipt)).toMatchObject({status:"failed",attempts:3});expect(await e.DB.prepare("SELECT count(*) FROM accounts").first("count(*)")).toBe(0);
    expect(await e.DB.prepare("SELECT status FROM redemption_codes").first("status")).toBe("unused");expect(transport).toHaveBeenCalledTimes(1);expect(new URLSearchParams(String(transport.mock.calls[0][1]?.body)).get("title")).toBe(name+" 授权失败");
    const stored=await attempt(a.id);expect(stored).toMatchObject({credentials:"",account_config:"",device_id:"",identity_key:null,notification_payload:"",report_pending:0});
    const path="/api/public/redemption/check";expect((await publicRedemption(new Request("https://manager.example"+path,{method:"POST",headers:{Origin:"https://manager.example","Content-Type":"application/json"},body:JSON.stringify({code})}),e,path)).status).toBe(200);
  });
  it.each([new EngineError("用户名密码不匹配"),new EngineError("需要验证码","captcha"),new EngineError("上游限制访问","fail",false,{stage:"login_submit",kind:"http",httpStatus:429})])("stops nonrecoverable login failures without three repeated password attempts",async failure=>{
    const transport=vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({code:0})),{attempt:a}=await start(),login=vi.fn().mockRejectedValue(failure);
    await processEnrollment(e,a.id,login);clock+=60000;await processEnrollment(e,a.id,login);expect(login).toHaveBeenCalledTimes(1);expect(transport).toHaveBeenCalledTimes(1);expect((await attempt(a.id)).status).toBe("failed");
  });
  it("no-key users get status updates without any push",async()=>{
    const transport=vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("no external push")),{attempt:a,receipt}=await start(false);
    await processEnrollment(e,a.id,ok());expect(transport).not.toHaveBeenCalled();expect(await enrollmentStatus(e,receipt)).toMatchObject({status:"succeeded",notifyEnabled:false});
  });
  it("deleting a pending account cancels verification and preserves its unused code",async()=>{
    const {attempt:a}=await start(false),row=await e.DB.prepare("SELECT name FROM accounts").first<any>();await deleteAccount(e,row.name);
    const login=ok();await processEnrollment(e,a.id,login);expect(login).not.toHaveBeenCalled();expect(await e.DB.prepare("SELECT status FROM redemption_codes").first("status")).toBe("unused");expect(await e.DB.prepare("SELECT count(*) FROM accounts").first("count(*)")).toBe(0);
  });
  it("revoking a code during validation cannot activate or send a success notice",async()=>{
    const transport=vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({code:0})),{attempt:a}=await start();
    await processEnrollment(e,a.id,vi.fn(async()=>{await revokeCode(e,a.code_id);return {} as any;}));
    expect(await e.DB.prepare("SELECT count(*) FROM accounts").first("count(*)")).toBe(0);expect(await e.DB.prepare("SELECT status FROM redemption_codes").first("status")).toBe("revoked");expect(transport).not.toHaveBeenCalled();
  });
  it("returns accepted before a slow queue send finishes",async()=>{
    const generated=await createCodeBatch(e,{quantity:1,schoolName:"模拟学校",type:2,lon:120,lat:30,address:"位置"}) as any,release=Promise.withResolvers<void>();
    (e.JOBS.send as any).mockImplementation(()=>release.promise);const ctx=createExecutionContext();
    const request=new Request("https://manager.example/api/public/redemption/start",{method:"POST",headers:{Origin:"https://manager.example","Content-Type":"application/json"},body:JSON.stringify({code:generated.codes[0],displayName:name,username:"synthetic-user",password:"synthetic-password",receipt:randomBytes(32).toString("base64url"),consent:true})});
    try{const response=await worker.fetch(request,e,ctx);expect(response.status).toBe(202);expect(await response.json()).toMatchObject({accepted:true});expect(await e.DB.prepare("SELECT verified FROM accounts").first("verified")).toBe(0);}finally{release.resolve();await waitOnExecutionContext(ctx);}
  });
  it("preserves attempts while waiting for capacity, and Cron only requeues interrupted verification",async()=>{
    await reserveSlot(e,"job","busy");const {attempt:a}=await start(false),login=ok();await processEnrollment(e,a.id,login);expect(login).not.toHaveBeenCalled();expect((await attempt(a.id)).attempts).toBe(0);
    await releaseSlot(e,"job","busy",null);await e.DB.prepare("UPDATE enrollment_attempts SET status='verifying',attempts=1,owner='stale',lease_until=? WHERE id=?").bind(clock-1,a.id).run();
    const transport=vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("Cron must not login"));await cleanupEnrollments(e,clock);expect(transport).not.toHaveBeenCalled();expect(await attempt(a.id)).toMatchObject({status:"pending",attempts:1,next_at:clock+60000});
    await processEnrollment(e,a.id,login);expect(login).not.toHaveBeenCalled();clock+=60000;await processEnrollment(e,a.id,login);expect(login).toHaveBeenCalledTimes(1);expect((await attempt(a.id)).attempts).toBe(2);
  });
  it("a competing stale delivery cannot cancel a retry just scheduled by another consumer",async()=>{
    const {attempt:a}=await start(false),raw=e.DB;let compete=true;
    const wrap=(s:any,sql:string):any=>({raw:s,sql,bind:(...v:any[])=>wrap(s.bind(...v),sql),first:(...v:any[])=>s.first(...v),all:()=>s.all(),run:()=>s.run()});
    const raced={...e,DB:{prepare:(sql:string)=>wrap(raw.prepare(sql),sql),batch:async(statements:any[])=>{
      if(compete&&statements.some(s=>s.sql.startsWith("UPDATE enrollment_attempts SET status='verifying'"))){compete=false;await processEnrollment(e,a.id,vi.fn().mockRejectedValue(transient()));}
      return raw.batch(statements.map(s=>s.raw));
    }}} as any;
    const login=ok();await processEnrollment(raced,a.id,login);expect(login).not.toHaveBeenCalled();expect(await attempt(a.id)).toMatchObject({status:"pending",attempts:1,next_at:clock+60000});
    expect(await e.DB.prepare("SELECT status FROM redemption_codes").first("status")).toBe("reserved");clock+=60000;await processEnrollment(e,a.id,login);expect((await attempt(a.id)).status).toBe("succeeded");
  });
  it("does not repeat notification or login after a notification-result save fails",async()=>{
    const {attempt:a}=await start(),raw=e.DB;let fail=true;
    const wrap=(s:any,sql:string):any=>({raw:s,bind:(...v:any[])=>wrap(s.bind(...v),sql),first:(...v:any[])=>s.first(...v),all:()=>s.all(),run:()=>{if(fail&&sql.startsWith("UPDATE enrollment_attempts SET notification_result=")){fail=false;throw new Error("synthetic D1 interruption");}return s.run();}});
    const broken={...e,DB:{prepare:(sql:string)=>wrap(raw.prepare(sql),sql),batch:(statements:any[])=>raw.batch(statements.map(s=>s.raw))}} as any;
    const transport=vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({code:0})),login=ok();
    await expect(processEnrollment(broken,a.id,login)).rejects.toThrow("报告待恢复");expect(await attempt(a.id)).toMatchObject({status:"succeeded",notified:1,report_pending:1});
    await processEnrollment(e,a.id,login);expect(login).toHaveBeenCalledTimes(1);expect(transport).toHaveBeenCalledTimes(1);expect(await attempt(a.id)).toMatchObject({report_pending:0,notification_payload:""});
    expect((await attempt(a.id)).notification_result).toContain("未知");
  });
  it("cannot activate a pending account deleted after verification but before commit",async()=>{
    const {attempt:a}=await start(false),raw=e.DB;let remove=true;
    const wrap=(s:any,sql:string):any=>({raw:s,sql,bind:(...v:any[])=>wrap(s.bind(...v),sql),first:(...v:any[])=>s.first(...v),all:()=>s.all(),run:()=>s.run()});
    const raced={...e,DB:{prepare:(sql:string)=>wrap(raw.prepare(sql),sql),batch:async(statements:any[])=>{if(remove&&statements.some(s=>s.sql.startsWith("UPDATE accounts SET config=(SELECT account_config"))){remove=false;await deleteAccount(e,a.account_name);}return raw.batch(statements.map(s=>s.raw));}}} as any;
    await processEnrollment(raced,a.id,ok());expect(await e.DB.prepare("SELECT count(*) FROM accounts").first("count(*)")).toBe(0);expect(await attempt(a.id)).toMatchObject({status:"failed",report_pending:0});expect(await e.DB.prepare("SELECT status FROM redemption_codes").first("status")).toBe("unused");
  });
  it("late stale verification cannot fail a newer verification owner",async()=>{
    const {attempt:a}=await start(false),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    const first=processEnrollment(e,a.id,vi.fn(async()=>{entered.resolve();await release.promise;throw transient();}));await entered.promise;
    const old=await attempt(a.id);clock=old.lease_until+1;await cleanupEnrollments(e,clock);clock=(await attempt(a.id)).next_at;
    const enteredNew=Promise.withResolvers<void>(),releaseNew=Promise.withResolvers<void>();const second=processEnrollment(e,a.id,vi.fn(async()=>{enteredNew.resolve();await releaseNew.promise;return {};}));await enteredNew.promise;
    const newOwner=(await attempt(a.id)).owner;release.resolve();await first;expect(await attempt(a.id)).toMatchObject({status:"verifying",owner:newOwner});releaseNew.resolve();await second;expect((await attempt(a.id)).status).toBe("succeeded");
  });
  it("finishes three transient failures through the real Queue consumer and only pushes final failure",async()=>{
    const {attempt:a}=await start();let logins=0,pushes=0;const transport=vi.spyOn(globalThis,"fetch").mockImplementation(async input=>{if(String(input).startsWith("https://sctapi.ftqq.com/")){pushes++;return Response.json({code:0});}logins++;return new Response("synthetic outage",{status:503});});
    try{for(let round=1;round<=3;round++){
      if(round>1){clock=(await attempt(a.id)).next_at;await dispatchEnrollments(e,clock);}
      const body=(e.JOBS.send as any).mock.calls.at(-1)[0],batch=createMessageBatch("mock",[{id:"message-"+round,timestamp:clock,attempts:1,body}]);await worker.queue(batch,e);expect((await getQueueResult(batch,createExecutionContext())).explicitAcks).toContain("message-"+round);
      expect((await attempt(a.id)).attempts).toBe(round);expect(pushes).toBe(round===3?1:0);
    }expect(logins).toBe(3);expect((await attempt(a.id)).status).toBe("failed");}finally{transport.mockRestore();}
  });
  it("measures enrollment completion plus follow-up dispatch within the free query budget",async()=>{
    const {attempt:a}=await start(),raw=e.DB;let queries=0;
    const wrap=(s:any):any=>({raw:s,bind:(...v:any[])=>wrap(s.bind(...v)),first:(...v:any[])=>{queries++;return s.first(...v);},all:()=>{queries++;return s.all();},run:()=>{queries++;return s.run();}});
    const measured={...e,DB:{prepare:(sql:string)=>wrap(raw.prepare(sql)),batch:(statements:any[])=>{queries+=statements.length;return raw.batch(statements.map(s=>s.raw));}}} as Env;
    const transport=vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({code:0}));await processEnrollment(measured,a.id,ok());const {dispatch}=await import("../src/jobs");await dispatch(measured);await dispatchEnrollments(measured);
    console.log("Enrollment + follow-up D1 statements:",queries);expect(queries).toBeLessThanOrEqual(50);expect(transport).toHaveBeenCalledTimes(1);
  });
  it("only notifies the final scheduled signing failure under the display name",async()=>{
    const transport=vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({code:0})),{attempt:a}=await start();await processEnrollment(e,a.id,ok());transport.mockClear();
    const account=await e.DB.prepare("SELECT name FROM accounts").first<any>(),[id]=await enqueue(e,[account.name],"submit");await e.DB.prepare("UPDATE jobs SET trigger='schedule',max_attempts=3 WHERE id=?").bind(id).run();
    const run=vi.fn().mockResolvedValue({status:"error",message:"temporary",retryable:true});for(let round=1;round<=3;round++){
      await processJob(e,id,run);expect(transport).toHaveBeenCalledTimes(round===3?1:0);clock=(await e.DB.prepare("SELECT round_due FROM batches WHERE id=(SELECT batch_id FROM jobs WHERE id=?)").bind(id).first<number>("round_due"))!;
    }expect(new URLSearchParams(String(transport.mock.calls[0][1]?.body)).get("title")).toBe(name+" 签到失败");
  });
  it("sign notifications use the display name and intermediate retry failures remain silent",async()=>{
    const transport=vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({code:0})),{attempt:a}=await start();await processEnrollment(e,a.id,ok());transport.mockClear();
    const account=await e.DB.prepare("SELECT name FROM accounts").first<any>(),[id]=await enqueue(e,[account.name],"submit");await e.DB.prepare("UPDATE jobs SET trigger='schedule',max_attempts=3 WHERE id=?").bind(id).run();
    await processJob(e,id,vi.fn().mockResolvedValue({status:"error",message:"timeout",retryable:true}));expect(transport).not.toHaveBeenCalled();
    clock=(await e.DB.prepare("SELECT round_due FROM batches WHERE id=(SELECT batch_id FROM jobs WHERE id=?)").bind(id).first<number>("round_due"))!;
    await processJob(e,id,vi.fn().mockResolvedValue({status:"success",message:"confirmed"}));expect(transport).toHaveBeenCalledTimes(1);
    const form=new URLSearchParams(String(transport.mock.calls[0][1]?.body));expect(form.get("title")).toBe(name+" 签到成功");expect(form.get("desp")).not.toContain(account.name);
  });
});
