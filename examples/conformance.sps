// conformance.sps
// self-verifying splicescript v0.1 spec conformance test
// run with: sps check conformance.sps && sps run conformance.sps

#pragma meta(maxDepth = 32, erasable = true, comptimeTimeoutMs = 100);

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
meta attach $target:ident $args:parens $ret?:ret $body:block {
  declare {
    interface ${#concat("Hook_", $target)} {
      readonly source: string;
    }
  }
  ${#mods.export ? "export " : ""}const $target = ${#mods.async ? "async " : ""}function$args$ret? {
    $body
  };
}

// 2b. member capture + comptime CaptureView + #literal
meta bind $target:member $args:parens $ret?:ret $body:block {
  comptime {
    const label = #literal(target.text);
  }
  $target = function$args$ret? {
    $body
  };
  ($target as any).__label = ${label};
}

// 2c. nested macro emitting another macro using $$ escaping + repetition
meta defVerbs [$...verbs:ident] {
  $(
    meta $verbs $$target:ident $$args:parens $$ret?:ret $$body:block {
      $$target.$verbs = $${#mods.async ? "async " : ""}function$$args$$ret? $$body;
    }
  )*
}

defVerbs [accept, reject];

// 2d. expression macro (must coexist with .match() and normal match() call)
meta expr match ($subject:expr) {
  $( $pat:expr => $arm:expr ),* ,
  _ => $fallback:expr
} {
  fresh $v;
  (() => {
    const $v = $subject;
    $( if ($v === $pat) return $arm; )*
    return $fallback;
  })()
}

// 2e. multi-clause loop + fresh hygiene + follow-set around :num / :ident
meta repeat $count:num times as $iter:ident $body:block {
  fresh $i;
  for (let $i = 0; $i < $count; $i++) {
    const $iter = $i;
    $body
  }
}

// 2f. comptime fibonacci calculation + #literal
meta expr fib $n:num {
  comptime {
    const k = Number(n.value);
    if (k < 0 || k > 40) #error("fib out of range");
    let a = 0, b = 1;
    for (let i = 0; i < k; i++) [a, b] = [b, a + b];
    const out = #literal(a);
  }
  ${out}
}

// 2g. custom operators: left-assoc |> (prec 1), right-assoc **> (prec 9), postfix !? (prec 10)
meta infixl 1 $lhs:expr |> $rhs:expr {
  ($rhs)($lhs)
}

meta infixr 9 $lhs:expr **> $rhs:expr {
  ($lhs) ** ($rhs)
}

meta postfix 10 $lhs:expr !? {
  (($lhs) * ($lhs))
}

// 2h. chained macro expansion (depth 1 -> 2 -> 3)
meta stepA $x:expr { stepB (($x) + 1); }
meta stepB $x:expr { stepC (($x) * 2); }
meta stepC $x:expr { console.log("10:nested_macro=" + ($x)); }

// -----------------------------------------------------------------------------
// 3. run tests
// -----------------------------------------------------------------------------

// test 02: hoisted declare interface + :ret with nested >> generic + modifier forwarding
export async attach exportedPing(v: number): Promise<Record<string, Array<number>>> {
  return { nums: [v, v + 1] };
}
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

bind app.handlers.req(x: number): number {
  return x * 3;
}
accept app(tag: string): string {
  this.state = tag;
  return this.state;
}
async reject app(): Promise<string> {
  await Promise.resolve();
  this.state = "rejected";
  return this.state;
}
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
const exprMatch = match (2) {
  1 => "one",
  2 => "two",
  _ => "other",
};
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
repeat 4 times as idx {
  sum += idx;
}
console.log("07:hygiene_repeat=" + i + ":" + sum);

// test 08: comptime calculation + infixl / infixr / postfix precedence
const add1 = (n: number) => n + 1;
const dbl = (n: number) => n * 2;
const pipeVal = 10 |> add1 |> dbl;     // (10 + 1) * 2 = 22
const powVal = 2 **> 3 **> 2;          // right-assoc: 2 ** (3 ** 2) = 512
const postVal = 4!? + 1;               // postfix prec 10 tighter than +: 16 + 1 = 17
const fib10 = fib 10;                  // 55
console.log("08:ops_comptime=" + pipeVal + ":" + powVal + ":" + postVal + ":" + fib10);

// test 09: lexical block scoping + overriding `function` via #__fn + shadowing
const traceLog: string[] = [];

function plainFn(n: number): number {
  return n + 1;
}

{
  meta function $name:ident $args:parens $ret?:ret $body:block {
    const $name = #__fn$args$ret? {
      traceLog.push("v1:" + ${#stringify($name)});
      $body
    };
  }

  function step(n: number): number {
    return n * 10;
  }

  {
    // inner block shadows outer `meta function`
    meta function $name:ident $args:parens $ret?:ret $body:block {
      const $name = #__fn$args$ret? {
        traceLog.push("v2:" + ${#stringify($name)});
        $body
      };
    }

    function step(n: number): number {
      return n * 100;
    }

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
stepA 5;
