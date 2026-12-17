// SPDX-License-Identifier: MIT OR Apache-2.0
// create-premier - writes a small Premier project that compiles, tests and deploys as is.

import fs from "node:fs";
import path from "node:path";

// The starter shares the generator's Premier version and Node range, including the cf CLI's requirements.
const { version, engines } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8")) as {
  version: string;
  engines: { node: string };
};

const template = (file: string) => fs.readFileSync(path.join(import.meta.dirname, "..", "templates", file + ".tmpl"), "utf8");

const premierConfig = (name: string, node: boolean) => `import type { PremierConfig } from "@premierdev/cli";

export default {
  appId: ${JSON.stringify(name)},
  entrypoint: "./src/${node ? "server" : "worker"}.ts",${node ? '\n  deploy: { tool: "node" },' : ""}
  cells: [{ className: "RefundCell", binding: "REFUND_CELL", entry: "./src/refund.cell.ts" }],
} satisfies PremierConfig;
`;

const CLOUDFLARE_CONFIG = `// Edit premier.config.ts and run premier build. Set STRIPE_KEY and PREMIER_RPC_KEY in .dev.vars locally.
export { default } from "./.premier/generated/cloudflare.config.ts";
`;

export type ScaffoldTarget = "both" | "node" | "cloudflare" | "postgres";

export function parseTarget(value: string): ScaffoldTarget {
  if (value === "both" || value === "node" || value === "cloudflare" || value === "postgres") return value;
  throw new Error("Expected --target node, cloudflare, both or postgres");
}

/** Write the project into `targetDir`, which must be missing or empty. Returns the files it wrote. */
export function scaffoldProject(
  targetDir: string,
  { projectName = path.basename(path.resolve(targetDir)), target = "both" }: { projectName?: string; target?: ScaffoldTarget } = {},
): { targetDir: string; files: string[] } {
  parseTarget(target);
  const node = target !== "cloudflare";
  const worker = target !== "node";
  // The name becomes the package name and the Worker name, and both only take this form.
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(projectName)) {
    throw new Error(`"${projectName}" cannot be a project name: use up to 63 lowercase letters, digits and dashes, or pass --name <name>`);
  }
  if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) {
    throw new Error(`${targetDir} is not empty`);
  }

  if (target === "postgres") {
    const compile = "premier compile src/approval.cell.ts -o src/generated/approval.compiled.ts";
    const pkg = {
      name: projectName,
      private: true,
      version: "0.0.0",
      type: "module",
      engines: { node: engines.node },
      scripts: {
        check: "premier check src/approval.cell.ts",
        compile,
        build: compile,
        dev: `${compile} && node src/server.ts`,
        start: "node src/server.ts",
        test: `${compile} && node --test test/approval.test.ts`,
        typecheck: `${compile} && tsc --noEmit`,
      },
      dependencies: {
        "@premierdev/core": `^${version}`,
        "@premierdev/runtime": `^${version}`,
        pg: "^8.23.1",
      },
      devDependencies: {
        "@premierdev/cli": `^${version}`,
        "@types/node": "^24.0.0",
        "@types/pg": "^8.23.1",
        typescript: "^5.9.3",
      },
    };
    const tsconfig = {
      compilerOptions: {
        target: "ES2024",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        erasableSyntaxOnly: true,
        verbatimModuleSyntax: true,
        skipLibCheck: true,
        types: ["node"],
      },
      include: ["src", "test"],
    };
    const files: Record<string, string> = {
      "package.json": JSON.stringify(pkg, null, 2) + "\n",
      ".gitignore": "node_modules/\nsrc/generated/\n.env\n*.sqlite*\n",
      "tsconfig.json": JSON.stringify(tsconfig, null, 2) + "\n",
      "src/approval.cell.ts": template("postgres-approval.cell.ts"),
      "src/premier.ts": template("postgres-premier.ts"),
      "src/server.ts": template("postgres-server.ts"),
      "test/approval.test.ts": template("postgres-approval.test.ts"),
    };
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(targetDir, rel)), { recursive: true });
      fs.writeFileSync(path.join(targetDir, rel), content);
    }
    return { targetDir, files: Object.keys(files) };
  }

  const build = "premier build";
  const buildNode = target === "both" ? `${build} --config premier.node.config.ts` : build;
  const pkg = {
    name: projectName,
    private: true,
    version: "0.0.0",
    type: "module",
    engines: { node: engines.node },
    scripts: {
      check: "premier check src/refund.cell.ts",
      compile: build,
      build,
      doctor: "premier doctor",
      // The tests and hosts import the same compiled module.
      test: `${build} && node --test test/refund.test.ts`,
      typecheck: `${build} && tsc --noEmit`,
      ...(node && {
        start: "node src/server.ts",
        "build:node": buildNode,
        "doctor:node": target === "both" ? "premier doctor --config premier.node.config.ts" : "premier doctor",
        "dev:node": `${buildNode} && node src/server.ts`,
        "lock:node": `${buildNode} --deployment-lock init`,
        "check:node": `${buildNode} --deployment-lock check`,
      }),
      ...(worker ? {
        dev: `${build} && cf dev`,
        "dev:cloudflare": `${build} && cf dev`,
        "build:cloudflare": build,
        "deploy:first": `${build} --deployment-lock init && cf deploy`,
        deploy: `${build} --deployment-lock check && cf deploy`,
      } : { dev: `${buildNode} && node src/server.ts` }),
    },
    dependencies: {
      "@premierdev/ai": `^${version}`,
      "@premierdev/core": `^${version}`,
      "@premierdev/runtime": `^${version}`,
    },
    devDependencies: {
      "@premierdev/cli": `^${version}`,
      "@premierdev/testing": `^${version}`,
      "@types/node": "^24.0.0",
      ...(worker && { cf: "^1.0.0", wrangler: "^4.172.1" }),
      typescript: "^5.9.3",
    },
  };

  const tsconfig = {
    compilerOptions: {
      target: "ES2024",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      noEmit: true,
      allowImportingTsExtensions: true,
      erasableSyntaxOnly: true,
      verbatimModuleSyntax: true,
      skipLibCheck: true,
      types: ["node"],
    },
    include: ["src", "test", ...(worker ? ["cloudflare.config.ts"] : []), "premier.config.ts", ...(target === "both" ? ["premier.node.config.ts"] : [])],
  };

  const files: Record<string, string> = {
    "package.json": JSON.stringify(pkg, null, 2) + "\n",
    ".gitignore": "node_modules/\n.premier/generated/\n" + (node ? ".env\n*.sqlite*\n" : "") + (worker ? ".dev.vars\n.cloudflare/\n" : ""),
    "pnpm-workspace.yaml": "allowBuilds:\n  esbuild: true\n" + (worker ? "  workerd: true\n" : ""),
    "premier.config.ts": premierConfig(projectName, !worker),
    ...(target === "both" && { "premier.node.config.ts": premierConfig(projectName, true) }),
    "tsconfig.json": JSON.stringify(tsconfig, null, 2) + "\n",
    "src/refund.cell.ts": template("refund.cell.ts"),
    "src/lib.ts": template("lib.ts"),
    "test/refund.test.ts": template("refund.test.ts"),
    ...(node && {
      "src/server.ts": template("server.ts"),
      Dockerfile: template("Dockerfile"),
      ".dockerignore": template("dockerignore"),
    }),
    ...(worker && { "cloudflare.config.ts": CLOUDFLARE_CONFIG, "src/worker.ts": template("worker.ts") }),
  };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(targetDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(targetDir, rel), content);
  }
  return { targetDir, files: Object.keys(files) };
}
