# @premierdev/vite

Vite plugin that compiles Premier cell files in server builds and keeps them out of client bundles.

Add `premierVitePlugin()` to `plugins`. In a server environment a `*.cell.ts` file is compiled to its state machine. In a client environment the file is replaced by a module that exports only each workflow's name, so the workflow source never reaches a browser bundle.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
