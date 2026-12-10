# @premierdev/testing

In-memory test runtime for Premier workflows: virtual clock, eviction and crash injection.

`createTestRuntime()` runs a compiled workflow on an in-memory SQLite database. `clock.advance`, `simulateEviction` and `deliverEvent` drive it from a `node --test` file.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
