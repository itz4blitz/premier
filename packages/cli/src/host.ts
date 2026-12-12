// SPDX-License-Identifier: MIT OR Apache-2.0
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once, type EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import type { stageBuild } from "./build-output.ts";
import { writeSynthesizedConfig, type PremierConfig } from "./config.ts";

function resolveTool(cwd: string, name: "workerd" | "esbuild") {
  const project = createRequire(path.join(cwd, "package.json"));
  for (const parent of ["", "wrangler", "miniflare"]) {
    try {
      const from = parent ? createRequire(project.resolve(parent)) : project;
      return from.resolve(name);
    } catch { /* Try the next project dependency. */ }
  }
  throw new Error(`Install ${name} in the application or use a Premier starter with Wrangler.`);
}
const digest = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");

function assetDirectory(root: string, directory: string) {
  // path.relative observes Windows' case-insensitive path comparisons.
  const bundles = path.relative(directory, path.join(root, "bundles"));
  if (bundles !== ".." && !bundles.startsWith(".." + path.sep) && !path.isAbsolute(bundles)) {
    throw new Error("Use a separate public directory for assets, such as dist/client");
  }
  return directory;
}

export async function bundleHost(
  cwd: string, config: PremierConfig, compiledCells: Array<{ className: string; entry: string; outPath: string }>,
  staged: ReturnType<typeof stageBuild>,
) {
  if (config.cloudflare?.transform || config.containers?.length) {
    throw new Error("Self-host builds require explicit portable bindings instead of a Cloudflare transform or container provisioner");
  }
  // Use the same append-only migration lock and barrel as Cloudflare builds.
  const generated = writeSynthesizedConfig(cwd, { ...config, runtime: "cloudflare", deploy: { tool: "wrangler" } },
    { compiledCells }, (file, contents) => {
      if (!file.endsWith("wrangler.jsonc")) staged.write(file, contents);
    });
  const wrangler = JSON.parse(generated.artifact.content.replace(/^\/\/[^\n]*\n/, ""));
  // The resolver walks the filesystem from resolveDir for package and relative imports.
  // A cold build has staged the modules, but their final parent may not exist yet.
  fs.mkdirSync(path.join(cwd, ".premier", "generated"), { recursive: true });
  const esbuild = createRequire(import.meta.url)(resolveTool(cwd, "esbuild")) as typeof import("esbuild");
  const entry = JSON.stringify(path.resolve(cwd, config.entrypoint ?? "worker.ts").replaceAll("\\", "/"));
  const fence = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "host-fence.ts" : "host-fence.js", import.meta.url));
  const classes = [...new Set(compiledCells.map(cell => cell.className))].map((name, i) =>
    "const c" + i + " = fenceCell(cells." + name + "); export { c" + i + " as " + name + " };");
  const bundle = await esbuild.build({
    stdin: {
      resolveDir: cwd, sourcefile: "premier-origin.js",
      contents: `import app, * as cells from ${entry};
        import { fenceCell } from ${JSON.stringify(fence.replaceAll("\\", "/"))};
        ${classes.join("\n")}
        export * from ${entry};
        export default { ...app, fetch(request, env, ctx) {
          const headers = new Headers(request.headers);
          for (const name of [...headers.keys()]) {
            if (/^(?:cf-|x-forwarded-|x-real-ip$|forwarded$|true-client-ip$)/i.test(name)) headers.delete(name);
          }
          return app.fetch(new Request(request, { headers }), env, ctx);
        }};`,
    },
    absWorkingDir: cwd, bundle: true, write: false, format: "esm", target: "esnext",
    platform: "neutral", mainFields: ["module","main"], conditions: ["workerd","worker","browser"],
    external: ["node:*","cloudflare:*"], logLevel:"silent", plugins: [{
      name: "premier-staged-cells",
      setup(build) {
        // On a clean build the generated modules don't exist at their final paths yet.
        // Resolve them before esbuild checks the filesystem, keeping imports relative
        // to the eventual module location.
        build.onResolve({filter:/\.ts$/}, ({path: file, resolveDir}) => {
          if (!file.startsWith(".") && !path.isAbsolute(file)) return;
          const destination = path.resolve(resolveDir, file);
          return staged.stagedFile(destination) ? { path: destination } : undefined;
        });
        build.onLoad({filter:/\.ts$/}, ({path: file}) => {
          const source = staged.stagedFile(file);
          return source ? { contents: fs.readFileSync(source,"utf8"), loader: "ts", resolveDir: path.dirname(file) } : undefined;
        });
      },
    }],
  });
  const code = bundle.outputFiles[0].text;
  const main = "./bundles/" + digest(code) + ".mjs";
  const relativePath = "dist/wrangler.json";
  const outPath = path.join(cwd, relativePath);
  if (config.assets) {
    const dir = assetDirectory(path.dirname(outPath), path.resolve(cwd, config.assets.directory));
    wrangler.assets.directory = path.relative(path.dirname(outPath), dir).replaceAll("\\", "/");
  }
  delete wrangler.placement;
  delete wrangler.$schema;
  const content = JSON.stringify({ ...wrangler, main, no_bundle: true }, null, 2)+"\n";
  staged.write(path.resolve(path.dirname(outPath),main),code);
  staged.write(outPath,content);
  return { ...generated, outPath, artifact: { tool: "workerd" as const, relativePath, content } };
}

export interface HostOptions {
  cwd: string;
  bundle?: string;
  dataDir?: string;
  port?: number;
  bindings?: Record<string,string>;
  clusterBucket?: string;
  clusterKeyFile?: string;
  clusterAddr?: string;
  clusterAdvertise?: string;
  s3Endpoint?: string;
  /** For a local object-store emulator only. Never enabled by the CLI. */
  allowLoopbackHttp?: boolean;
  binary?: string;
}

function clusterOptions(opts: HostOptions) {
  const {clusterAddr,clusterAdvertise,clusterBucket,clusterKeyFile,s3Endpoint}=opts;
  if (![clusterAddr,clusterAdvertise,clusterBucket,clusterKeyFile,s3Endpoint].some(v=>v!==undefined)) return;
  // workerd's peer transport is unencrypted, so do not expose its listener on public interfaces.
  const privateIp=/^(?:127|10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./;
  const privateAddress=(addr?:string)=> {
    const [ip,port,...rest]=addr?.split(":") ?? [];
    return ip && privateIp.test(ip) && ip.split(".").length===4 && ip.split(".").every(s=>/^(0|[1-9]\d{0,2})$/.test(s) && Number(s)<256)
      && /^\d+$/.test(port) && Number(port)>0 && Number(port)<65536 && !rest.length;
  };
  if (!clusterKeyFile || !clusterBucket || !/^(s3|gs):\/\/[a-z0-9.-]+(?:\/[\w./-]+)?$/.test(clusterBucket)
    || !privateAddress(clusterAddr) || !privateAddress(clusterAdvertise)) throw new Error("Cluster needs a bucket, a private key file and private IPv4:port addresses for both peer options");
  // Only a fully loopback cluster may use a local S3 emulator without TLS.
  const loopback = opts.allowLoopbackHttp && clusterAddr!.startsWith("127.") && clusterAdvertise!.startsWith("127.") &&
    /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(s3Endpoint ?? "");
  if (s3Endpoint !== undefined && (!clusterBucket.startsWith("s3://") || (!loopback && !s3Endpoint.startsWith("https://")) || new URL(s3Endpoint).origin!==s3Endpoint))
    throw new Error("--s3-endpoint requires an S3 bucket and a bare HTTPS origin");
  const file=path.resolve(opts.cwd,clusterKeyFile);
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size < 32) throw new Error("Expected a cluster key file with at least 32 bytes");
  return {file, bucket:clusterBucket, addr:clusterAddr!, advertise:clusterAdvertise!, endpoint:s3Endpoint};
}

// The server needs platform settings and credentials for the selected backend only.
// In particular, a parent shell must never choose the cluster or redirect S3 traffic.
export function hostEnvironment(cluster: ReturnType<typeof clusterOptions>, source = process.env) {
  const env: NodeJS.ProcessEnv = Object.create(null);
  for (const [key, value] of Object.entries(source)) {
    if (/^(?:PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|LANG|LC_ALL|TZ|SSL_CERT_FILE|SSL_CERT_DIR)$/i.test(key)) {
      env[key] = value;
    } else if (cluster?.bucket.startsWith("s3://") &&
      /^AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|REGION|DEFAULT_REGION|CREDENTIALS_FILE)$/i.test(key)) {
      env[key.toUpperCase()] = value;
    } else if (cluster?.bucket.startsWith("gs://") && key.toUpperCase() === "GOOGLE_APPLICATION_CREDENTIALS") {
      env.GOOGLE_APPLICATION_CREDENTIALS = value;
    }
  }
  if (cluster) {
    env.WORKERD_CLUSTER_BUCKET = cluster.bucket;
    env.WORKERD_CLUSTER_KEY_FILE = cluster.file;
    if (cluster.endpoint) env.AWS_ENDPOINT_URL = cluster.endpoint;
  }
  return env;
}

const members = new WeakMap<object, { cluster: string; dataDir: string }>();

/** Drain a managed process only after its replacement has joined the same cluster.
 * workerd owns peer selection and the per-object CAS. A peer may already own some cells. */
export async function handoffHost(current: Awaited<ReturnType<typeof startHost>>, replacement: Awaited<ReturnType<typeof startHost>>) {
  const source = members.get(current);
  const target = members.get(replacement);
  if (!source || !target || target.cluster !== source.cluster || target.dataDir === source.dataDir) {
    throw new Error("Handoff requires a separate member of the same workerd cluster");
  }
  if (!await current.ready() || !await replacement.ready()) throw new Error("Both workerd hosts must be ready to hand off");
  await current.close();
  const { code, signal } = await current.closed;
  if (code || (signal && signal !== "SIGTERM")) throw new Error("workerd failed during handoff");
  if (!await replacement.ready()) throw new Error("Replacement workerd host left during handoff");
}

export async function startHost(opts: HostOptions) {
  const cluster=clusterOptions(opts);
  const port=opts.port ?? 8787;
  if (!Number.isInteger(port) || port<0 || port>65535) throw new Error("Invalid --port");
  const dir=path.resolve(opts.cwd,opts.bundle ?? "dist");
  const config=JSON.parse(fs.readFileSync(path.join(dir,"wrangler.json"),"utf8"));
  if (config.assets) {
    config.assets.directory = assetDirectory(dir, path.resolve(dir, config.assets.directory)).replaceAll("\\", "/");
  }
  const hash=/^\.\/bundles\/([0-9a-f]{64})\.mjs$/.exec(config.main)?.[1];
  if (!config.no_bundle || !hash || config.cluster || digest(fs.readFileSync(path.resolve(dir,config.main)))!==hash)
    throw new Error("Unrecognized self-host bundle or digest mismatch");
  const binary:string=opts.binary ?? createRequire(import.meta.url)(resolveTool(opts.cwd,"workerd")).default;
  const dataDir=path.resolve(opts.cwd,opts.dataDir ?? ".premier/state");
  fs.mkdirSync(dataDir,{recursive:true,mode:0o700});
  const env=hostEnvironment(cluster);
  const args=["serve","--experimental","--socket-addr","http=127.0.0.1:"+port,"--control-fd=1","--data-dir",dataDir];
  if (cluster) {
    // Probe features instead of hard-coding a release number. The probe gets no credentials.
    const help = spawnSync(binary, ["serve", "--help"], {
      cwd: opts.cwd, env: hostEnvironment(undefined), windowsHide: true, encoding: "utf8", timeout: 5000,
    });
    const text = help.stdout + help.stderr;
    if (help.status !== 0 || !["--cluster-addr", "--cluster-advertise", "--control-fd"].every(flag => text.includes(flag))) {
      throw new Error("Cluster mode requires a workerd binary with --cluster-addr, --cluster-advertise and --control-fd. Check workerd serve --help or set --workerd to a compatible binary.");
    }
    args.push("--cluster-addr",cluster.addr,"--cluster-advertise",cluster.advertise);
  }
  // Runtime secrets are never included in the built artifact or in process arguments.
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),"premier-host-"));
  const cleanup=()=>fs.rmSync(temp,{recursive:true,force:true});
  try {
    const file=path.join(temp,"wrangler.json");
    fs.copyFileSync(path.resolve(dir,config.main),path.join(temp,"worker.mjs"));
    if (digest(fs.readFileSync(path.join(temp,"worker.mjs")))!==hash) throw new Error("Bundle digest mismatch");
    const vars = { ...config.vars, ...opts.bindings };
    if ("PREMIER_HOST_INSTANCE" in vars) throw new Error("PREMIER_HOST_INSTANCE is reserved by premier serve");
    if (cluster) vars.PREMIER_HOST_INSTANCE = randomUUID();
    fs.writeFileSync(file,JSON.stringify({...config,main:"./worker.mjs",vars}),{mode:0o600});
    const child=spawn(binary,[...args,file],{stdio:["ignore","pipe","pipe"],env,cwd:opts.cwd,windowsHide:true});
    const closed=once(child,"close").then(([code,signal]): {code:number|null; signal:NodeJS.Signals|null} => ({code,signal}));
    void closed.catch(()=>{});
    // A startup diagnostic may include the original config with runtime secrets.
    child.stderr.resume();
    let stopping = false;
    const close=async()=>{
      // A second SIGTERM skips workerd's drain and can interrupt the peer handoff.
      if (!stopping && child.exitCode===null && !child.signalCode) {
        stopping = true;
        child.kill("SIGTERM");
      }
      await closed.catch(()=>{});
    };
    try {
      const origin=await new Promise<string>((resolve,reject)=>{
        const timer=setTimeout(()=>reject(new Error("workerd start timeout")),15_000);
        closed.then(({code})=>reject(new Error("workerd exited before listening (code "+code+")")),reject).finally(()=>clearTimeout(timer));
        const control=createInterface({input:child.stdout});
        control.on("line",line=>{
          try {
            const msg=JSON.parse(line);
            if (msg.event==="listen" && Number.isInteger(msg.port)) {
              clearTimeout(timer);
              resolve("http://127.0.0.1:"+msg.port);
            }
          } catch { /* only control protocol events indicate readiness */ }
        });
      });
      const running = () => !stopping && child.exitCode === null && child.signalCode === null;
      let lastFailure = "no response";
      async function probe(deadline?: AbortSignal) {
        if (!running()) return false;
        if (!cluster) return true;
        try {
          const timeout = AbortSignal.timeout(3000);
          const res = await fetch("http://" + cluster.addr + "/ready", {
            signal: deadline ? AbortSignal.any([timeout, deadline]) : timeout, redirect: "error",
          });
          if (!res.ok) lastFailure = "HTTP " + res.status;
          await res.body?.cancel();
          return res.ok && running();
        } catch (error) {
          // Report only the failure category. Headers, bodies and exception messages may contain secrets.
          lastFailure = error instanceof Error && error.name === "TimeoutError" ? "probe timed out" : "request failed";
          return false;
        }
      }
      // The control fd announces the HTTP socket before cluster membership
      // necessarily converges. Retry only this read-only startup probe.
      const deadline = AbortSignal.timeout(15_000);
      for (let wait = 50; !await probe(deadline); wait = Math.min(500, wait * 2)) {
        if (!running() || deadline.aborted) {
          const reason = running() ? lastFailure : "process exited";
          throw new Error("workerd failed cluster readiness (" + reason + "). Check GET /ready on the private cluster address and verify bucket access.");
        }
        await delay(wait);
      }
      const host = Object.freeze({ origin, close, closed, ready: () => probe() });
      if (cluster) members.set(host, {
        cluster: digest(JSON.stringify([config.name, cluster.bucket, cluster.endpoint, digest(fs.readFileSync(cluster.file))])),
        dataDir: fs.realpathSync.native(dataDir),
      });
      return host;
    } catch(e) {
      await close();
      throw e;
    }
  } finally { cleanup(); }
}

export async function serveCommand(args:string[]) {
  const {values:v}=parseArgs({args,strict:true,options:{
    cwd:{type:"string"},bundle:{type:"string"},port:{type:"string"},"data-dir":{type:"string"},
    "cluster-addr":{type:"string"},"cluster-advertise":{type:"string"},"cluster-key-file":{type:"string"},
    "cluster-bucket":{type:"string"},"s3-endpoint":{type:"string"},binding:{type:"string",multiple:true},
    workerd:{type:"string"},
  }});
  const bindings: Record<string,string> = Object.create(null);
  for (const key of v.binding ?? []) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key) || !process.env[key]) throw new Error("Missing or invalid --binding environment variable");
    bindings[key]=process.env[key]!;
  }
  const host=await startHost({
    cwd:path.resolve(v.cwd ?? "."),bundle:v.bundle,port:v.port===undefined ? undefined : Number(v.port),
    dataDir:v["data-dir"],bindings,binary:v.workerd,clusterAddr:v["cluster-addr"],clusterAdvertise:v["cluster-advertise"],
    clusterKeyFile:v["cluster-key-file"],clusterBucket:v["cluster-bucket"],s3Endpoint:v["s3-endpoint"],
  });
  process.stdout.write("Premier listening on "+host.origin+"\n");
  await superviseHost(host);
}

export async function superviseHost(
  host: Pick<Awaited<ReturnType<typeof startHost>>, "close" | "closed">,
  signals: EventEmitter = process,
) {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void host.close();
  };
  signals.once("SIGINT", stop);
  signals.once("SIGTERM", stop);
  try {
    const {code, signal} = await host.closed;
    if (signal && !(stopping && signal === "SIGTERM")) throw new Error("workerd exited with signal " + signal);
    if (code) throw new Error("workerd exited with code " + code);
  } finally {
    signals.off("SIGINT", stop);
    signals.off("SIGTERM", stop);
  }
}
