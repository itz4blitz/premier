// SPDX-License-Identifier: MIT OR Apache-2.0
import fs from "node:fs";
import path from "node:path";
import type { Plugin } from "esbuild";

export function stagedCells(staged: ReturnType<typeof stageBuild>): Plugin {
  return {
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
  };
}

/** Keep the staging directory beside generated/ so relative module specifiers remain correct. */
export function stageBuild(root: string) {
  const parent = path.join(root, ".premier");
  fs.mkdirSync(parent, { recursive: true });
  const temp = fs.mkdtempSync(path.join(parent, ".build-"));
  const staged = new Map<string, string>();
  const exclusive = new Set<string>();
  // The CLI exits directly after emitting a diagnostic, including for native compiler failures.
  const cleanup = () => fs.rmSync(temp, { recursive: true, force: true });
  process.once("exit", cleanup);

  function reserve(destination: string) {
    const file = path.join(temp, path.basename(destination));
    if (staged.has(destination) || fs.existsSync(file)) {
      throw new Error(`Duplicate build output: ${destination}`);
    }
    staged.set(destination, file);
    return file;
  }

  return {
    reserve,
    stagedFile(destination: string) {
      return staged.get(path.resolve(destination));
    },
    write(destination: string, content: string, createOnly = false) {
      if (createOnly) exclusive.add(destination);
      fs.writeFileSync(reserve(destination), content, "utf8");
    },
    publish() {
      // Finish validation and back up all destinations before changing the first output.
      const files = Array.from(staged, ([destination, file], i) => {
        if (!fs.statSync(file).isFile()) throw new Error(`Missing build output: ${destination}`);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        const backup = !exclusive.has(destination) && fs.existsSync(destination) ? path.join(temp, `previous-${i}`) : undefined;
        if (backup) fs.copyFileSync(destination, backup);
        return { destination, file, backup };
      });
      let published = 0;
      try {
        for (const { file, destination } of files) {
          // Concurrent first builds must never replace an existing reviewed deployment lock.
          if (exclusive.has(destination)) fs.copyFileSync(file, destination, fs.constants.COPYFILE_EXCL);
          else fs.renameSync(file, destination);
          published++;
        }
      } catch (error) {
        // Individual renames are atomic. Recover earlier files on I/O errors during publication.
        try {
          for (const { destination, backup } of files.slice(0, published).reverse()) {
            if (backup) fs.renameSync(backup, destination);
            else fs.unlinkSync(destination);
          }
        } catch (rollback) {
          process.off("exit", cleanup);
          throw new AggregateError([error, rollback], `Failed to restore previous build. Backups retained in ${temp}`);
        }
        throw error;
      }
    },
  };
}
