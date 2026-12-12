# create-premier

Create a new Premier project.

`create-premier <directory>` writes a small working project (a durable workflow, a Worker entry, a test) into an empty directory and prints the next commands.

Edit `premier.config.ts` to change the Worker and its cells. After installation, `npm run build` generates the modules and Cloudflare config under `.premier/generated/`. Commit `premier.do-migrations.lock.json` to preserve the history of Durable Object classes. See [Deploy](https://premier.dev/docs/deploy) for local secrets and deployment.

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
