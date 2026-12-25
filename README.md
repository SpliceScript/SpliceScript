# SpliceScript (`sps`) CLI v1.0.1

Zero-dependency lexically-scoped macro compiler that lowers `.sps` to erasable `.ts` (+ Source Map v3) and runs on **Termux (Android)**, Linux, macOS, and Windows.

## Install in Termux

```sh
pkg install nodejs -y
cd sps-cli
chmod +x bin/sps.mjs
ln -sf "$PWD/bin/sps.mjs" "$PREFIX/bin/sps"
sps --version
```

Or run `node bin/sps.mjs install-termux` inside Termux to create the symlink automatically.

## Install on PC (Linux / macOS / Windows)

```sh
cd sps-cli
npm link       # registers `sps` globally (requires Node >= 18)
npm test       # runs conformance.sps + error-code test suite
```

## Commands

```sh
sps run examples/conformance.sps     # lower + execute immediately
sps expand examples/conformance.sps  # inspect generated TypeScript
sps build examples/conformance.sps --out ./dist --emit-dts
sps check examples/conformance.sps   # validate macros, erasable TS, + tsc if installed
sps lsp                              # stdio LSP diagnostics server
```

## Files

- `bin/sps.mjs` — executable CLI entrypoint
- `src/lexer.mjs` — Phase 0 lossless token tree lexer (regex/division, nested templates, ASI newlines)
- `src/pattern.mjs` — macro pattern parser, follow-set checks (`E105`), and matcher
- `src/sandbox.mjs` — deterministic `node:vm` `comptime` sandbox & `#` intrinsics
- `src/expander.mjs` — Phase 1 lexical `SyntaxEnv`, hygiene (`fresh`), Pratt operators, `import meta`/`export meta`
- `src/lower.mjs` — TypeScript serializer, `declare` hoisting, Source Map v3, erasable TS checks & stripper
- `examples/conformance.sps` — full spec conformance suite
- `splicescript.svg` — standalone vector logo
