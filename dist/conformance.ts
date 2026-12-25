
    interface Hook_exportedPing {
      readonly source: string;
    }


// conformance.sps
// self-verifying splicescript v0.1 spec conformance test
// run with: sps check conformance.sps && sps run conformance.sps

// -----------------------------------------------------------------------------
// 1. contextual keywords as normal identifiers before any macros exist
// -----------------------------------------------------------------------------
const meta = 10;
const comptime = 20;
const fresh = 30;
const declare = 40;
console.log("01:contextual_ids=" + (meta + comptime + fresh + declare));
// -----------------------------------------------------------------------------
// 2. macro definitions exercising every capture kind, comptime, declare,
//    hygiene, modifiers, repetitions, precedence, and nested macro escaping
// -----------------------------------------------------------------------------
// 2a. declare hoisting + #concat + #mods + optional :ret + >> split

// 2b. member capture + comptime CaptureView + #literal

// 2c. nested macro emitting another macro using $$ escaping + repetition








// 2d. expression macro (must coexist with .match() and normal match() call)

// 2e. multi-clause loop + fresh hygiene + follow-set around :num / :ident

// 2f. comptime fibonacci calculation + #literal

// 2g. custom operators: left-assoc |> (prec 1), right-assoc **> (prec 9), postfix !? (prec 10)



// 2h. chained macro expansion (depth 1 -> 2 -> 3)



// -----------------------------------------------------------------------------
// 3. run tests
// -----------------------------------------------------------------------------
// test 02: hoisted declare interface + :ret with nested >> generic + modifier forwarding


export const exportedPing =async function(v: number): Promise<Record<string, Array<number>>> {
 {
  return { nums: [v, v + 1] };
}
  };

const hookMeta: Hook_exportedPing = { source: "ok" };
const pingRes = await exportedPing(7);
console.log("02:attach_async_ret_declare=" + hookMeta.source + ":" + pingRes.nums.join(","));
// test 03: member capture + `this` binding + nested defVerbs + forwarded async
const app = {
  handlers: {
    req: null as any,
  },
  state: "init",
  accept: null as any,
  reject: null as any,
};


 app.handlers.req = function(x: number): number {
 {
  return x * 3;
}
  };
  ( app.handlers.req as any).__label ="app.handlers.req";


 app.accept =function(tag: string): string {
  this.state = tag;
  return this.state;
};


 app. reject =async function(): Promise<string> {
  await Promise.resolve();
  this.state = "rejected";
  return this.state;
};

const rejState = await app.reject();
console.log("03:member_and_defverbs=" + app.handlers.req(4) + ":" + app.handlers.req.__label + ":" + app.accept("accepted") + ":" + rejState);
// test 04: asi newline guard + operator/call disambiguation on `accept`
let asiHits = 0;
const bumpAsi = () => { asiHits += 1; };
{
  const accept = (n: number) => n + 5;
  const directCall = accept(10);
  // newline after `accept` must NOT trigger statement macro
  accept
  bumpAsi();
  console.log("04:trigger_guards=" + directCall + ":" + asiHits);
}
// test 05: expression macro vs .match() method vs normal match() call fallback
const match = (s: string) => "fn_" + s;
const exprMatch = 

  (() => {
    const __m_v_6 = 2;
 if (__m_v_6 ===  1) return "one"; if (__m_v_6 ===  2) return "two";
    return "other";
  })()
;
const methodMatch = "hello_sps".match(/sps/)?.[0] ?? "miss";
const callFallback = match("ok");
console.log("05:expr_match_fallback=" + exprMatch + ":" + methodMatch + ":" + callFallback);
// test 06: phase 0 lexer regex vs division + nested template literal braces
const divVal = 100 / 5 / 2;
const rxHit = /a\/b/.test("a/b");
const tmpl = `nested_${ { k: 1 + 2 }.k }_${ `inner_${4}` }`;
console.log("06:lexer_regex_tmpl=" + divVal + ":" + rxHit + ":" + tmpl);
// test 07: hygiene (`fresh`) vs caller locals + non-hygienic `$iter`
const i = 999;
let sum = 0;


  for (let __m_i_7 = 0; __m_i_7 < 4; __m_i_7++) {
    const idx = __m_i_7;
 {
  sum += idx;
}
  }

console.log("07:hygiene_repeat=" + i + ":" + sum);
// test 08: comptime calculation + infixl / infixr / postfix precedence
const add1 = (n: number) => n + 1;
const dbl = (n: number) => n * 2;
const pipeVal = 
  ( dbl)(
  ( add1)( 10)
)
;     // (10 + 1) * 2 = 22
const powVal = 
  ( 2) ** (
  ( 3) ** ( 2)
)
;          // right-assoc: 2 ** (3 ** 2) = 512
const postVal = 
  (( 4) * ( 4))
 + 1;               // postfix prec 10 tighter than +: 16 + 1 = 17
const fib10 = 

55
;                  // 55
console.log("08:ops_comptime=" + pipeVal + ":" + powVal + ":" + postVal + ":" + fib10);
// test 09: lexical block scoping + overriding `function` via #__fn + shadowing
const traceLog: string[] = [];
function plainFn(n: number): number {
  return n + 1;
}
{

  
    const step = function(n: number): number {
      traceLog.push("v1:" +"step");
 {
    return n * 10;
  }
    };

  {
    // inner block shadows outer `meta function`

    
      const step = function(n: number): number {
        traceLog.push("v2:" +"step");
 {
      return n * 100;
    }
      };

    traceLog.push("r2=" + step(3));
  }
  traceLog.push("r1=" + step(3));
}
function afterScope(n: number): number {
  return n + 2;
}
traceLog.push("plain=" + plainFn(4) + ":" + afterScope(4));
console.log("09:lexical_fn_override=" + traceLog.join("|"));
// test 10: chained macro expansion
 console.log("10:nested_macro=" + ( (( (( 5) + 1)) * 2)));

//# sourceMappingURL=conformance.ts.map
