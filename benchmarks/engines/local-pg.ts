// SPDX-License-Identifier: MIT OR Apache-2.0
// Local benchmark only. Never accept a DSN from the environment.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", windowsHide: true }).trim();

async function ready(id: string) {
  // The official image briefly starts a Unix-socket-only server during init.
  // Wait for the final TCP listener before connecting from the host.
  const logs = spawn("docker", ["logs", "--follow", id], { windowsHide: true });
  let text = "";
  try {
    await new Promise<void>((resolve, reject) => {
      logs.once("error", reject);
      logs.once("exit", () => reject(new Error("PostgreSQL exited before startup")));
      for (const stream of [logs.stdout, logs.stderr]) stream.on("data", chunk => {
        text += chunk;
        if (/listening on IPv4 address[\s\S]*database system is ready to accept connections/.test(text)) resolve();
      });
      logs.once("close", () => clearTimeout(timeout));
      const timeout = setTimeout(() => reject(new Error("PostgreSQL startup timed out")), 60000);
    });
  } finally { logs.kill(); }
}

export async function withPostgres<T>(run: (url: string, image: string) => Promise<T>) {
  const name = "premier-engine-" + randomUUID();
  const password = randomUUID();
  const image = "postgres:17-alpine";
  const id = execFileSync("docker", ["run", "--detach", "--rm", "--pull=never", "--name", name,
    "-p", "127.0.0.1::5432", "-e", "POSTGRES_PASSWORD", image], {
    env: { ...process.env, POSTGRES_PASSWORD: password }, windowsHide: true, encoding: "utf8",
  }).trim();
  try {
    await ready(id);
    const port = docker("port", id, "5432/tcp").match(/^127\.0\.0\.1:(\d+)$/)?.[1];
    if (!port) throw new Error("PostgreSQL must use a loopback port");
    return await run(`postgresql://postgres:${password}@127.0.0.1:${port}/postgres`, docker("inspect", "--format", "{{.Image}}", id));
  } finally {
    // --rm also cleans up the container's anonymous data volume.
    docker("stop", "--time", "5", id);
  }
}
