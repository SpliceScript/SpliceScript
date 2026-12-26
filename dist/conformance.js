const meta = 10;
const comptime = 20;
const fresh = 30;
const declare = 40;
console.log("01:contextual_ids=" + (meta + comptime + fresh + declare));
export const exportedPing = async function(v) {
  {
    return { nums: [v, v + 1] };
  }
};
const hookMeta = { source: "ok" };
const pingRes = await exportedPing(7);
console.log("02:attach_async_ret_declare=" + hookMeta.source + ":" + pingRes.nums.join(","));
const app = {
  handlers: {
    req: null
  },
  state: "init",
  accept: null,
  reject: null
};
app.handlers.req = function(x) {
  {
    return x * 3;
  }
};
app.handlers.req.__label = "app.handlers.req";
app.accept = function(tag) {
  this.state = tag;
  return this.state;
};
app.reject = async function() {
  await Promise.resolve();
  this.state = "rejected";
  return this.state;
};
const rejState = await app.reject();
console.log("03:member_and_defverbs=" + app.handlers.req(4) + ":" + app.handlers.req.__label + ":" + app.accept("accepted") + ":" + rejState);
let asiHits = 0;
const bumpAsi = () => {
  asiHits += 1;
};
{
  const accept = (n) => n + 5;
  const directCall = accept(10);
  accept;
  bumpAsi();
  console.log("04:trigger_guards=" + directCall + ":" + asiHits);
}
const match = (s) => "fn_" + s;
const exprMatch = (() => {
  const __m_v_6 = 2;
  if (__m_v_6 === 1) return "one";
  if (__m_v_6 === 2) return "two";
  return "other";
})();
const methodMatch = "hello_sps".match(/sps/)?.[0] ?? "miss";
const callFallback = match("ok");
console.log("05:expr_match_fallback=" + exprMatch + ":" + methodMatch + ":" + callFallback);
const divVal = 100 / 5 / 2;
const rxHit = /a\/b/.test("a/b");
const tmpl = `nested_${{ k: 1 + 2 }.k}_${`inner_${4}`}`;
console.log("06:lexer_regex_tmpl=" + divVal + ":" + rxHit + ":" + tmpl);
const i = 999;
let sum = 0;
for (let __m_i_7 = 0; __m_i_7 < 4; __m_i_7++) {
  const idx = __m_i_7;
  {
    sum += idx;
  }
}
console.log("07:hygiene_repeat=" + i + ":" + sum);
const add1 = (n) => n + 1;
const dbl = (n) => n * 2;
const pipeVal = dbl(
  add1(10)
);
const powVal = 2 ** 3 ** 2;
const postVal = 4 * 4 + 1;
const fib10 = 55;
console.log("08:ops_comptime=" + pipeVal + ":" + powVal + ":" + postVal + ":" + fib10);
const traceLog = [];
function plainFn(n) {
  return n + 1;
}
{
  const step = function(n) {
    traceLog.push("v1:step");
    {
      return n * 10;
    }
  };
  {
    const step2 = function(n) {
      traceLog.push("v2:step");
      {
        return n * 100;
      }
    };
    traceLog.push("r2=" + step2(3));
  }
  traceLog.push("r1=" + step(3));
}
function afterScope(n) {
  return n + 2;
}
traceLog.push("plain=" + plainFn(4) + ":" + afterScope(4));
console.log("09:lexical_fn_override=" + traceLog.join("|"));
console.log("10:nested_macro=" + (5 + 1) * 2);
