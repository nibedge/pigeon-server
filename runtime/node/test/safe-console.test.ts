import test from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { installSafeConsole } from "../safe-console";

test("business console never serializes secret URLs, error messages, content or object hooks", () => {
  const original = console.error; const output: string[] = []; let inspected = 0;
  const privateValue = "https://synthetic.example/private-message?token=SECRET-TEST-TOKEN";
  const hostile = { toJSON() { inspected++; return privateValue; }, toString() { inspected++; return privateValue; }, [inspect.custom]() { inspected++; return privateValue; } };
  const restore = installSafeConsole({ write: line => { output.push(line); }, now: () => new Date("2026-11-20T00:00:00Z") });
  try {
    console.error("watch failed", new Error(privateValue), hostile);
    console.warn("callback %s %o", privateValue, hostile);
    console.log({ message: "PRIVATE-MESSAGE-CONTENT", authorization: "Bearer SECRET" });
    console.info(privateValue); console.debug(hostile); console.trace(new Error(privateValue));
    console.dir(hostile); console.table([hostile]); console.assert(false, privateValue); console.assert(true, privateValue);
  } finally { restore(); restore(); }
  assert.equal(console.error, original); assert.equal(inspected, 0); assert.equal(output.length, 9);
  for (const line of output) {
    const value = JSON.parse(line);
    assert.deepEqual(Object.keys(value).sort(), ["action", "at", "outcome", "severity"]);
    assert.equal(value.action, "application.console"); assert.equal(value.outcome, "emitted");
    assert.ok(["info", "debug", "warning", "error"].includes(value.severity));
  }
  assert.doesNotMatch(output.join(""), /synthetic\.example|private-message|SECRET|PRIVATE-MESSAGE|watch failed|callback|Error/);
});

test("importing runtime as a module does not modify the caller's console", async () => {
  const original = console.warn;
  await import("../server");
  assert.equal(console.warn, original);
});
