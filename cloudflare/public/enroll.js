"use strict";
const $=id=>document.getElementById(id);
let verifiedCode="",preset=null,receipt="",polling=false,finished=false,submitting=false,accepted=false,recommendationShown=false,recommendResolve;
async function request(action,body){
  let response;
  try{response=await fetch("/api/public/redemption/"+action,{method:"POST",headers:{"Content-Type":"application/json"},credentials:"omit",body:JSON.stringify(body)});}
  catch{throw new Error("网络连接失败，请稍后重试");}
  const data=await response.json().catch(()=>({detail:"服务响应异常，请稍后重试"}));
  if(!response.ok){const error=new Error(data.detail||"验证失败");error.status=response.status;throw error;}return data;
}
function error(message){$("enrollError").textContent=message;$("enrollError").hidden=false;}
function duration(seconds){return seconds===86400?"24小时":seconds%86400===0?seconds/86400+"天":seconds/3600+"小时";}
function newReceipt(){const bytes=crypto.getRandomValues(new Uint8Array(32));return btoa(String.fromCharCode(...bytes)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,'');}
function setStep(step){for(const [index,id] of ["stepCode","stepAccount","stepDone"].entries())$(id).classList.toggle("current",index<=step);}
function busy(value){for(const id of ["enrollmentName","schoolUsername","schoolPassword","notifyEnabled","sendKey","openNotifyHelp","consent","saveEnrollment","changeCode"])$(id).disabled=value;}
function clearPrivateInputs(){for(const id of ["enrollmentName","schoolUsername","schoolPassword","sendKey","redeemCode"])$(id).value="";verifiedCode="";}
function reset(){
  if(submitting)return;verifiedCode="";preset=null;receipt="";finished=false;accepted=false;recommendationShown=false;$("enrollError").hidden=true;$("presetPanel").hidden=true;$("enrollForm").hidden=true;
  $("codeForm").hidden=false;$("enrollSuccess").hidden=true;$("enrollProgress").hidden=true;$("retryStatus").hidden=true;$("restartEnrollment").hidden=true;$("enrollmentName").value="";$("schoolUsername").value="";$("schoolPassword").value="";busy(false);setStep(0);
  $("notifyEnabled").checked=false;$("sendKey").value="";$("sendKey").required=false;$("notifyFields").hidden=true;if($("notifyGuide").open)$("notifyGuide").close();
  $("enrollTitle").textContent="验证授权码";$("enrollDescription").textContent="每个授权码仅可绑定一个账号，成功开通后不可重复使用。";
}
$("codeForm").addEventListener("submit",async event=>{
  event.preventDefault();$("checkCode").disabled=true;$("enrollError").hidden=true;
  try{
    const code=$("redeemCode").value.trim();const result=await request("check",{code});verifiedCode=code;preset=result;
    $("presetSchool").textContent=result.schoolName;$("presetType").textContent=result.type===1?"签到":"查寝";
    $("presetDuration").textContent=duration(result.durationSeconds)+"（验证成功后计时）";
    $("presetSchedule").textContent=result.schedule.enabled?result.schedule.time+" · "+result.schedule.timezone:result.schedule.autoEnableOnEnrollment?"开通后自动启用 · "+result.schedule.time+"（"+result.schedule.timezone+"）":"管理员已关闭定时";
    $("codeForm").hidden=true;$("presetPanel").hidden=false;$("enrollForm").hidden=false;setStep(1);
    $("enrollTitle").textContent="添加学校账号";$("enrollDescription").textContent="提交后立即受理，后台验证通过才启用签到；学校、位置和任务类型使用管理员预设。";
    $("enrollmentName").focus();
  }catch(e){error(e.message);}finally{$("checkCode").disabled=false;}
});
$("changeCode").addEventListener("click",reset);
$("restartEnrollment").addEventListener("click",reset);
$("notifyEnabled").addEventListener("change",()=>{const enabled=$("notifyEnabled").checked;$("notifyFields").hidden=!enabled;$("sendKey").required=enabled;if(enabled)$("notifyGuide").showModal();else{$("sendKey").value="";}});
$("openNotifyHelp").addEventListener("click",()=>$("notifyGuide").showModal());
$("closeNotifyGuide").addEventListener("click",()=>{$("notifyGuide").close();$("sendKey").focus();});
function recommendNotification(){
  if(recommendationShown||$("notifyEnabled").checked)return Promise.resolve(true);
  recommendationShown=true;$("notifyRecommendation").showModal();return new Promise(resolve=>recommendResolve=resolve);
}
function resolveRecommendation(proceed){const resolve=recommendResolve;recommendResolve=null;$("notifyRecommendation").close();resolve?.(proceed);}
$("continueWithoutNotify").addEventListener("click",()=>resolveRecommendation(true));
$("addNotifyKey").addEventListener("click",()=>{resolveRecommendation(false);$("notifyEnabled").checked=true;$("notifyFields").hidden=false;$("sendKey").required=true;$("notifyGuide").showModal();});
$("notifyRecommendation").addEventListener("cancel",event=>{event.preventDefault();resolveRecommendation(false);});
$("showSchoolPassword").addEventListener("click",()=>{const show=$("schoolPassword").type==="password";$("schoolPassword").type=show?"text":"password";$("showSchoolPassword").textContent=show?"隐藏":"显示";$("showSchoolPassword").setAttribute("aria-pressed",String(show));$("showSchoolPassword").setAttribute("aria-label",show?"隐藏学校密码":"显示学校密码");});
function applyStatus(data){
  if(data.status==="succeeded"){
    finished=true;submitting=false;busy(false);setStep(2);$("enrollForm").hidden=true;$("enrollProgress").hidden=true;$("presetPanel").hidden=true;$("enrollSuccess").hidden=false;$("enrollError").hidden=true;$("retryStatus").hidden=true;$("restartEnrollment").hidden=true;
    $("enrollTitle").textContent="授权已完成";$("enrollDescription").textContent="后台验证通过，授权码已绑定本账号，不能重复使用。";
    $("successSummary").textContent=(preset?.schoolName||"学校")+" · "+(preset?.type===1?"签到":"查寝");$("successExpiry").textContent=data.expiresText+"（"+data.schedule.timezone+"）";
    $("successSchedule").textContent=data.schedule.enabled?"已加入每日自动签到，将按 "+data.schedule.time+"（"+data.schedule.timezone+"）执行。下次："+data.schedule.next+"。":"账号已加入自动签到名单，但管理员已关闭全局计划，请联系管理员。";
    $("successNotify").textContent=data.notifyEnabled?"已启用通知：本次授权结果只通知一次，之后按签到最终结果推送。"+(data.notificationResult||""):"未启用推送，请在管理台或官方应用核对后续签到结果。";
    clearPrivateInputs();return true;
  }
  if(data.status==="failed"){
    finished=true;submitting=false;busy(false);$("enrollForm").hidden=true;$("enrollProgress").hidden=true;$("retryStatus").hidden=true;$("restartEnrollment").hidden=false;clearPrivateInputs();receipt="";
    $("enrollTitle").textContent="本次授权未成功";$("enrollDescription").textContent="待验证资料已清理，未消耗成功授权；请核对后重新提交。";error(data.message);return true;
  }
  if(!["pending","verifying","setting_up"].includes(data.status))throw new Error("验证状态未确认，请查询结果，勿重复提交");
  accepted=true;submitting=false;$("enrollForm").hidden=true;$("presetPanel").hidden=true;$("enrollProgress").hidden=false;$("retryStatus").hidden=false;$("retryStatus").textContent="刷新后台验证结果";setStep(2);clearPrivateInputs();
  $("enrollTitle").textContent="已添加，后台验证中";$("enrollDescription").textContent="资料已安全写入后台，可离开页面。验证通过前不会签到，也不会开始计算授权时长。";
  $("progressTitle").textContent=data.status==="setting_up"?"登录已通过，正在启用":"已受理，后台继续处理";
  const retry=data.attempts?`已验证${data.attempts}/${data.maxAttempts||3}次。`:"后台最多验证3次。";
  $("progressText").textContent=retry+(data.nextAttemptAt?"下一次最早验证："+new Date(data.nextAttemptAt).toLocaleString()+"。":"")+
    (data.notifyEnabled?"已启用Server酱，成功或最终失败时发送一次结果通知。":"未启用推送，推荐保留本页查询结果；关闭页面后请联系管理员核实。");
  return false;
}
async function poll(){
  if(polling||!receipt||finished)return;polling=true;$("retryStatus").disabled=true;
  try{$("enrollError").hidden=true;applyStatus(await request("status",{receipt}));}
  catch(e){error(e.message);$("retryStatus").hidden=false;if(e.status===404){submitting=false;finished=true;receipt="";$("retryStatus").hidden=true;$("progressTitle").textContent="查询回执已失效";$("progressText").textContent="请查看结果通知或联系管理员核实，回执过期不表示此前验证一定失败。";}}
  finally{polling=false;$("retryStatus").disabled=false;}
}
$("enrollForm").addEventListener("submit",async event=>{
  event.preventDefault();if(submitting||accepted||!verifiedCode||recommendResolve)return;
  const name=$("enrollmentName").value.trim();
  if(!name||name.length>50||!/^[\p{L}\p{M}\p{N} .·•・'’_-]+$/u.test(name)||/[\p{Cc}\p{Cf}]/u.test($("enrollmentName").value)){error("请填写1～50个字符的有效姓名");return;}
  const notifyEnabled=$("notifyEnabled").checked,sendKey=notifyEnabled?$("sendKey").value.trim():"";
  if(notifyEnabled&&(!/^SCT[A-Za-z0-9_-]{10,253}$/.test(sendKey)||/[\r\n]/.test($("sendKey").value))){error("请输入有效的SCT开头的SendKey，不支持推送网址");return;}
  if(!await recommendNotification())return;
  $("enrollError").hidden=true;$("retryStatus").hidden=true;finished=false;submitting=true;busy(true);
  receipt=newReceipt();$("enrollProgress").hidden=false;$("progressTitle").textContent="正在安全添加资料";
  try{
    const result=await request("start",{code:verifiedCode,displayName:name,username:$("schoolUsername").value.trim(),password:$("schoolPassword").value,receipt,notifyEnabled,sendKey,consent:$("consent").checked});
    $("schoolPassword").value="";$("sendKey").value="";applyStatus(result);
  }catch(e){
    $("schoolPassword").value="";$("sendKey").value="";error(e.message);
    if(e.status&&e.status<500){submitting=false;busy(false);receipt="";$("enrollProgress").hidden=true;}
    else{$("progressText").textContent="响应未确认，请查询当前验证结果，避免重复提交。";$("retryStatus").hidden=false;}
  }
});
$("retryStatus").addEventListener("click",()=>poll());
setInterval(()=>{if(accepted&&!finished&&!document.hidden)poll();},10000);
document.addEventListener("visibilitychange",()=>{if(!document.hidden&&accepted&&!finished)poll();});
