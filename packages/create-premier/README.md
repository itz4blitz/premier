# create-premier

Create a new Premier project. Use Node.js 24.22 or later in the 24.x series, or 26.12 or later in the 26.x series, to run the included Cloudflare CLI. The compiler comes prebuilt.

`create-premier <directory>` writes a small working project (a durable workflow, a Worker entry, a test) into an empty directory and prints the next commands.

Edit `premier.config.ts` to change the Worker and its cells. After installation, `npm run build` generates the modules and Cloudflare config under `.premier/generated/`. Commit `premier.do-migrations.lock.json` to preserve the history of Durable Object classes. See [Deploy](https://premier.dev/docs/deploy) for local secrets and deployment.

After `npm run build`, run `npx cf build` to bundle the Worker locally. The starter includes Wrangler as the Cloudflare CLI's build driver. Keep development dependencies installed on your build runner.

For a new app, `npm run deploy:first` creates the reviewed deployment baseline before calling Cloudflare. Commit `premier.deployment.lock.json`. Later `npm run deploy` commands stop if that baseline is missing or changed. Use `npx premier build --deployment-lock candidate` to review an upgrade and test old executions before promoting a new baseline.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
