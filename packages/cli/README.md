# @premierdev/cli

The premier command: check, compile and inspect durable workflows with the native Premier compiler.

Run `premier --help` for the commands: `check`, `compile`, `inspect` (with `--diff`) and `lock-verify`.

The compiler is a native binary. It comes from the `@premierdev/compiler-<os>-<cpu>` package for your platform, which is installed with this one as an optional dependency. Set `PREMIER_COMPILE_BIN` to use another binary.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
