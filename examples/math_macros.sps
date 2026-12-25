// math_macros.sps — exported macro library for import meta tests
export meta expr square $x:expr {
  (($x) * ($x))
}

export meta infixl 1 $lhs:expr |> $rhs:expr {
  ($rhs)($lhs)
}
