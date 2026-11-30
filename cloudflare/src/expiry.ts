import type { Env } from "./types";
import { syncGate } from "./execution";
import { AUTHORIZATION_RETENTION_MS } from "./identity";

export function stopExpiredJobStatements(env:Env,now:number,accountFilter="1=1",values:Array<string|number>=[]):D1PreparedStatement[] {
  const eligible=`EXISTS(SELECT 1 FROM accounts a WHERE a.name=jobs.account AND a.deleted=0 AND a.authorization_until<=? AND (${accountFilter}))`;
  const result=JSON.stringify({status:"expired",message:"授权已到期，旧任务已停止；保留7天供续期，续期后不补跑旧任务"});
  return [
    env.DB.prepare(`INSERT INTO sign_log(ts,account,kind,result,detail,batch_id) SELECT ?,account,'授权到期',
      CASE WHEN status='done' THEN '结果已保存，停止补报告' ELSE '旧任务已停止' END,'到期停用，续期后仅允许新任务',batch_id FROM jobs
      WHERE (status!='done' OR report_pending=1) AND ${eligible}`).bind(now,now,...values),
    env.DB.prepare(`UPDATE jobs SET status='done',result=CASE WHEN status='done' THEN result ELSE ? END,finished_at=coalesce(finished_at,?),report_pending=0,dispatched_at=0
      WHERE (status!='done' OR report_pending=1) AND ${eligible}`).bind(result,now,now,...values),
    env.DB.prepare(`UPDATE execution_slots SET kind=NULL,task_id=NULL,owner=NULL,lease_until=0,delivery_token=NULL WHERE kind='job' AND owner IS NULL
      AND EXISTS(SELECT 1 FROM jobs WHERE id=task_id AND status='done' AND report_pending=0)`)
  ];
}
export async function stopExpiredJobs(env:Env,now=Date.now(),name?:string):Promise<number> {
  const rows=await env.DB.batch(stopExpiredJobStatements(env,now,name===undefined?"1=1":"a.name=?",name===undefined?[]:[name]));
  if(rows[1].meta.changes||rows[2].meta.changes)await syncGate(env);
  return rows[1].meta.changes;
}

export async function cancelPendingAccount(env:Env,name:string):Promise<boolean> {
  const eligible="EXISTS(SELECT 1 FROM accounts a WHERE a.name=? AND a.verified=0 AND a.deleted=0)";
  const rows=await env.DB.batch([
    env.DB.prepare(`UPDATE redemption_codes SET status='unused',attempt_id=NULL,reserved_until=NULL WHERE status='reserved' AND id IN
      (SELECT grant_code_id FROM accounts WHERE name=? AND verified=0) AND EXISTS(SELECT 1 FROM enrollment_attempts e WHERE e.id=attempt_id AND e.account_name=?)`).bind(name,name),
    env.DB.prepare(`UPDATE execution_slots SET kind=NULL,task_id=NULL,owner=NULL,lease_until=0,delivery_token=NULL WHERE kind='enrollment' AND owner IS NULL
      AND task_id IN(SELECT id FROM enrollment_attempts WHERE account_name=?) AND ${eligible}`).bind(name,name),
    env.DB.prepare(`UPDATE enrollment_attempts SET status='failed',error_code='cancelled',credentials='',account_config='',device_id='',identity_key=NULL,account_name=NULL,
      owner=NULL,lease_until=0,notification_payload='',report_pending=0,report_owner=NULL,report_lease=0 WHERE account_name=? AND status IN('pending','verifying','ready') AND ${eligible}`).bind(name,name),
    env.DB.prepare("DELETE FROM accounts WHERE name=? AND verified=0 RETURNING name").bind(name)
  ]);
  await syncGate(env);return rows[3].results.length>0;
}

// 删除授权账号关联个人数据，授权码摘要/已使用状态保留，不能再次使用。
export async function purgeGrantedAccount(env: Env, name: string,expiredBefore?:number): Promise<void> {
  // 清理前在同一事务再次核对期限，不能删除刚被管理员续期的账号。
  const cutoff=expiredBefore===undefined?"":` AND authorization_until<=${Math.trunc(expiredBefore)}`;
  const eligible = `EXISTS(SELECT 1 FROM accounts a WHERE a.name=? AND a.grant_code_id IS NOT NULL${cutoff})`;
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM sign_log WHERE (account=? OR (account IS NULL AND batch_id IN (SELECT batch_id FROM jobs WHERE account=?))) AND ${eligible}`).bind(name,name,name),
    env.DB.prepare(`UPDATE schedule SET last_result=NULL WHERE last_run IN
      (SELECT b.created_at FROM batches b JOIN jobs j ON j.batch_id=b.id WHERE j.account=? AND b.trigger='schedule') AND ${eligible}`).bind(name,name),
    env.DB.prepare(`UPDATE batches SET summary=NULL,detail=NULL,privacy_version=privacy_version+1 WHERE id IN (SELECT batch_id FROM jobs WHERE account=?) AND ${eligible}`).bind(name,name),
    env.DB.prepare(`DELETE FROM enrollment_attempts WHERE account_name=? AND ${eligible}`).bind(name,name),
    env.DB.prepare(`DELETE FROM account_locks WHERE account=? AND ${eligible}`).bind(name,name),
    env.DB.prepare(`UPDATE execution_slots SET kind=NULL,task_id=NULL,owner=NULL,lease_until=0,delivery_token=NULL WHERE kind='job' AND owner IS NULL
      AND task_id IN(SELECT id FROM jobs WHERE account=?) AND ${eligible}`).bind(name,name),
    env.DB.prepare(`DELETE FROM jobs WHERE account=? AND ${eligible}`).bind(name,name),
    env.DB.prepare(`DELETE FROM accounts WHERE name=? AND grant_code_id IS NOT NULL${cutoff}`).bind(name),
    env.DB.prepare(`UPDATE batches SET finished_at=coalesce(finished_at,?),summary='授权账号记录已清理',detail=NULL
      WHERE summary IS NULL AND NOT EXISTS(SELECT 1 FROM jobs WHERE batch_id=batches.id)`).bind(Date.now())
  ]);
  await syncGate(env);
}
export async function cleanupExpiredAccounts(env: Env, now=Date.now(),limit=1): Promise<number> {
  const stopped=await stopExpiredJobs(env,now),cutoff=now-AUTHORIZATION_RETENTION_MS;
  const rows=await env.DB.prepare("SELECT name FROM accounts WHERE grant_code_id IS NOT NULL AND authorization_until<=? ORDER BY authorization_until LIMIT ?")
    .bind(cutoff,Math.max(1,Math.min(5,limit))).all<{name:string}>();
  for(const row of rows.results)await purgeGrantedAccount(env,row.name,cutoff);
  return rows.results.length+stopped;
}
