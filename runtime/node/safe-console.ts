interface Options { write?: (line: string) => void; now?: () => Date }
const METHODS = {
  log: "info", info: "info", debug: "debug", warn: "warning", error: "error",
  dir: "info", dirxml: "info", table: "info", trace: "error", assert: "error",
  count: "info", countReset: "info", group: "info", groupCollapsed: "info", groupEnd: "info",
  time: "info", timeLog: "info", timeEnd: "info", clear: "info",
} as const;

/** Main-process boundary only: business console arguments never reach journal output. */
export function installSafeConsole(options: Options = {}): () => void {
  const target = globalThis.console;
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const write = options.write ?? (line => { process.stderr.write(line); });
  const now = options.now ?? (() => new Date());
  for (const [name, severity] of Object.entries(METHODS)) {
    originals.set(name, Object.getOwnPropertyDescriptor(target, name));
    Object.defineProperty(target, name, { configurable: true, writable: true, enumerable: true,
      value: (...args: unknown[]) => {
        if (name === "assert" && args[0]) return;
        // Do not stringify, inspect, format or even access properties of any argument.
        write(JSON.stringify({ at: now().toISOString(), action: "application.console", outcome: "emitted", severity }) + "\n");
      },
    });
  }
  let restored = false;
  return () => {
    if (restored) return; restored = true;
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(target, name, descriptor);
      else Reflect.deleteProperty(target, name);
    }
  };
}
