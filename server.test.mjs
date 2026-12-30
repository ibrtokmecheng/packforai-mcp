// Runs the built server over stdio against a local stand-in for the PackForAI API.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("refused inputs never reach the API; an accepted file keeps the result format", async (t) => {
  const requests = [];
  const api = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    req.resume().on("end", () => {
      const body = req.method === "POST"
        ? { id: "job1" }
        : { status: "completed", markdown: "# Hello", tokens: { actualOriginal: 100, actualCompact: 80, sizeChangePercent: -20 } };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
  });
  await new Promise((done) => api.listen(0, "127.0.0.1", done));
  const dir = await mkdtemp(path.join(tmpdir(), "packforai-mcp-"));
  const client = new Client({ name: "test", version: "0" });
  t.after(async () => {
    await client.close();
    api.close();
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(path.join(dir, "report.pdf"), "document");
  await writeFile(path.join(dir, ".secret.json"), "top-secret-content");
  const appData = path.join(dir, process.platform === "win32" ? "AppData" : "Library", "Application Support", "Some App");
  await mkdir(appData, { recursive: true });
  await writeFile(path.join(appData, "x.json"), "top-secret-content");

  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("./dist/index.js", import.meta.url))],
    env: { PACKFORAI_API_KEY: "fake-key-for-tests", PACKFORAI_BASE_URL: `http://127.0.0.1:${api.address().port}`, HOME: dir, USERPROFILE: dir },
    stderr: "ignore"
  }));
  const convert = (args) => client.callTool({ name: "convert_document", arguments: args });

  for (const args of [
    { path: "/etc/hosts" },
    { path: dir },
    { path: path.join(dir, ".secret.json") },
    ...(process.platform === "linux" ? [] : [{ path: path.join(appData, "x.json") }]), // Linux has no such folder
    { path: path.join(dir, ".secret.json"), url: "https://example.com/a.pdf" }, // a refused path does not fall back to the URL
    { url: `http://127.0.0.1:${api.address().port}/x.pdf` },
    { url: `https://127.0.0.1:${api.address().port}/x.pdf` },
    { url: "https://localhost/x.pdf" }
  ]) {
    const result = await convert(args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.ok(!result.content[0].text.includes("top-secret-content"));
  }
  assert.deepEqual(requests, []);

  const result = await convert({ path: path.join(dir, "report.pdf") });
  assert.ok(!result.isError);
  assert.equal(result.content[0].text, 'Converted "report.pdf": 100 to 80 tokens (20% fewer).\n\n# Hello');
  assert.deepEqual(requests, ["POST /convert", "GET /jobs/job1"]);
});
