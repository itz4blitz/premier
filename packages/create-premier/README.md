# create-premier

Create a new Premier project.

`create-premier <directory>` writes a small working project (a durable workflow, a Worker entry, a test) into an empty directory and prints the next commands.

Edit `premier.config.ts` to change the Worker and its cells. After installation, `npm run build` generates the modules and Cloudflare config under `.premier/generated/`. Commit `premier.do-migrations.lock.json` to preserve the history of Durable Object classes. See [Deploy](https://premier.dev/docs/deploy) for local secrets and deployment.

For a new app, `npm run deploy:first` creates the reviewed deployment baseline before calling Cloudflare. Commit `premier.deployment.lock.json`. Later `npm run deploy` commands stop if that baseline is missing or changed. Use `npx premier build --deployment-lock candidate` to review an upgrade and test old executions before promoting a new baseline.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
