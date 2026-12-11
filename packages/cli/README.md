# @premierdev/cli

The premier command: check, compile and inspect durable workflows with the native Premier compiler.

Run `premier --help` for the commands: `check`, `compile`, `inspect` (with `--diff`), `lock-verify` and `lsp`.

`premier lsp` runs the Premier language server over stdin and stdout; point your editor's LSP client at it.

The compiler and the language server are native binaries. They come from the `@premierdev/compiler-<os>-<cpu>` package for your platform, which is installed with this one as an optional dependency. Set `PREMIER_COMPILE_BIN` or `PREMIER_LSP_BIN` to use another binary.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
