# @premierdev/ai

Durable model calls for Premier workflows, with a cost ledger.

`durableGenerate(ctx, label, { prompt, provider })` stores the output of a model call once. You supply `provider`, the function that calls the model; Premier does not call one for you.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
