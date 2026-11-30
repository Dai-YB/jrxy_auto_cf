"use strict";
const $ = id => document.getElementById(id);
const labels = {success:"签到成功",already:"今日已签到",no_task:"暂无待签任务",dry:"探测通过",fail:"签到失败",error:"执行异常",captcha:"需要人工验证",unsupported:"任务不支持",uncertain:"提交状态待确认",paused:"账号已暂停",expired:"授权已到期"};
const modes = {dry:"探测",submit:"签到",login:"登录测试",range:"范围获取"};
const pendingKey = "jrxy_pending_jobs_v2";
let csrfToken = "", signedIn = false, editingName = "", originalDevice = "", accounts = [], filter = "all";
let toastTimer, pollBusy = false, confirmResolve, visibleTaskKey = "", scheduleDirty = false;
const pending = new Map(), selectedAccounts=new Set();
let executionDirty=false,codeCursors=[null],codePage=0,codeNextCursor=null,codeLoading=false,bulkBusy=false,extensionAttempt=null;
const extensionKey="jrxy_pending_extension_v1";
function matchesAccountFilter(account,selected){if(selected==="all")return true;if(selected==="verifying")return account.verified===false;if(account.verified===false)return false;if(selected==="expired")return Boolean(account.expired);return !account.expired&&(selected==="paused"?account.paused:!account.paused);}
function visibleAccounts(){const query=$("accountSearch").value.trim().toLocaleLowerCase();return accounts.filter(account=>matchesAccountFilter(account,filter)&&[account.name,account.displayName,account.schoolName,account.username].some(value=>String(value??"").toLocaleLowerCase().includes(query)));}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = String(text);
  if (className) node.className = className;
  return node;
}
function badge(text, kind="neutral") { return element("span",text,"pill "+kind); }
function resultKind(status) {
  return ["success","already","dry"].includes(status) ? "ok" : ["no_task","captcha","uncertain","paused","unsupported"].includes(status) ? "warn" : "bad";
}
function toast(text, bad=false) {
  clearTimeout(toastTimer); $("toast").textContent=text; $("toast").className="toast"+(bad?" bad":""); $("toast").hidden=false;
  toastTimer=setTimeout(()=>$("toast").hidden=true,4500);
}
function showError(error) {
  if (error.status===401) return;
  const target=$("accountDialog").open?$("accountFormError"):$("pageError");
  target.textContent=error.message||"操作失败，请重试";target.hidden=false;
}
function clearErrors() { $("pageError").hidden=true;$("accountFormError").hidden=true; }
async function api(path,method="GET",body,login=false) {
  const headers={"Content-Type":"application/json"};
  if(csrfToken&&method!=="GET")headers["X-CSRF-Token"]=csrfToken;
  let response;
  try { response=await fetch(path,{method,headers,credentials:"same-origin",body:body===undefined?undefined:JSON.stringify(body)}); }
  catch { throw new Error("网络连接失败，请检查网络后重试"); }
  const data=await response.json().catch(()=>({detail:"服务器返回了无法识别的响应"}));
  if(!response.ok) {
    const error=new Error(data.detail||"操作失败");error.status=response.status;
    if(response.status===401&&!login)showLogin();
    if(response.status===403&&!login&&signedIn&&path!=="/api/auth/session") {
      try{const identity=await api("/api/auth/session");csrfToken=identity.csrfToken;}catch{}
    }
    throw error;
  }
  return data;
}
function showLogin() {
  signedIn=false;csrfToken="";accounts=[];editingName="";scheduleDirty=false;executionDirty=false;selectedAccounts.clear();codeCursors=[null];codePage=0;codeNextCursor=null;
  for(const task of pending.values())task.reject?.(Object.assign(new Error("登录已过期，请重新登录"),{status:401}));
  pending.clear();
  for(const dialog of [$("accountDialog"),$("confirmDialog")])if(dialog.open)dialog.close();
  if(confirmResolve){confirmResolve(false);confirmResolve=null;}
  $("bulkAccountResult").hidden=true;$("bulkAccountResult").textContent="";bulkBusy=false;extensionAttempt=null;
  $("accountForm").reset();$("accountRows").replaceChildren();$("accountCards").replaceChildren();$("logList").replaceChildren();
  $("taskDiagnostics").replaceChildren();delete $("taskDiagnostics").dataset.reportKey;
  $("codeBatchForm").reset();$("codeBatchList").replaceChildren();$("enrollmentList").replaceChildren();hideGeneratedCodes();
  $("boot").hidden=true;$("appView").hidden=true;$("loginView").hidden=false;$("taskResult").hidden=true;$("toast").hidden=true;
  $("loginPassword").value="";
}
async function showApp(identity) {
  csrfToken=identity.csrfToken;signedIn=true;
  $("adminName").textContent=identity.username;
  $("boot").hidden=true;$("loginView").hidden=true;$("appView").hidden=false;$("loginPassword").value="";
  clearErrors();
  try { await refresh(true); } catch(error) { showError(error); }
  if(!signedIn)return;
  try {
    const saved=JSON.parse(sessionStorage.getItem(pendingKey)||"[]");
    if(Array.isArray(saved))for(const task of saved.slice(0,10))if(Array.isArray(task.ids)&&task.ids.length&&task.ids.every(id=>typeof id==="string"&&id.length<=200)) {
      trackTask(task.ids,String(task.mode||"dry"),String(task.label||"执行任务"));
    }
  } catch { sessionStorage.removeItem(pendingKey); }
  await pollJobs();
}
function button(text,callback,className="") {
  const node=element("button",text,"button small "+className);node.type="button";
  node.addEventListener("click",async()=>{node.disabled=true;clearErrors();try{await callback();}catch(error){showError(error);}finally{node.disabled=false;}});
  return node;
}
function confirmAction(title,text,accept="确认",danger=false) {
  if(confirmResolve)return Promise.resolve(false);
  $("confirmTitle").textContent=title;$("confirmText").textContent=text;$("confirmAccept").textContent=accept;
  $("confirmAccept").className="button primary"+(danger?" confirm-danger":"");
  $("confirmDialog").showModal();
  return new Promise(resolve=>confirmResolve=resolve);
}
function resolveConfirm(value) { const resolve=confirmResolve;confirmResolve=null;$("confirmDialog").close();resolve?.(value); }
$("confirmAccept").addEventListener("click",()=>resolveConfirm(true));
$("confirmCancel").addEventListener("click",()=>resolveConfirm(false));
$("confirmDialog").addEventListener("cancel",event=>{event.preventDefault();resolveConfirm(false);});

function networkBudgetText(network) {
  if(!network)return "暂未取得实际网络参数，请刷新管理台确认部署版本。";
  return `实际网络等待：普通请求${network.httpTimeoutSeconds}秒（首次响应/正文无进展），单账号总时限${network.runTimeoutSeconds}秒；密钥协商与签到提交${network.submitTimeoutSeconds}秒。新执行读取此参数，不改变已开始请求。`;
}
async function loadStatus(updateForm=false) {
  const status=await api("/api/status");if(!signedIn)return;
  $("accountCount").textContent=status.account_count;$("pausedCount").textContent=status.paused_count;
  $("activeCount").textContent=(status.account_count-status.paused_count-(status.expired_count||0)-(status.verifying_count||0))+" 个账号正常运行 · "+(status.expired_count||0)+" 个已到期 · "+(status.verifying_count||0)+" 个待验证";
  $("serverTime").textContent=status.server_time;
  $("scheduleTime").textContent=status.scheduler.time;
  $("scheduleBadge").textContent=status.scheduler.enabled?"已开启":"未开启";
  $("scheduleBadge").className="pill "+(status.scheduler.enabled?"ok":"neutral");
  $("scheduleNext").textContent=status.scheduler.enabled?"下次 "+status.scheduler.next:"自动签到已关闭";
  $("timezoneLabel").textContent=status.timezone;
  $("scheduleNote").textContent=(status.scheduler.enabled?"下次执行："+status.scheduler.next+"（"+status.timezone+"）":"当前未开启自动签到")+
    `；首次执行后最多重试${status.scheduler.maxRetries}次，每轮全部结束后等待${status.scheduler.retryDelayMinutes}分钟；手动单次执行。`;
  $("lastRun").textContent=status.scheduler.last_run?"上次："+status.scheduler.last_run+" · "+status.scheduler.last_result:"";
  if(updateForm||!scheduleDirty){$("scheduleEnabled").checked=status.scheduler.enabled;$("scheduleInput").value=status.scheduler.time;}
  if(updateForm||!executionDirty)$("parallelism").value=String(status.execution.parallelism);
  $("executionState").textContent=`运行 ${status.execution.active} / ${status.execution.parallelism} · 等待 ${status.execution.waiting}`;
  $("networkBudget").textContent=networkBudgetText(status.network);
  $("connectionState").replaceChildren(element("i"),document.createTextNode("已连接"));
}
async function loadAccounts() {
  const result=await api("/api/accounts");if(!signedIn)return;
  accounts=result.accounts;for(const name of selectedAccounts)if(!accounts.some(account=>account.name===name))selectedAccounts.delete(name);renderAccounts();
}
function accountLabel(account) { return account.displayName||account.name; }
function accountName(name) { const account=accounts.find(item=>item.name===name);return account?accountLabel(account):name; }
function verificationLabel(account) {
  if(account.verification_status==="ready")return "验证通过 · 待启用";
  if(account.verification_status==="verifying")return `后台验证中（${account.verification_attempts||1}/${account.verification_max_attempts||3}）`;
  return account.verification_attempts?`等待重试（${account.verification_attempts}/${account.verification_max_attempts||3}）`:"已添加 · 待验证";
}
function identity(account) {
  const block=element("div",undefined,"account-identity");
  const select=element("input",undefined,"account-select");select.type="checkbox";select.checked=selectedAccounts.has(account.name);select.disabled=bulkBusy;select.setAttribute("aria-label",`选择 ${accountLabel(account)} ${account.username}`);
  select.addEventListener("change",()=>{if(select.checked)selectedAccounts.add(account.name);else selectedAccounts.delete(account.name);renderAccounts();});
  block.append(select,element("span",accountLabel(account).slice(0,1),"account-avatar"));
  const info=element("div");info.append(element("b",accountLabel(account)),element("small",account.schoolName),element("small",account.username,"student"));
  info.append(element("small",(account.priority>0?"优先 · ":"")+"权重 "+(account.priority||0),"priority-label"));
  if(account.verified===false){
    info.append(element("small","后台验证通过后才启用，授权尚未计时","grant-expiry"));
    if(account.verification_next_at)info.append(element("small","最早重试 "+new Date(account.verification_next_at).toLocaleString(),"grant-expiry"));
  }
  if(account.authorization_until)info.append(element("small",(account.expired?"已到期 ":"有效至 ")+(account.expiryText||new Date(account.authorization_until).toLocaleString())+(account.timezone?"（"+account.timezone+"）":""),"grant-expiry"));
  if(account.expired&&account.cleanupText)info.append(element("small","未续期将在 "+account.cleanupText+" 后清理","grant-expiry"));
  block.append(info);return block;
}
function accountActions(account,mobile=false) {
  const actions=element("div",undefined,mobile?"card-actions":"row-actions");
  if(account.verified===false){actions.append(element("span",verificationLabel(account),"field-note"),button("取消验证",()=>removeAccount(account),"text-button danger-text"));return actions;}
  if(account.expired){actions.append(element("span","已到期 · 勾选后可延期","field-note"),button("删除",()=>removeAccount(account),"text-button danger-text"));return actions;}
  const sign=button("签到",()=>runAccount(account.name,"submit"),"soft-primary");sign.disabled=account.paused;
  if(account.paused)sign.title="账号已暂停，恢复后才能签到";
  actions.append(button("编辑",()=>openAccount(account.name),"text-button"),button("探测",()=>runAccount(account.name,"dry"),"text-button"),sign,
    button(account.paused?"恢复":"暂停",()=>togglePaused(account),"text-button"),button("删除",()=>removeAccount(account),"text-button danger-text"));
  return actions;
}
function renderAccounts() {
  const visible=visibleAccounts().sort((a,b)=>(b.priority||0)-(a.priority||0));
  $("selectedCount").textContent=`已选${selectedAccounts.size}个`;
  for(const id of ["applyPriority","extendAccounts","pauseAccounts","resumeAccounts"])$(id).disabled=bulkBusy||!selectedAccounts.size;
  $("extendValue").disabled=bulkBusy;$("extendUnit").disabled=bulkBusy;$("selectAccounts").disabled=bulkBusy;
  $("selectAccounts").checked=visible.length>0&&visible.every(account=>selectedAccounts.has(account.name));
  $("selectAccounts").indeterminate=visible.some(account=>selectedAccounts.has(account.name))&&!$("selectAccounts").checked;
  $("listCount").textContent=String(accounts.length);$("accountRows").replaceChildren();$("accountCards").replaceChildren();
  $("accountEmpty").hidden=visible.length>0;
  $("accountEmpty").querySelector("h3").textContent=accounts.length?"没有匹配的账号":"还没有账号";
  $("accountEmpty").querySelector("p").textContent=accounts.length?"试试更换关键词或筛选条件。":"新增账号，开始配置签到与查寝。";
  for(const account of visible) {
    const tr=element("tr");const name=element("td");name.append(identity(account));
    const type=element("td");type.append(badge(account.type===1?"签到":"查寝"));
    const position=element("td",account.address||"未设置位置","position-cell");
    if(account.lon!=null&&account.lat!=null)position.append(element("small",account.lon+", "+account.lat));
    const state=element("td");state.append(badge(account.verified===false?verificationLabel(account):account.expired?"已到期 · 可续期":account.paused?"已暂停":"正常",account.verified===false||account.expired?"warn":account.paused?"paused":"ok"));
    const actions=element("td");actions.append(accountActions(account));tr.append(name,type,position,state,actions);$("accountRows").append(tr);
    const card=element("article",undefined,"account-card");const top=element("div",undefined,"card-top");top.append(identity(account),badge(account.verified===false?verificationLabel(account):account.expired?"已到期 · 可续期":account.paused?"已暂停":account.type===1?"签到":"查寝",account.verified===false||account.expired?"warn":account.paused?"paused":"ok"));
    card.append(top,element("p",account.address||"未设置签到位置","card-position"),accountActions(account,true));$("accountCards").append(card);
  }
  const active=accounts.filter(account=>account.verified!==false&&!account.expired&&!account.paused).length,expired=accounts.filter(account=>account.expired).length,verifying=accounts.filter(account=>account.verified===false).length;
  $("batchHint").textContent=accounts.length?`${active} 个正常账号 · ${accounts.length-active-expired-verifying} 个已暂停 · ${expired} 个已到期 · ${verifying} 个待验证` : "先添加账号，再进行探测或签到。";
  $("batchDry").disabled=accounts.length===expired+verifying;$("batchSubmit").disabled=!active;
}
$("selectAccounts").addEventListener("change",()=>{for(const account of visibleAccounts())if($("selectAccounts").checked)selectedAccounts.add(account.name);else selectedAccounts.delete(account.name);renderAccounts();});
$("priorityForm").addEventListener("submit",async event=>{
  event.preventDefault();if(bulkBusy)return;const names=[...selectedAccounts],priority=Number($("batchPriority").value);if(!names.length)return;
  if(!Number.isInteger(priority)||priority<0||priority>100){showError(new Error("权重必须为0～100的整数"));return;}
  if(names.length>100){showError(new Error("每次最多设置100个账号"));return;}
  if(!await confirmAction("批量设置签到权重？",`将${names.length}个账号的权重设为${priority}。数值越大越优先；只影响之后创建的批次。`,"保存权重"))return;
  $("applyPriority").disabled=true;
  try{const result=await api("/api/accounts/priority/batch","POST",{names,priority});selectedAccounts.clear();await loadAccounts();toast(`已更新${result.updated}个账号的权重`);}catch(error){showError(error);}finally{renderAccounts();}
});
function bulkAccountSummary(result,action) {
  const reasons=result.reasons||{},notes=[];
  if(reasons.unverified)notes.push(`后台待验证${reasons.unverified}个（通过后才能操作）`);
  if(reasons.unlimited)notes.push(`无限期手动账号${reasons.unlimited}个`);
  if(reasons.unavailable)notes.push(`不存在或已删除${reasons.unavailable}个`);
  if(reasons.retentionExpired)notes.push(`已超过7天保留期${reasons.retentionExpired}个`);
  if(reasons.insufficient)notes.push(`增加后仍到期或超出范围${reasons.insufficient}个（未修改，请增加时长）`);
  if(reasons.expired)notes.push(`已到期${reasons.expired}个（请先延期）`);
  const lines=[`${action}：已更新${result.updated}个，未修改${result.unchanged||0}个，跳过${result.skipped}个。`];
  if(notes.length)lines.push(notes.join("；"));
  if(result.inFlight)lines.push(`${result.inFlight}个账号已进入提交阶段，请求无法撤回，请核对最终结果。`);
  return lines.join("\n");
}
function selectedBulkNames() {
  const names=[...selectedAccounts].sort();if(!names.length)throw new Error("请先勾选账号");
  if(names.length>100)throw new Error("每次最多操作100个账号，请减少选择");return names;
}
function showBulkResult(text) {$("bulkAccountResult").textContent=text;$("bulkAccountResult").hidden=false;}
async function extensionRequest(names,durationValue,durationUnit) {
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([names,durationValue,durationUnit])));
  const fingerprint=Array.from(new Uint8Array(bytes),value=>value.toString(16).padStart(2,"0")).join("");
  if(!extensionAttempt)try{extensionAttempt=JSON.parse(sessionStorage.getItem(extensionKey)||"null");}catch{}
  if(extensionAttempt&&extensionAttempt.fingerprint!==fingerprint){
    if(!await confirmAction("上次延期结果尚未确认", "你更改了延期对象或时长。请先核对账号截止时间；继续会作为新的一笔延期，不是重试上次请求。","另建延期操作"))return null;
    extensionAttempt=null;
  }
  if(!extensionAttempt||typeof extensionAttempt.requestId!=="string"||!/^[-a-f0-9]{36}$/i.test(extensionAttempt.requestId))extensionAttempt={fingerprint,requestId:crypto.randomUUID()};
  sessionStorage.setItem(extensionKey,JSON.stringify(extensionAttempt));
  return {names,durationValue,durationUnit,requestId:extensionAttempt.requestId};
}
$("extendUnit").addEventListener("change",()=>{$("extendValue").max=$("extendUnit").value==="days"?"365":"8760";});
$("extendAccounts").addEventListener("click",async()=>{
  if(bulkBusy)return;clearErrors();
  try{
    const names=selectedBulkNames(),durationValue=Number($("extendValue").value),durationUnit=$("extendUnit").value;
    if(!Number.isInteger(durationValue)||durationValue<1||durationValue>(durationUnit==="days"?365:8760))throw new Error("请输入有效正整数时长，每次最长365天");
    if(!await confirmAction("延长所选账号授权？",`对${names.length}个账号，在各自原截止时间后增加${durationValue}${durationUnit==="days"?"天":"小时"}，不统一截止日期。暂停状态不变，不立即签到。已到期超过7天、无限期或增加后仍到期的账号会跳过。`,"确认延期"))return;
    bulkBusy=true;renderAccounts();const body=await extensionRequest(names,durationValue,durationUnit);if(!body)return;
    const result=await api("/api/accounts/authorization/extend","POST",body);
    if(!Number.isInteger(result.updated)||!Number.isInteger(result.skipped)||!result.reasons)throw new Error("延期响应不完整，请使用相同参数重试确认");
    extensionAttempt=null;sessionStorage.removeItem(extensionKey);
    if(!signedIn)return;selectedAccounts.clear();showBulkResult(bulkAccountSummary(result,"授权延期"));await refresh();
  }catch(error){showError(error);if(extensionAttempt)showBulkResult("延期结果尚未确认：请保留相同账号和时长后重试，同一请求不会重复加时；也可先刷新核对截止日期。");}
  finally{bulkBusy=false;renderAccounts();}
});
for(const [id,paused] of [["pauseAccounts",true],["resumeAccounts",false]])$(id).addEventListener("click",async()=>{
  if(bulkBusy)return;clearErrors();
  try{
    const names=selectedBulkNames();
    if(!await confirmAction(paused?"暂停所选账号？":"恢复所选账号？",paused?`暂停${names.length}个账号的新签到，取消尚未提交的旧任务。已发出的请求无法撤回。`:`恢复${names.length}个账号参加后续计划，不立即签到、不补跑旧任务、不改变全局计划开关。到期账号需先延期。`,paused?"确认暂停":"确认恢复"))return;
    bulkBusy=true;renderAccounts();const result=await api("/api/accounts/pause/batch","POST",{names,paused});if(!signedIn)return;selectedAccounts.clear();showBulkResult(bulkAccountSummary(result,paused?"批量暂停":"批量恢复"));await refresh();await pollJobs();
  }catch(error){showError(error);}finally{bulkBusy=false;renderAccounts();}
});
$("parallelism").addEventListener("change",()=>executionDirty=true);
$("executionForm").addEventListener("submit",async event=>{
  event.preventDefault();const submit=event.currentTarget.querySelector('button[type="submit"]'),parallelism=Number($("parallelism").value);
  if(!await confirmAction("保存并发上限？",`最多同时执行${parallelism}个学校账号任务，仍受免费额度和学校限制。已开始任务自然结束，不修改每日计划开关。`,"保存执行设置"))return;
  submit.disabled=true;try{await api("/api/execution","POST",{parallelism});executionDirty=false;await loadStatus();toast("执行设置已保存");}catch(error){showError(error);}finally{submit.disabled=false;}
});
function diagnosticText(report) {
  const lines=[`诊断编号：${report.id}`,`Worker版本：${report.version||"未提供"}`,`UTC开始：${new Date(report.startedAt).toISOString()} · 结束：${new Date(report.finishedAt).toISOString()}`,
    `模式：${modes[report.mode]||report.mode} · ${report.trigger==="schedule"?"定时":"手动"} · 本账号第${report.attempt}/${report.maxAttempts}次 · 批次第${report.batchRound}轮 · 并发${report.concurrencyLimit}`,
    `结果：${labels[report.result]||report.result} · 可重试：${report.retryable?"是":"否"} · 仅复查：${report.verificationOnly?"是":"否"}`,
    `网络预算：普通请求${report.network.httpTimeoutMs/1000}秒 / 单账号${report.network.runTimeoutMs/1000}秒 / 提交${report.network.submitTimeoutMs/1000}秒`];
  if(!report.requests.length)lines.push("没有可用请求轨迹：可能在发出请求前停止，或此执行未采集网络记录。");
  const outcomes={started:"已开始，尚无完成记录",headers:"已收到响应头",completed:"请求完成",failed:"请求失败"};
  for(const row of report.requests){
    lines.push(`\n#${row.requestIndex??"?"} ${row.stage} · ${row.method||"?"} ${row.host||"[域名已隐藏]"} · ${outcomes[row.outcome]||"未知"}`,
      `开始 ${new Date(row.startedAt).toISOString()} · 跳转${row.redirectCount??0} · 阈值${row.timeoutMs??"?"}ms`,
      `总耗时${row.elapsedMs??"?"}ms · 会话累计${row.sessionElapsedMs??"?"}ms · 已读${row.receivedBytes??0}字节`);
    if(row.headersMs!=null)lines.push(`收到响应头：${row.headersMs}ms · 正文读取：${row.bodyMs??"?"}ms · HTTP ${row.httpStatus??"?"} · ${row.responseType||"other"}`);
    else lines.push("未取得响应头；无法区分DNS、TLS、连接等待或上游处理，也不能证明请求未送达。");
    if(row.kind)lines.push(`分类：${row.kind} · 环节：${row.phase||"未知"} · 无进展：${row.idleMs??"?"}ms`);
    if(row.errorCode)lines.push("底层错误码："+row.errorCode);
    if(row.rayId)lines.push("上游Ray ID："+row.rayId);
  }
  if(report.truncated)lines.push("轨迹超过安全大小上限，部分记录已省略。");
  lines.push("\n请求完成仅表示网络响应已读完，不等同签到成功。未包含账号身份、凭据、设备、位置、完整URL或响应正文。");
  return lines.join("\n");
}
function diagnosticBundle(reports) {
  const selected=reports.slice(0,10);
  return JSON.stringify({format:"jrxy-safe-diagnostics-v1",note:"仅含脱敏元数据；无响应头不能判定DNS、TLS或上游根因。",omitted:Math.max(0,reports.length-selected.length),
    tasks:selected.map((report,index)=>({label:`任务${index+1}`,report}))},null,2);
}
async function copyDiagnostic(reports,container) {
  const text=diagnosticBundle(reports);
  try{await navigator.clipboard.writeText(text);toast("已复制脱敏诊断，可粘贴反馈；不含账号或凭据");}
  catch{
    const existing=container.querySelector("textarea.diagnostic-copy");if(existing)existing.remove();
    const field=element("textarea",undefined,"diagnostic-copy");field.value=text;field.readOnly=true;field.rows=8;field.setAttribute("aria-label","脱敏诊断文本");container.append(field);field.focus();field.select();toast("浏览器未允许自动复制，请复制已选中的诊断文本");
  }
}
function diagnosticPanel(report,label="逐请求诊断") {
  const details=element("details",undefined,"diagnostic-panel");details.append(element("summary",label),element("pre",diagnosticText(report)));
  details.append(button("复制脱敏诊断",()=>copyDiagnostic([report],details),"text-button"));return details;
}
function renderTaskDiagnostics(jobs) {
  const box=$("taskDiagnostics"),reports=jobs.map(job=>job.result?.executionReport).filter(Boolean);
  const key=jobs.map(job=>job.result?.executionReport?.id||"none").join(",");if(box.dataset.reportKey===key)return;
  box.dataset.reportKey=key;box.replaceChildren();
  if(reports.length){box.append(button("复制本次脱敏诊断（最多10条）",()=>copyDiagnostic(reports,box),"text-button"));reports.forEach((report,index)=>box.append(diagnosticPanel(report,`任务${index+1} · 第${report.attempt}次逐请求诊断`)));}
  else box.append(element("p","本轮尚无详细诊断。请求结束后显示；旧版本记录或平台中断可能没有完整轨迹。","field-note"));
}
async function loadLogs() {
  const result=await api("/api/logs?limit=100");if(!signedIn)return;
  const expanded=new Set([...$("logList").querySelectorAll("details.log-entry[open]")].map(item=>item.dataset.logId));
  $("logList").replaceChildren();$("logEmpty").hidden=result.logs.length>0;
  for(const log of result.logs) {
    const details=element("details",undefined,"log-entry");details.dataset.logId=String(log.id);details.open=expanded.has(String(log.id));const summary=element("summary");
    const kind=/失败|异常|错误/.test(log.result)?"bad":/暂停|未知|暂无|验证|跳过|待确认/.test(log.result)?"warn":"ok";
    const info=element("div",undefined,"log-info");info.append(element("span",undefined,"log-dot "+kind));
    const text=element("div",undefined,"log-text");text.append(element("b",log.kind),element("small",log.ts));info.append(text);
    summary.append(info,badge(log.result,kind));summary.title=log.result;
    details.append(summary,element("pre",log.detail||"无详情"));
    if(log.diagnostic)details.append(diagnosticPanel(log.diagnostic));else details.append(element("p","此记录没有详细请求轨迹（旧记录或非学校执行日志）。","field-note"));
    $("logList").append(details);
  }
}
async function loadEnrollments(){
  const data=await api("/api/redemption/attempts");if(!signedIn)return;
  $("enrollmentList").replaceChildren();$("enrollmentEmpty").hidden=data.attempts.length>0;
  const states={pending:"等待验证",verifying:"验证中",ready:"正在保存",succeeded:"已开通",failed:"未开通"};
  const stages={request:"上游请求",tenant_list:"获取学校列表",tenant_info:"获取学校信息",portal:"打开校园入口及跳转",login_form:"解析学校登录页",login_ticket:"获取登录票据",captcha_check:"检查验证码",login_submit:"提交学校登录",login_callback:"登录回跳",task_list:"查询任务列表",task_detail:"获取任务详情",secret:"动态密钥协商",submit:"提交签到",confirmation:"复查原任务",setup:"准备或保存账号"};
  const kinds={timeout:"单次请求超时",total_timeout:"总网络时限已到",transport:"发送失败，未取得响应（DNS / TLS / 连接原因待核实）",body_read:"已取得响应，正文读取中断",response_processing:"已取得响应，响应头或内容处理错误",http:"上游HTTP异常",response:"响应或登录校验未通过",request_limit:"请求次数超限",redirect_limit:"重定向次数超限",policy:"地址或跨域请求不符合安全规则",internal:"内部处理异常"};
  for(const attempt of data.attempts){
    const item=element("details",undefined,"log-entry"),summary=element("summary"),info=element("div",undefined,"log-text");
    info.append(element("b","授权码 …"+attempt.suffix),element("small",attempt.createdAt+"（"+attempt.timezone+"）"));
    summary.append(info,badge(states[attempt.status]||attempt.status,attempt.status==="failed"?"bad":attempt.status==="succeeded"?"ok":"warn"));item.append(summary);
    const d=attempt.diagnostic,lines=[attempt.message||states[attempt.status]||attempt.status,`已验证${attempt.attempts??0}/${attempt.maxAttempts??3}次`];
    if(attempt.nextAttemptText&&attempt.status==="pending")lines.push("下一次最早验证："+attempt.nextAttemptText);
    if(attempt.notificationResult)lines.push("开通通知："+attempt.notificationResult);
    const phases={send:"发送请求并等待首次响应",headers:"处理响应头与Cookie",body:"读取响应正文",decode:"解码响应正文",json:"解析JSON响应"};
    if(d){
      const kind=d.kind==="timeout"&&d.timeoutMs!=null?(d.phase==="send"?"等待首次响应超时":d.phase==="body"?"正文无读取进展超时":kinds.timeout):kinds[d.kind];
      lines.push("阶段："+(stages[d.stage]||"未知"),"分类："+(kind||"未知"));
      if(d.phase)lines.push("处理环节："+(phases[d.phase]||"未知"));
      if(d.host)lines.push("目标域名："+d.host);
      if(d.method)lines.push("方法："+d.method);
      if(d.httpStatus)lines.push("HTTP："+d.httpStatus);
      if(d.requestIndex!=null)lines.push("请求序号："+d.requestIndex);
      if(d.redirectCount!=null)lines.push("本次跳转次数："+d.redirectCount);
      if(d.elapsedMs!=null)lines.push("请求耗时："+d.elapsedMs+" ms");
      if(d.sessionElapsedMs!=null)lines.push("会话累计耗时："+d.sessionElapsedMs+" ms");
      if(d.timeoutMs!=null)lines.push("等待阈值："+d.timeoutMs+" ms（仍受总时限约束）");
      if(d.idleMs!=null)lines.push("距上次响应进展："+d.idleMs+" ms");
      if(d.receivedBytes!=null)lines.push("已读取正文："+d.receivedBytes+" 字节");
    }
    else if(attempt.status==="failed")lines.push("没有详细诊断；旧版本记录或验证已被撤销/中断。");
    item.append(element("pre",lines.join("\n")));$("enrollmentList").append(item);
  }
}
$("refreshEnrollments").addEventListener("click",async()=>{const button=$("refreshEnrollments");button.disabled=true;try{await loadEnrollments();}catch(error){showError(error);}finally{button.disabled=false;}});
async function refresh(updateForm=false) { await Promise.all([loadStatus(updateForm),loadAccounts(),loadLogs(),loadCodeBatches(),loadEnrollments()]); }
async function togglePaused(account) {
  if(!account.paused&&!await confirmAction("暂停此账号？",`暂停「${accountLabel(account)}」（${account.username}）后，定时、批量和手动签到都将停止。已经发送的签到请求无法撤回。`,"暂停账号"))return;
  const result=await api(`/api/accounts/${encodeURIComponent(account.name)}/pause`,"POST",{paused:!account.paused});
  toast(result.paused?"账号已暂停":"账号已恢复，不补跑暂停期间的任务");
  if(result.inFlight){$("pageError").textContent="当前任务可能已进入提交阶段，无法撤回；请查看最终结果。";$("pageError").hidden=false;}
  await refresh();await pollJobs();
}
async function removeAccount(account) {
  const note=account.verified===false?"本次后台验证会被取消，临时资料会删除，仍有效且未撤销的授权码可重新使用。":account.source==="redemption"?"该授权账号的凭据、设备绑定与关联记录将被删除，授权码不会恢复可用。":"账号配置将删除，设备绑定仍会保留。";
  if(!await confirmAction("删除账号？",`删除「${accountLabel(account)}」（${account.username}）？${note}此操作不能撤销。`,"删除账号",true))return;
  await api("/api/accounts/"+encodeURIComponent(account.name),"DELETE");toast("账号已删除");await refresh();
}
function persistTasks() { sessionStorage.setItem(pendingKey,JSON.stringify([...pending.values()].map(({ids,mode})=>({ids,mode,label:(modes[mode]||"任务")+" · "+ids.length+"个账号"})))); }
function admissionNotice(result) {
  const reasons=result.reasons||{},skips=[];
  if(reasons.unverified)skips.push(`后台待验证${reasons.unverified}个`);
  if(reasons.paused)skips.push(`已暂停${reasons.paused}个`);
  if(reasons.busy)skips.push(`正被登录测试、探测等操作占用${reasons.busy}个`);
  if(reasons.unavailable)skips.push(`已到期、删除或失效${reasons.unavailable}个`);
  if(!result.ids?.length)return result.total===0?"没有已保存的账号，请先添加或授权开通。":
    "本次未新建签到或探测任务："+(skips.join("；")||"账号状态已变化，请刷新后查看")+"。这不代表已经签到成功。";
  const parts=[];
  if(result.created)parts.push(`新建${result.created}个`);
  if(result.continued)parts.push(`接续原任务${result.continued}个`);
  if(result.completed)parts.push(`本批已确认成功${result.completed}个（不重签）`);
  if(skips.length)parts.push("跳过："+skips.join("；"));
  if(result.continued)parts.push("已有签到任务正在执行、保存报告或等待整轮重试；展示原进度，不重复提交、不提前重试。");
  return parts.join(" · ");
}
function trackTask(ids,mode,label,resolve,reject,note="") {
  const key=[...new Set(ids)].sort().join(","),task=pending.get(key)||{},priorResolve=task.resolve,priorReject=task.reject;
  Object.assign(task,{ids,mode,label,note:note||task.note||"",
    resolve:jobs=>{priorResolve?.(jobs);resolve?.(jobs);},reject:error=>{priorReject?.(error);reject?.(error);}});
  pending.set(key,task);
  visibleTaskKey=key;persistTasks();
  $("taskDiagnostics").replaceChildren();delete $("taskDiagnostics").dataset.reportKey;
  $("taskResult").hidden=false;$("taskTitle").textContent=label;$("taskDetail").textContent=(note?note+"\n\n":"")+"正在读取原任务或新任务进度…";
}
async function runTask(path,mode,label) {
  const result=await api(path,"POST",{mode}),note=admissionNotice(result);
  if(!result.ids?.length){toast(note);return [];}
  if(note)toast(note);
  return new Promise((resolve,reject)=>{trackTask(result.ids,mode,label,resolve,reject,note);pollJobs();});
}
async function runAccount(name,mode) {
  const account=accounts.find(item=>item.name===name),label=accountName(name);
  if(mode==="submit"&&!await confirmAction("确认签到？",`将为「${label}」（${account?.username||name}）创建真实签到任务；若已有签到/等待重试任务，只展示原进度，不重复提交。请确认位置及账号配置正确。`,"开始或查看"))return;
  return runTask(`/api/accounts/${encodeURIComponent(name)}/run`,mode,`${modes[mode]} · ${label}`);
}
function jobProgress(job) {
  const finished=job.progressState==="finished",attempt=job.attempts||0;
  const retry=job.progressState==="running"?Math.max(0,attempt-1):attempt;
  const phase=job.progressState==="reporting"?"正在保存报告（不会重跑签到）":finished?"已结束 · "+(job.result?.status==="success"&&job.mode==="login"?"登录成功":job.result?.status==="success"&&job.mode==="range"?"范围已获取并应用":labels[job.result?.status]||"结果未确认"):
    job.progressState==="waiting_round"?"本轮已结束，等待其他账号完成后再计时":
    job.progressState==="running"?(job.verificationPending?"正在复查原提交（不重签）":retry?`第${retry}次重试执行中`:"首次执行中"):
    job.progressState==="retry_pending"?(job.verificationPending?`第${retry}次重试待执行（仅复查）`:`第${retry}次重试待执行`):"等待执行";
  const lines=[`${job.displayName||accountName(job.account)}：${phase}`,`本账号已执行 ${attempt}/${job.max_attempts} 次；批次第${job.round}轮 · 本批并发${job.concurrency_limit}`];
  if(!finished)lines.push(`剩余执行机会：${job.remainingAttempts}次`);
  if(job.nextAttemptText&&!finished)lines.push("下一次最早执行："+job.nextAttemptText+`（${job.timezone||"服务时区"}；仍需等待同组和执行位）`);
  if(job.fallback_reason)lines.push("并发调整："+job.fallback_reason+"；全局设置不变");
  if(job.verificationPending)lines.push("原提交尚未确认：只复查同一任务，确认未签后才能再次提交。");
  if(job.result?.status==="no_task")lines.push("当前未查到待签任务，不是签到成功；请核对官方任务窗口和签到类型。");
  if(finished&&!["success","already","dry"].includes(job.result?.status))lines.push("任务已结束不代表签到成功，请核对上述结果。");
  if(job.result?.detail||job.result?.message)lines.push(job.result.detail||job.result.message);
  return lines.join("\n");
}
async function pollJobs() {
  if(!signedIn||pollBusy||!pending.size)return;
  pollBusy=true;
  try {
    for(const [key,task] of [...pending]) {
      const jobs=[];
      for(let i=0;i<task.ids.length;i+=50)jobs.push(...(await api("/api/jobs?ids="+encodeURIComponent(task.ids.slice(i,i+50).join(",")))).jobs);
      if(!signedIn)return;
      if(jobs.length!==task.ids.length){
        pending.delete(key);persistTasks();task.resolve?.([]);
        if(key===visibleTaskKey){$("taskDetail").textContent="部分账号已到期、删除或任务记录已清理；到期7天内可在账号列表续期，旧任务不会补跑。";$("taskDiagnostics").replaceChildren();delete $("taskDiagnostics").dataset.reportKey;}
        continue;
      }
      const done=jobs.filter(job=>job.status==="done").length;
      if(key===visibleTaskKey) {
        $("taskTitle").textContent=task.label+(done===jobs.length?" · 已结束（请核对结果）":` · 已结束 ${done}/${jobs.length}`);
        $("taskDetail").textContent=(task.note?task.note+"\n\n":"")+jobs.map(jobProgress).join("\n\n");
        renderTaskDiagnostics(jobs);
      }
      if(done===jobs.length){pending.delete(key);persistTasks();task.resolve?.(jobs);await Promise.all([loadLogs(),loadAccounts(),loadStatus()]);}
    }
  } catch(error) {
    if(error.status!==401) {
      $("taskDetail").textContent="暂时无法获取进度，后台任务不会因此中断。"+error.message;
      if(error.status===404){for(const task of pending.values())task.reject?.(error);pending.clear();persistTasks();}
    }
  } finally {pollBusy=false;}
}
function field(name) { return $("accountForm").elements.namedItem(name); }
async function openAccount(name="") {
  editingName=name;originalDevice="";$("accountForm").reset();$("accountFormError").hidden=true;
  $("accountDialogTitle").textContent=name?"编辑账号 · "+accountName(name):"新增账号";
  field("name").disabled=false;field("name").maxLength=name?50:32;field("password").required=!name;
  $("accountNameNote").textContent=name?"此名称仅用于显示，修改不会改变账号内部编号或设备标识。":"新建名称用于内部标识；保存后可修改显示名称。";
  for(const id of ["testLogin","rangeButton","testNotify"])$(id).disabled=!name;
  $("rangeNote").textContent="";$("loginTestState").textContent="";$("notifyTestState").textContent="测试使用已保存的配置，不会执行签到。";
  $("accountSaveHint").textContent=name?"密码和设备标识留空保持不变。":"设备标识留空自动处理，保存后固定使用。";
  $("accountDialog").querySelector(".advanced-fields").open=false;
  if(name){
    const account=await api("/api/accounts/"+encodeURIComponent(name));if(!signedIn)return;
    for(const key of ["name","schoolName","type","username","deviceId","priority","lon","lat","address","abnormalReason","checkTitle","httpProxy"])field(key).value=account[key]??"";
    field("name").value=accountLabel(account);
    field("notifyMethod").value=String(account.notify_method||0);field("notifyRcv").value=account.notify_rcv||"";originalDevice=account.deviceId;
  }
  $("accountDialog").showModal();
}
function closeAccount() { $("accountDialog").close();$("accountForm").reset();editingName=""; }
$("accountForm").addEventListener("submit",async event=>{
  event.preventDefault();const submit=$("saveAccount");submit.disabled=true;$("accountFormError").hidden=true;
  try{
    const body=Object.fromEntries(new FormData(event.currentTarget));
    if(editingName&&body.deviceId.trim()&&body.deviceId.trim()!==originalDevice&&!await confirmAction("修改设备标识？","只在需要迁移或修正原ID时修改。留空会保持原值，随意更换可能触发学校的设备限制。","确认修改"))return;
    if(editingName){body.displayName=body.name;delete body.name;}
    await api(editingName?"/api/accounts/"+encodeURIComponent(editingName):"/api/accounts","POST",body);
    closeAccount();toast("账号已保存");await refresh();
  }catch(error){showError(error);}finally{submit.disabled=false;}
});
async function editorTask(buttonId,mode,suffix,stateId) {
  const name=editingName;if(!name)return;
  $(buttonId).disabled=true;$(stateId).textContent="正在执行…";
  try{
    const jobs=await runTask(`/api/accounts/${encodeURIComponent(name)}/${suffix}`,mode,`${modes[mode]} · ${accountName(name)}`);
    if(editingName!==name||!$("accountDialog").open||!jobs.length)return;
    const result=jobs[0].result;$(stateId).textContent=result.message;
    if(mode==="range"&&result.status==="success"){
      field("lon").value=result.data.lon;field("lat").value=result.data.lat;field("address").value=result.data.address||field("address").value;
      $(stateId).textContent=`范围已应用：半径 ${result.data.radius}m，${result.data.window_begin||""} — ${result.data.window_end||""}`;
    }
  }catch(error){if(editingName===name)$(stateId).textContent=error.message;}finally{if(editingName===name)$(buttonId).disabled=false;}
}
$("testLogin").addEventListener("click",()=>editorTask("testLogin","login","test-login","loginTestState"));
$("rangeButton").addEventListener("click",async()=>{
  if(await confirmAction("获取并应用签到范围？","将读取学校任务范围并更新该账号的位置。使用前请确认它与你的实际位置一致。","获取范围"))await editorTask("rangeButton","range","sign-range","rangeNote");
});
$("testNotify").addEventListener("click",async()=>{
  const name=editingName;if(!name||!await confirmAction("发送测试推送？","使用此账号已保存的通知配置发送一条测试消息，不会登录学校或签到。","发送测试"))return;
  $("testNotify").disabled=true;$("notifyTestState").textContent="正在发送…";
  try{const result=await api(`/api/accounts/${encodeURIComponent(name)}/test-notify`,"POST",{});if(editingName===name)$("notifyTestState").textContent=result.result;await loadLogs();}
  catch(error){if(editingName===name)$("notifyTestState").textContent=error.message;}finally{if(editingName===name)$("testNotify").disabled=false;}
});
function hideGeneratedCodes(){ $("generatedCodes").hidden=true;$("codeOutput").value="";$("singleCodeCopies").replaceChildren(); }
function showCodes(result,label){
  if(!Array.isArray(result.codes)||result.codes.length!==result.quantity||result.quantity<1||result.quantity>10||new Set(result.codes).size!==result.quantity||result.text!==result.codes.join("\n"))throw new Error("授权码数量校对失败，请刷新后核实");
  $("codeOutput").value=result.text;$("generatedCount").textContent=`${label} ${result.quantity} 个授权码（${result.quantity} 行）`;
  $("singleCodeCopies").replaceChildren();result.codes.forEach((code,index)=>$("singleCodeCopies").append(button(`复制第${index+1}行`,()=>copyCodes(code))));$("generatedCodes").hidden=false;
}
async function copyCodes(text){
  try{await navigator.clipboard.writeText(text);toast("已复制，请妥善保存");}
  catch{showCodes({quantity:text.split("\n").length,codes:text.split("\n"),text},"待复制");$("codeOutput").focus();$("codeOutput").select();toast("请手动复制选中的授权码");}
}
async function recoverCodes(kind,id){const result=await api(`/api/redemption/${kind}/${id}/copy`,"POST",{});if(!signedIn)return;showCodes(result,"可复制");await copyCodes(result.text);}
async function loadCodeBatches(){
  if(codeLoading)return;codeLoading=true;
  try{
  const cursor=codeCursors[codePage];const data=await api("/api/redemption/batches"+(cursor?"?cursor="+encodeURIComponent(cursor):""));if(!signedIn)return;
  codeNextCursor=data.nextCursor;$("codePrevious").disabled=codePage===0;$("codeNext").disabled=!codeNextCursor;$("codePageLabel").textContent=`第${codePage+1}页 · 每页10条`;
  const openBatches=new Set([...$("codeBatchList").querySelectorAll("details[open]")].map(item=>item.dataset.batchId));
  $("codeBatchList").replaceChildren();$("codeBatchEmpty").hidden=data.batches.length>0;
  const names={unused:"未使用",reserved:"验证中",used:"已使用",expired:"已过期",revoked:"已撤销"};
  for(const batch of data.batches){
    const item=element("details",undefined,"code-batch-item"),summary=element("summary"),heading=element("div");item.dataset.batchId=batch.id;item.open=openBatches.has(batch.id);
    heading.append(element("strong",batch.note||batch.school_name),element("small",`${batch.school_name} · ${batch.task_type===1?"签到":"查寝"} · ${batch.duration_seconds/3600}小时 · ${batch.quantity}个码`));
    summary.append(heading,badge(`${batch.used}/${batch.quantity} 已使用`,batch.used?"ok":"neutral"));item.append(summary);
    item.append(element("p",`${batch.address} · ${batch.longitude}, ${batch.latitude}；最晚使用：${batch.redeem_before?new Date(batch.redeem_before).toLocaleString():"不限"}；本页${batch.codes.length}条，整批${batch.quantity}条`,"code-preset-detail"));
    const batchActions=element("div",undefined,"code-batch-actions");
    batchActions.append(button("复制本批未使用码",()=>recoverCodes("batches",batch.id)));
    if(batch.revocable)batchActions.append(button("撤销本批未使用码",async()=>{
      if(!await confirmAction("整批撤销授权码？",`撤销本批${batch.revocable}个尚未使用的码（包括验证中），不仅限于本页。已开通账号不受影响。`,"整批撤销",true))return;
      const result=await api(`/api/redemption/batches/${batch.id}/revoke`,"POST",{});hideGeneratedCodes();await loadCodeBatches();toast(`已撤销${result.revoked}个授权码`);
    },"danger-text"));item.append(batchActions);
    for(const code of batch.codes){
      const row=element("div",undefined,"code-state-row");row.append(element("code","…"+code.suffix),badge(names[code.status]||code.status,code.status==="unused"?"ok":code.status==="reserved"?"warn":"neutral"));
      row.append(element("span",code.authorization_until?"授权到期 "+new Date(code.authorization_until).toLocaleString():"尚未开通","code-dates"));
      if(code.copyable)row.append(button("复制",()=>recoverCodes("codes",code.id),"text-button"));
      else if(code.status==="unused"&&!code.recoverable)row.append(element("small","旧版摘要，无法恢复原文","field-note"));
      if(["unused","reserved"].includes(code.status))row.append(button("撤销",async()=>{
        if(!await confirmAction("撤销授权码？","撤销后不能继续授权；正在验证的操作也不会开通。","撤销授权码",true))return;
        await api(`/api/redemption/codes/${code.id}/revoke`,"POST",{});hideGeneratedCodes();await loadCodeBatches();toast("授权码已撤销");
      },"text-button danger-text"));
      item.append(row);
    }
    $("codeBatchList").append(item);
  }
  }finally{codeLoading=false;}
}
$("codePrevious").addEventListener("click",()=>{if(codeLoading||codePage===0)return;codePage--;loadCodeBatches().catch(showError);});
$("codeNext").addEventListener("click",()=>{if(codeLoading||!codeNextCursor)return;codeCursors[codePage+1]=codeNextCursor;codePage++;loadCodeBatches().catch(showError);});
$("showCodeForm").addEventListener("click",()=>{$("codeBatchForm").hidden=!$("codeBatchForm").hidden;});
$("hideGeneratedCodes").addEventListener("click",hideGeneratedCodes);
$("copyAllCodes").addEventListener("click",()=>copyCodes($("codeOutput").value));
$("codeBatchForm").addEventListener("submit",async event=>{
  event.preventDefault();$("codeBatchError").hidden=true;$("generateCodes").disabled=true;
  try{
    const quantity=Number($("codeQuantity").value);
    if(!Number.isInteger(quantity)||quantity<1||quantity>10)throw new Error("数量必须为1～10的整数");
    const result=await api("/api/redemption/batches","POST",{quantity,note:$("codeNote").value.trim(),schoolName:$("codeSchool").value.trim(),type:Number($("codeType").value),
      lon:Number($("codeLon").value),lat:Number($("codeLat").value),address:$("codeAddress").value.trim(),durationValue:Number($("codeDuration").value),durationUnit:$("codeUnit").value,
      redeemBefore:$("codeRedeemBefore").value?new Date($("codeRedeemBefore").value).getTime():null});
    if(!signedIn)return;
    if(result.codes.length!==quantity||new Set(result.codes).size!==quantity||result.text.split("\n").length!==quantity)throw new Error("生成结果数量校对失败，请不要使用并联系管理员核查");
    showCodes(result,"已生成");codeCursors=[null];codePage=0;
    $("codeBatchForm").hidden=true;await Promise.all([loadCodeBatches(),loadLogs()]);toast("授权码已生成，未使用前可再次复制");
  }catch(error){$("codeBatchError").textContent=error.message;$("codeBatchError").hidden=false;}finally{$("generateCodes").disabled=false;}
});
$("codeSchool").addEventListener("input",event=>{const query=event.target.value.trim();$("codeSchoolOptions").replaceChildren();if(query)for(const name of (window.SCHOOL_LIST||[]).filter(value=>value.includes(query)).slice(0,30)){const option=element("option");option.value=name;$("codeSchoolOptions").append(option);}});
$("loginForm").addEventListener("submit",async event=>{
  event.preventDefault();$("loginSubmit").disabled=true;$("loginError").hidden=true;
  try{const identity=await api("/api/auth/login","POST",{username:$("loginUsername").value.trim(),password:$("loginPassword").value},true);await showApp(identity);}
  catch(error){$("loginError").textContent=error.message;$("loginError").hidden=false;}finally{$("loginSubmit").disabled=false;}
});
$("togglePassword").addEventListener("click",()=>{
  const show=$("loginPassword").type==="password";$("loginPassword").type=show?"text":"password";$("togglePassword").textContent=show?"隐藏":"显示";
  $("togglePassword").setAttribute("aria-label",show?"隐藏密码":"显示密码");$("togglePassword").setAttribute("aria-pressed",String(show));
});
$("logoutButton").addEventListener("click",async()=>{try{await api("/api/auth/logout","POST",{});sessionStorage.removeItem(pendingKey);showLogin();}catch(error){showError(error);}});
$("scheduleForm").addEventListener("submit",async event=>{
  event.preventDefault();const form=event.currentTarget,enabled=$("scheduleEnabled").checked,time=$("scheduleInput").value;
  if(enabled&&!await confirmAction("保存每日签到计划？",`每天 ${time} 自动执行正常状态账号的签到。已暂停账号会跳过。`,"保存计划"))return;
  const submit=form.querySelector("button[type=submit]");submit.disabled=true;
  try{await api("/api/schedule","POST",{enabled,time});scheduleDirty=false;await Promise.all([loadStatus(true),loadLogs()]);toast("每日计划已保存");}
  catch(error){showError(error);}finally{submit.disabled=false;}
});
for(const id of ["scheduleEnabled","scheduleInput"])$(id).addEventListener("input",()=>scheduleDirty=true);
for(const [id,mode] of [["batchDry","dry"],["batchSubmit","submit"]])$(id).addEventListener("click",async()=>{
  if(mode==="submit"&&!await confirmAction("签到全部正常账号？","空闲账号新建签到任务；已有签到或等待重试的账号展示原进度，同一未结束批次的成功账号不重签。暂停/到期账号不提交。请确认账号和位置配置正确。","开始或查看"))return;
  $(id).disabled=true;try{await runTask("/api/batch-run",mode,mode==="dry"?"批量探测":"批量签到");}catch(error){showError(error);}finally{renderAccounts();}
});
$("clearLogs").addEventListener("click",async()=>{if(!await confirmAction("清空运行日志？","清空后无法在管理台恢复，不影响账号和定时设置。","清空日志",true))return;try{await api("/api/logs/clear","POST",{});await loadLogs();toast("日志已清空");}catch(error){showError(error);}});
$("refreshButton").addEventListener("click",async()=>{const button=$("refreshButton");button.disabled=true;clearErrors();try{await refresh();await pollJobs();}catch(error){showError(error);}finally{button.disabled=false;}});
$("addAccount").addEventListener("click",()=>openAccount().catch(showError));
for(const id of ["closeAccount","cancelAccount"])$(id).addEventListener("click",closeAccount);
$("accountDialog").addEventListener("cancel",event=>{event.preventDefault();closeAccount();});
$("accountSearch").addEventListener("input",renderAccounts);
for(const button of document.querySelectorAll("[data-filter]"))button.addEventListener("click",()=>{
  filter=button.dataset.filter;for(const item of document.querySelectorAll("[data-filter]")){const selected=item===button;item.classList.toggle("selected",selected);item.setAttribute("aria-pressed",String(selected));}renderAccounts();
});
$("accountSchool").addEventListener("input",event=>{const query=event.target.value.trim();$("schoolOptions").replaceChildren();if(query)for(const name of (window.SCHOOL_LIST||[]).filter(value=>value.includes(query)).slice(0,30)){const option=element("option");option.value=name;$("schoolOptions").append(option);}});
$("dismissResult").addEventListener("click",()=>$("taskResult").hidden=true);
setInterval(()=>{if(signedIn&&!document.hidden)pollJobs();},3000);
setInterval(()=>{if(signedIn&&!document.hidden)Promise.all([loadStatus(),loadLogs(),loadAccounts(),loadCodeBatches(),loadEnrollments()]).catch(showError);},60000);
document.addEventListener("visibilitychange",()=>{if(!document.hidden&&signedIn)pollJobs();});
(async()=>{
  try { localStorage.removeItem("jrxy_web_token");localStorage.removeItem("jrxy_cf_token"); } catch {}
  try {await showApp(await api("/api/auth/session"));}
  catch(error){if(error.status!==401){showLogin();$("loginError").textContent=error.message;$("loginError").hidden=false;}}
})();
