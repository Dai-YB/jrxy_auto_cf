import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {env} from "cloudflare:workers";
import {reset,applyD1Migrations,createExecutionContext} from "cloudflare:test";
import worker from "../src/index";
import {saveAccount,listAccounts} from "../src/storage";
import {enqueue,processJob,jobView} from "../src/jobs";
import {tick} from "../src/scheduler";
import {adminHeaders} from "./helpers";
import type {Env,Job,Result} from "../src/types";

const bindings=env as unknown as Env&{TEST_MIGRATIONS:any[]};
const id="u_11111111111111111111",name="测试同学",second="u_22222222222222222222";
let e:Env,clock:number;
beforeEach(async()=>{
  await reset();await applyD1Migrations(bindings.DB,bindings.TEST_MIGRATIONS);
  clock=Date.parse("2026-11-30T14:00:00Z");vi.spyOn(Date,"now").mockImplementation(()=>clock);
  e={...bindings,MAX_RETRIES:"5",JRXY_INTERVAL:"0",JOBS:{send:vi.fn().mockResolvedValue(undefined)} as any};
});
afterEach(()=>vi.restoreAllMocks());
async function account(key=id,displayName:string|undefined=name){
  await saveAccount(e,key,{schoolName:"模拟学校",username:key===id?"student-one":"student-two",password:"synthetic-password",type:2,
    ...(displayName?{displayName}:{}),notifyOption:{method:2,rcvOption:"SCTexample"}},true);
}
async function logs(){
  const response=await worker.fetch(new Request("https://manager.example/api/logs",{headers:await adminHeaders(e)}),e,createExecutionContext());
  expect(response.status).toBe(200);return (await response.json() as any).logs as any[];
}
async function scheduled(){
  await account();clock+=300000;
  await e.DB.prepare("UPDATE schedule SET enabled=1,initialized=1,effective_after=0,time='22:05'").run();
  await tick(e);
  return (await e.DB.prepare("SELECT * FROM jobs WHERE trigger='schedule'").first<Job>())!;
}
async function nextRound(job:Job){clock=(await e.DB.prepare("SELECT round_due FROM batches WHERE id=?").bind(job.batch_id).first<number>("round_due"))!;}

describe("account names in execution views and notifications",()=>{
  it("resolves old log headings, batch summaries and job views without storing plaintext names",async()=>{
    await account();await account(second,"另一同学");
    const ids=await enqueue(e,[id,second],"dry","批量");
    for(const job of ids)await processJob(e,job,async()=>({status:"dry",message:"探测通过"}));
    const rows=await logs(),own=rows.find(row=>row.account===id&&row.kind.startsWith("批量探测"));
    expect(own.kind).toBe(`批量探测[${name}]`);
    const summary=rows.find(row=>row.kind==="批量汇总");
    expect(summary.detail).toContain(`${name}：探测通过`);expect(summary.detail).toContain("另一同学：探测通过");
    expect(summary.detail).not.toContain("u_");
    expect((await jobView(e,ids))[0]).toMatchObject({account:id,displayName:name});
    const stored=await e.DB.prepare("SELECT kind,detail FROM sign_log").all();
    expect(JSON.stringify(stored.results)).not.toContain(name);expect(JSON.stringify(stored.results)).not.toContain("另一同学");
    await saveAccount(e,id,{displayName:"修改后的名称"},false);
    expect((await logs()).find(row=>row.id===own.id).kind).toBe("批量探测[修改后的名称]");
    expect((await jobView(e,[ids[0]]))[0].displayName).toBe("修改后的名称");
  });
  it("uses a school username for legacy generated IDs without a display name",async()=>{
    await account(id,"");
    expect((await listAccounts(e))[0]).toMatchObject({name:id,displayName:"student-one"});
    const transport=vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({code:0}));
    const [job]=await enqueue(e,[id],"submit");await processJob(e,job,async()=>({status:"success",message:"签到成功"}));
    const payload=new URLSearchParams(String(transport.mock.calls[0][1]?.body));
    expect(payload.get("title")).toBe("student-one 签到成功");expect(payload.get("desp")).not.toContain(id);
  });
  it("keeps the first five scheduled failures silent and sends one final failure after the fifth retry",async()=>{
    const job=await scheduled();expect(job.max_attempts).toBe(6);
    const transport=vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({code:0}));
    const run=vi.fn(async():Promise<Result>=>({status:"error",message:"上游服务暂不可用",retryable:true}));
    for(let attempt=1;attempt<=6;attempt++){
      await processJob(e,job.id,run);expect(transport).toHaveBeenCalledTimes(attempt===6?1:0);
      await nextRound(job);
    }
    await processJob(e,job.id,run);expect(run).toHaveBeenCalledTimes(6);expect(transport).toHaveBeenCalledTimes(1);
    const payload=new URLSearchParams(String(transport.mock.calls[0][1]?.body));
    expect(payload.get("title")).toBe(`${name} 签到失败`);expect(payload.get("desp")).toContain(`账号：${name}`);expect(payload.get("desp")).not.toContain(id);
  });
  it("notifies success immediately under the account name and never reruns the completed job",async()=>{
    const job=await scheduled(),transport=vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({code:0}));
    const run=vi.fn().mockResolvedValueOnce({status:"error",message:"temporary",retryable:true}).mockResolvedValue({status:"success",message:"confirmed"});
    await processJob(e,job.id,run);expect(transport).not.toHaveBeenCalled();await nextRound(job);
    await processJob(e,job.id,run);await processJob(e,job.id,run);
    expect(run).toHaveBeenCalledTimes(2);expect(transport).toHaveBeenCalledTimes(1);
    expect(new URLSearchParams(String(transport.mock.calls[0][1]?.body)).get("title")).toBe(`${name} 签到成功`);
  });
  it("keeps manual runs single-shot and notifies their terminal failure by name",async()=>{
    await account();const [job]=await enqueue(e,[id],"submit");
    const transport=vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({code:0}));
    await processJob(e,job,async()=>({status:"error",message:"temporary",retryable:true}));
    expect(await e.DB.prepare("SELECT status,attempts,max_attempts FROM jobs WHERE id=?").bind(job).first()).toEqual({status:"done",attempts:1,max_attempts:1});
    expect(transport).toHaveBeenCalledTimes(1);
    expect(new URLSearchParams(String(transport.mock.calls[0][1]?.body)).get("title")).toBe(`${name} 签到失败`);
  });
});
