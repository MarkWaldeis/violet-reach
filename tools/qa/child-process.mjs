// Small shared child-process helper for QA orchestrators.  Each caller awaits this promise before
// starting the next capture, which is the serialisation guarantee on the single QA GPU.
import { spawn } from "node:child_process";

export function runNodeCommand(args, { cwd, echo = true } = {}) {
  const commandLine = `${process.execPath} ${args.join(" ")}`;
  return new Promise((resolvePromise) => {
    const started = Date.now();
    const child = spawn(process.execPath, args, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let log = `$ ${commandLine}\n`;
    child.stdout.on("data", (chunk) => { if (echo) process.stdout.write(chunk); log += chunk; });
    child.stderr.on("data", (chunk) => { if (echo) process.stderr.write(chunk); log += chunk; });
    child.on("error", (error) => {
      log += `\nspawn error: ${error.message ?? error}\n`;
      resolvePromise({ exitCode: 1, signal: null, seconds: (Date.now() - started) / 1000, log, commandLine });
    });
    child.on("close", (code, signal) => {
      if (signal) log += `\nterminated by ${signal}\n`;
      resolvePromise({ exitCode: code ?? 1, signal, seconds: (Date.now() - started) / 1000, log, commandLine });
    });
  });
}
