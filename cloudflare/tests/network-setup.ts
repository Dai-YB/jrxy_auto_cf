import {afterEach,beforeEach,expect,vi} from "vitest";
let unexpectedRequests=0;
beforeEach(()=>{
  unexpectedRequests=0;
  vi.stubGlobal("fetch",vi.fn(async()=>{unexpectedRequests++;throw new Error("Unmocked external network is disabled in tests");}));
});
afterEach(()=>{
  vi.unstubAllGlobals();
  expect(unexpectedRequests,"Every school or notification request must use a local mock").toBe(0);
});
