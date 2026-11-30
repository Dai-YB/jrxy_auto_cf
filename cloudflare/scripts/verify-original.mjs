import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const root=new URL("../../",import.meta.url);
const fixture=JSON.parse(readFileSync(new URL("../tests/fixtures/original-http.json",import.meta.url),"utf8"));
const sources=["web-server/app.py",
  ...["wiseLoginService","casLogin","iapLogin","autoSign","utils"].map(name=>`jrxy-engine/actions/${name}.py`),
  ...["merged_ios_v4_submit","test_login","fetch_sign_range"].map(name=>`jrxy-engine/scripts/${name}.py`),
  ...["http","parity","scheduler"].map(name=>`cloudflare/scripts/generate-${name}-fixtures.py`)];
assert.deepEqual(Object.keys(fixture.sources??{}).sort(),sources.sort(),"原Python请求样本必须记录完整来源");
for(const path of sources){
  const source=readFileSync(new URL(path,root),"utf8").replace(/\r\n/g,"\n");
  const hash=createHash("sha256").update(source).digest("hex");
  assert.equal(hash,fixture.sources[path],`${path} 已变化；重新运行原Python样本生成器并审查差异，不能沿用旧样本宣称流程一致`);
}
console.log(`Original Python baseline verified: ${sources.length} source files, ${fixture.cases.length} HTTP scenarios.`);
