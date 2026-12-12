// SPDX-License-Identifier: MIT OR Apache-2.0
// Inlined with the rest of the demo shell. Only the editor process owns
// DOM access. Compiler output and diagnostics are always text, even if the
// source contains markup or a closing script tag.
export const COMPILER_PANEL = String.raw`
    const compiler = {
      id: 0, key: null, worker: null, timer: null, timeout: null,
      pending: null, active: null, result: null, js: null,
    };

    function sampleInput() {
      return {
        approval: { orderId: orderFor(state.amountCents).id, amountCents: state.amountCents, merchant: "Premier Cloud" },
        sleep: { label: "3s Cloudflare DO Alarm" },
        retry: { failTimes: state.failTimes },
        fanout: { weightKg: state.weightKg },
        batch: { count: state.count },
      }[state.mode];
    }

    function markDiagnostics(diagnostics) {
      const model = state.models[state.mode];
      if (!model || !window.monaco) return;
      monaco.editor.setModelMarkers(model, "premier", diagnostics
        .filter(d => d.start && d.end)
        .map(d => ({
          startLineNumber: d.start.line + 1, startColumn: d.start.col_utf16 + 1,
          endLineNumber: d.end.line + 1, endColumn: d.end.col_utf16 + 1,
          severity: d.severity === "Warning" ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Error,
          source: "Premier", code: d.code, message: d.message + (d.suggested_fix ? "\n" + d.suggested_fix : ""),
        })));
    }

    async function showEmittedJs(code, id) {
      const output = $("compilerOutput");
      if (compiler.js) {
        output.textContent = compiler.js;
        return;
      }
      if (!window.monaco) {
        output.textContent = "The JavaScript preview requires the Monaco TypeScript service. Lowered TypeScript is available locally.";
        return;
      }
      output.textContent = "Emitting JavaScript…";
      let model;
      const current = () => id === compiler.id && $("compilerView").value === "js";
      try {
        // Asking Monaco for emit output never imports or evaluates the module.
        const uri = monaco.Uri.parse("file:///compiled/" + id + "-" + crypto.randomUUID() + ".ts");
        model = monaco.editor.createModel(code, "typescript", uri);
        const worker = await monaco.languages.typescript.getTypeScriptWorker();
        const service = await worker(uri);
        const result = await service.getEmitOutput(uri.toString());
        const js = result.outputFiles.find(file => file.name.endsWith(".js"));
        if (!js) throw new Error("no output");
        if (current()) output.textContent = compiler.js = js.text;
      } catch {
        if (current()) output.textContent = "TypeScript emit unavailable. Select Lowered TypeScript to inspect the generated module.";
      } finally {
        model?.dispose();
      }
    }

    function showCompilation() {
      const result = compiler.result;
      if (!result) return;
      const output = $("compilerOutput");
      const status = $("compilerStatus");
      status.classList.toggle("compiler-error", !result.ok);
      $("compilerView").disabled = !result.ok;
      $("compilerRetry").hidden = !result.retry;
      output.scrollTop = 0;
      output.replaceChildren();
      if (!result.ok) {
        status.textContent = "Local compilation stopped";
        output.textContent = result.diagnostics.map(d => [
          d.code, d.start && (d.start.line + 1) + ":" + (d.start.col_utf16 + 1),
          d.message, d.suggested_fix && "\n  " + d.suggested_fix,
        ].filter(Boolean).join(" ")).join("\n\n");
        return;
      }
      const count = result.functions.reduce((n, fn) => n + fn.checkpoints.length, 0);
      status.textContent = count + " checkpoints · " + (result.diff?.overallClass || "original template");
      const format = value => JSON.stringify(value, null, 2);
      switch ($("compilerView").value) {
        case "js": void showEmittedJs(result.jsCode, compiler.id); break;
        case "ts": output.textContent = result.jsCode; break;
        case "diff": output.textContent = result.diff ? format(result.diff) : "No edits to compare against the deployed template."; break;
        case "lock": output.textContent = format(result.lock); break;
        case "map": output.textContent = format(JSON.parse(result.sourceMap)); break;
        case "frames":
          output.append("Initial slots · sample input " + format(sampleInput()) + "\n");
          result.entryFrames.forEach((bytes, i) => {
            output.append("\n" + result.functions[i].durable_name + " · " + bytes.length + " bytes\n");
            const header = document.createElement("span");
            header.className = "compiler-magic";
            const hex = n => n.toString(16).padStart(2, "0");
            header.textContent = bytes.slice(0, 3).map(hex).join(" ");
            output.append(header, " " + bytes.slice(3).map(hex).join(" ") + "\n");
          });
          break;
        default: output.textContent = format(result.functions);
      }
    }

    function finishCompilation(id, result) {
      if (id !== compiler.id) return;
      compiler.result = result;
      markDiagnostics(result.diagnostics);
      showCompilation();
    }

    function discardCompiler(message) {
      const id = compiler.active;
      compiler.worker?.terminate();
      compiler.worker = null;
      compiler.active = null;
      clearTimeout(compiler.timeout);
      finishCompilation(id, { ok: false, retry: true, diagnostics: [{ message }] });
      runCompilation();
    }

    function runCompilation() {
      if (!compiler.pending || compiler.active !== null) return;
      const request = compiler.pending;
      compiler.pending = null;
      compiler.active = request.id;
      try {
        if (!compiler.worker) {
          const worker = new Worker("/compiler/worker.js");
          compiler.worker = worker;
          worker.onerror = () => {
            if (worker === compiler.worker) discardCompiler("Compiler Worker unavailable. Retry to reload it.");
          };
          worker.onmessage = ({ data }) => {
            if (worker !== compiler.worker || data.id !== compiler.active) return;
            if (data.phase === "error") return discardCompiler(data.message);
            if (data.phase === "syntax") {
              if (data.id === compiler.id) markDiagnostics(data.result.diagnostics);
              return;
            }
            clearTimeout(compiler.timeout);
            compiler.active = null;
            finishCompilation(data.id, data.result);
            runCompilation();
          };
        }
        compiler.timeout = setTimeout(() => discardCompiler("Compilation timed out. Try a smaller input."), 15000);
        compiler.worker.postMessage(request);
      } catch (error) {
        discardCompiler(String(error));
      }
    }

    function requestCompilation() {
      const source = sourceOf(state.mode);
      const input = sampleInput();
      const key = JSON.stringify([state.mode, source, input]);
      if (key === compiler.key) return;
      const id = ++compiler.id;
      compiler.key = key;
      compiler.js = compiler.result = compiler.pending = null;
      clearTimeout(compiler.timer);
      markDiagnostics([]);
      $("compilerRetry").hidden = true;
      $("compilerView").disabled = true;
      $("compilerStatus").classList.remove("compiler-error");
      $("compilerStatus").textContent = "Compiling locally…";
      $("compilerOutput").textContent = "";
      if (new TextEncoder().encode(source).length > 65536) {
        finishCompilation(id, { ok: false, diagnostics: [{ message: "Source exceeds 64 KiB." }] });
        return;
      }
      const baseline = TEMPLATES[state.mode];
      compiler.timer = setTimeout(() => {
        compiler.pending = { id, source, baseline, input };
        runCompilation();
      }, 80);
    }

    $("compilerRetry").addEventListener("click", () => {
      compiler.key = null;
      requestCompilation();
    });
    $("compilerView").addEventListener("change", showCompilation);
`;
