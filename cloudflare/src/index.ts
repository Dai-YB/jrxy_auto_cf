import { AppError, type Env, type Mode } from "./types";
import { readJson } from "./security";
import { authorize, signIn, signOut, rateLimit } from "./auth";
import { accountLabels, deleteAccount, getAccount, listAccounts, publicAccount, saveAccount, saveLog, setPaused, setPausedBatch, setPriorities, extendAuthorizations } from "./storage";
import { notifyOption, sendNotify } from "./notify";
import { admitJobs, dispatch, jobView, processJob } from "./jobs";
import { localTime, scheduleView, tick, updateSchedule } from "./scheduler";
import { extractDeviceId } from "./engine/device";
import { settings } from "./config";
import { accountDisplayName, AUTHORIZATION_RETENTION_MS } from "./identity";
import { safeExecutionReport } from "./diagnostics";
import { executionView, updateExecution } from "./execution";
import { createCodeBatch, listCodeBatches, listEnrollments, copyCodes, revokeCodes, revokeCode, publicRedemption, processEnrollment, dispatchEnrollments } from "./redemption";

const json = (data: unknown, status = 200): Response => Response.json(data, { status, headers: {
  "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer"
} });
async function api(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  if(method==="POST" && ["/api/public/redemption/check","/api/public/redemption/start","/api/public/redemption/status"].includes(path))return publicRedemption(request,env,path,ctx);
  if(path==="/api/auth/login" && method==="POST")return signIn(request,env);
  if(path==="/api/auth/logout" && method==="POST")return signOut(request,env);
  const identity=await authorize(request,env);
  if(path==="/api/auth/session" && method==="GET")return json(identity);
  if(path==="/api/execution"&&method==="GET")return json(await executionView(env));
  if(path==="/api/execution"&&method==="POST"){const result=await updateExecution(env,await readJson(request));ctx.waitUntil(dispatch(env));return json(result);}
  if(path==="/api/accounts/priority/batch"&&method==="POST")return json(await setPriorities(env,await readJson(request)));
  if(path==="/api/accounts/authorization/extend"&&method==="POST")return json(await extendAuthorizations(env,await readJson(request)));
  if(path==="/api/accounts/pause/batch"&&method==="POST"){
    const result=await setPausedBatch(env,await readJson(request));ctx.waitUntil(dispatch(env));return json(result);
  }
  if(path==="/api/redemption/batches" && method==="GET")return json(await listCodeBatches(env,url.searchParams.get("cursor")));
  const codeAction=/^\/api\/redemption\/(codes|batches)\/([A-Za-z0-9-]+)\/(copy|revoke)$/.exec(path);
  if(codeAction&&method==="POST"&&(codeAction[3]==="copy"||codeAction[1]==="batches")){
    await readJson(request);
    if(codeAction[3]==="copy"){
      await rateLimit(env,"authorization-copy",30,60_000);
      return json(await copyCodes(env,codeAction[2],codeAction[1]==="batches"));
    }
    return json(await revokeCodes(env,codeAction[2],true));
  }
  if(path==="/api/redemption/attempts" && method==="GET")return json({attempts:await listEnrollments(env)});
  if(path==="/api/redemption/batches" && method==="POST")return json(await createCodeBatch(env,await readJson(request)),201);
  const revoke=/^\/api\/redemption\/codes\/([A-Za-z0-9-]+)\/revoke$/.exec(path);
  if(revoke && method==="POST"){await revokeCode(env,revoke[1]);return json({ok:true});}
  if (path === "/api/status" && method === "GET") {
    const now=Date.now();
    const count = await env.DB.prepare(`SELECT count(*) AS n,coalesce(sum(CASE WHEN verified=1 AND (authorization_until IS NULL OR authorization_until>?) THEN paused ELSE 0 END),0) AS paused,
      coalesce(sum(CASE WHEN verified=1 AND authorization_until<=? THEN 1 ELSE 0 END),0) AS expired,
      coalesce(sum(CASE WHEN verified=0 THEN 1 ELSE 0 END),0) AS verifying FROM accounts WHERE deleted=0
      AND (authorization_until IS NULL OR authorization_until>? OR (grant_code_id IS NOT NULL AND authorization_until>?))`)
      .bind(now,now,now,now-AUTHORIZATION_RETENTION_MS).first<{n:number;paused:number;expired:number;verifying:number}>();
    const cfg=settings(env),offset=cfg.timezone;
    return json({ network:{httpTimeoutSeconds:cfg.httpTimeoutMs/1000,runTimeoutSeconds:cfg.runTimeoutMs/1000,submitTimeoutSeconds:20},platform: "Cloudflare Workers", engine_ready:true, accounts_dir:"D1 accounts", timezone:`UTC${offset >= 0 ? "+" : ""}${offset}`,
      account_count: count?.n ?? 0, paused_count:count?.paused ?? 0,expired_count:count?.expired??0,verifying_count:count?.verifying??0, execution:await executionView(env), scheduler: await scheduleView(env), server_time: localTime(Date.now(),offset) });
  }
  if (path === "/api/device-id/extract" && method === "POST") {
    const body = await readJson(request);
    const deviceId = extractDeviceId(String(body.value ?? ""), body.header as "info" | "ext", body.encoding as "base64" | "hex");
    // 不持久化请求头，不返回其中的用户、位置或令牌字段。
    return json({ deviceId });
  }
  if (path === "/api/accounts" && method === "GET") return json({ accounts: await listAccounts(env) });
  if (path === "/api/accounts" && method === "POST") {
    const body = await readJson(request);
    return json({ account: await saveAccount(env, String(body.name ?? ""), body, true) }, 201);
  }
  const match = /^\/api\/accounts\/([^/]+)(?:\/(run|test-login|sign-range|pause|test-notify))?$/.exec(path);
  if (match) {
    let name: string;
    try { name = decodeURIComponent(match[1]); } catch { throw new AppError("账号名无效"); }
    if (!match[2]) {
      if (method === "GET") { const { row, account } = await getAccount(env, name); return json(publicAccount(row, account)); }
      if (method === "POST") return json({ account: await saveAccount(env, name, await readJson(request), false) });
      if (method === "DELETE") { await deleteAccount(env, name); return json({ ok: true }); }
    } else if (method === "POST") {
      const body = await readJson(request);
      if(match[2]==="pause") {
        if(typeof body.paused!=="boolean")throw new AppError("请提供 paused 布尔值");
        const result=await setPaused(env,name,body.paused);
        ctx.waitUntil(dispatch(env));
        return json(result);
      }
      if(match[2]==="test-notify") {
        const {account}=await getAccount(env,name);
        if(notifyOption(account).method!==2 || !notifyOption(account).rcvOption)throw new AppError("请先保存并启用推送配置");
        await rateLimit(env,"notify-test:"+name,1,60_000);
        const result=await sendNotify(account,`【测试推送】${accountDisplayName(account,name)}`,"这是一条管理台测试消息，不会执行登录或签到。");
        await saveLog(env,name,"测试推送",result,"仅测试当前账号已保存的通知渠道");
        return json({ok:!result.startsWith("推送失败"),result});
      }
      const mode = match[2] === "test-login" ? "login" : match[2] === "sign-range" ? "range" : body.mode;
      if (!["dry", "submit", "login", "range"].includes(String(mode))) throw new AppError("不支持的执行模式");
      const admission = await admitJobs(env, [name], mode as Mode);
      ctx.waitUntil(dispatch(env));
      return json(admission, 202);
    }
  }
  if (path === "/api/batch-run" && method === "POST") {
    const { mode } = await readJson(request);
    if (mode !== "dry" && mode !== "submit") throw new AppError("仅支持 dry / submit");
    const names = await env.DB.prepare("SELECT name FROM accounts WHERE deleted=0 ORDER BY name").all<{name: string}>();
    const admission = await admitJobs(env, names.results.map(n => n.name), mode, "批量",true);
    ctx.waitUntil(dispatch(env));
    return json(admission, 202);
  }
  if (path === "/api/jobs" && method === "GET") return json({ jobs: await jobView(env, (url.searchParams.get("ids") ?? "").split(",").filter(Boolean)) });
  if (path === "/api/schedule" && method === "POST") return json({ scheduler: await updateSchedule(env, await readJson(request)) });
  if (path === "/api/logs" && method === "GET") {
    const raw = Number(url.searchParams.get("limit") ?? 50);
    const limit = Number.isFinite(raw) ? Math.max(1,Math.min(Math.trunc(raw),200)) : 50;
    const logs = await env.DB.prepare(`SELECT id,ts,account,kind,result,detail,diagnostic FROM sign_log WHERE
      NOT EXISTS(SELECT 1 FROM accounts a WHERE a.name=sign_log.account AND a.grant_code_id IS NOT NULL AND a.authorization_until<=?)
      AND NOT EXISTS(SELECT 1 FROM jobs j JOIN accounts a ON a.name=j.account WHERE j.batch_id=sign_log.batch_id AND a.grant_code_id IS NOT NULL AND a.authorization_until<=?)
      ORDER BY id DESC LIMIT ?`).bind(Date.now(),Date.now(),limit).all<any>();
    const names=logs.results.flatMap(row=>row.account?[row.account]:row.kind.endsWith("汇总")?
      String(row.detail??"").split("\n").flatMap(line=>line.includes("：")?[line.slice(0,line.indexOf("："))]:[]):[]);
    const labels=await accountLabels(env,names);
    return json({ logs: logs.results.map(row => {
      let diagnostic=null;try{diagnostic=safeExecutionReport(JSON.parse(row.diagnostic??"null"));}catch{}
      let kind=row.kind,detail=row.detail;
      const displayName=row.account?labels.get(row.account):undefined;
      if(displayName){
        const marker=`[${row.account}]`;
        kind=kind.endsWith(marker)?kind.slice(0,-marker.length)+`[${displayName}]`:`${kind}[${displayName}]`;
      }else if(kind.endsWith("汇总")){
        detail=String(detail??"").split("\n").map(line=>{
          const separator=line.indexOf("："),label=labels.get(line.slice(0,separator));
          return separator>=0&&label?label+line.slice(separator):line;
        }).join("\n");
      }
      return {...row,kind,detail,displayName,diagnostic,ts:localTime(row.ts,settings(env).timezone)};
    }) });
  }
  if (path === "/api/logs/clear" && method === "POST") {
    await env.DB.prepare("DELETE FROM sign_log").run();
    await saveLog(env,null,"日志管理","日志已清空","由 Web 页面手动清除");
    return json({ ok: true });
  }
  throw new AppError("接口不存在或请求方法不支持", 404);
}
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const path=new URL(request.url).pathname;
    if(path==="/" || path==="/admin" || path==="/admin/"){
      const url=new URL(request.url);url.pathname=path==="/"?"/index.html":"/admin.html";
      const response=await env.ASSETS.fetch(new Request(url,request));
      const headers=new Headers(response.headers);headers.set("Cache-Control","no-store");
      return new Response(response.body,{status:response.status,headers});
    }
    if (!path.startsWith("/api/")) return env.ASSETS.fetch(request);
    try { return await api(request, env, ctx); }
    catch (e) { return json({ detail: e instanceof AppError ? e.message : "内部处理失败，请检查数据库迁移与服务配置" }, e instanceof AppError ? e.code : 500); }
  },
  async scheduled(controller: ScheduledController, env: Env): Promise<void> { await tick(env, controller.scheduledTime); },
  async queue(batch: MessageBatch<{ id: string;kind?:"enrollment";deliveryToken?:string }>, env: Env): Promise<void> {
    for (const message of batch.messages) {
      try {
        if (typeof message.body?.id !== "string" || message.body.id.length > 200 ||
          (message.body.deliveryToken!==undefined&&(typeof message.body.deliveryToken!=="string"||message.body.deliveryToken.length>100))) { message.ack(); continue; }
        if(message.body.kind==="enrollment")await processEnrollment(env,message.body.id);
        else if(message.body.kind===undefined){
          const deferred=await processJob(env,message.body.id,undefined,message.body.deliveryToken??null);
          if(deferred){message.retry({delaySeconds:deferred.retryAfter});continue;}
        }else {message.ack();continue;}
      } catch { message.retry({ delaySeconds: 60 });continue; }
      message.ack();
      // 学校执行已持久化；后续派发失败交由Cron修复，不能重试已确认的消息。
      try{await dispatch(env);await dispatchEnrollments(env);}catch{}
    }
  }
} satisfies ExportedHandler<Env, { id: string;kind?:"enrollment";deliveryToken?:string }>;
