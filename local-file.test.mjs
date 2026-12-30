import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { InputRejectedError, MAX_DOCUMENT_BYTES } from "./dist/document-rules.js";
import { hasHiddenSegment, hasSupportedExtension, isInsideDirectory, readLocalDocument } from "./dist/local-file.js";

let root;
const at = (...parts) => path.join(root, ...parts);
const SECRET = "top-secret-content";

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "packforai-mcp-")));
  for (const dir of ["docs", "docs-other", ".hidden/deep", "folder.pdf"]) await mkdir(at(dir), { recursive: true });
  for (const file of ["docs/report.pdf", "docs/REPORT2.PDF", "docs-other/report.pdf", "docs/..notes.pdf"]) await writeFile(at(file), "document");
  for (const file of ["docs/notes.txt", "id_rsa", ".env.json", ".hidden/deep/creds.json"]) await writeFile(at(file), SECRET);
  await symlink(at("id_rsa"), at("docs/link-to-key.pdf"));
  await symlink(at(".hidden/deep/creds.json"), at("docs/link-to-hidden.json"));
  await symlink(at("docs-other/report.pdf"), at("docs/link-outside.pdf"));
  await symlink(at("docs/report.pdf"), at("docs/link-ok"));
  await symlink(at("docs"), at("docs-link"));
});
after(() => rm(root, { recursive: true, force: true }));

async function refused(input, pattern, options) {
  await assert.rejects(readLocalDocument(input, options), (error) => {
    assert.ok(error instanceof InputRejectedError, String(error));
    assert.match(error.message, pattern);
    assert.ok(!error.message.includes(SECRET));
    return true;
  });
}

test("reads supported documents, whatever the letter case, relative or absolute", async () => {
  const { bytes, filename } = await readLocalDocument(at("docs/report.pdf"));
  assert.equal(Buffer.from(bytes).toString(), "document");
  assert.equal(filename, "report.pdf");
  assert.equal((await readLocalDocument(at("docs/REPORT2.PDF"))).filename, "REPORT2.PDF");
  assert.equal((await readLocalDocument(path.relative(process.cwd(), at("docs/report.pdf")))).filename, "report.pdf");
  assert.equal((await readLocalDocument(at("docs/link-ok"))).filename, "report.pdf");
});

test("accepts exactly the server's file types", () => {
  for (const ext of ["pdf", "docx", "pptx", "xlsx", "csv", "json", "PDF", "Json"]) assert.ok(hasSupportedExtension(`/a/b.${ext}`), ext);
  for (const name of ["b.txt", "b.pem", "b", "b.pdf.key", "b.pdf ", "pdf", "b.env"]) assert.ok(!hasSupportedExtension(`/a/${name}`), name);
});

test("refuses other types, folders and missing files", async () => {
  await refused(at("docs/notes.txt"), /Unsupported file type.*PDF/);
  await refused(at("id_rsa"), /Unsupported file type/);
  await refused(at("folder.pdf"), /regular file/);
  await refused(at("docs/missing.pdf"), /not found/);
  await refused("bad\0name.pdf", /not found/);
});

test("refuses a file over the size limit and accepts one at the limit", async () => {
  await writeFile(at("docs/big.pdf"), "");
  await truncate(at("docs/big.pdf"), MAX_DOCUMENT_BYTES + 1); // sparse, takes no disk space
  await refused(at("docs/big.pdf"), /50 MB/);
  await refused(at("docs/report.pdf"), /limit/, { maxBytes: 7 });
  assert.equal((await readLocalDocument(at("docs/report.pdf"), { maxBytes: 8 })).bytes.length, 8);
});

test("refuses hidden files and anything inside hidden folders", async () => {
  await refused(at(".env.json"), /hidden/);
  await refused(at(".hidden/deep/creds.json"), /hidden.*PACKFORAI_ALLOWED_DIRS/);
  await refused(at("docs/../.hidden/deep/creds.json"), /hidden/);
  assert.ok(hasHiddenSegment("C:\\Users\\me\\.aws\\x.json", "\\"));
  assert.ok(!hasHiddenSegment("/Users/me/v1.2/report.final.pdf", "/"));
});

test("judges a symbolic link by the file it points to", async () => {
  await refused(at("docs/link-to-key.pdf"), /Unsupported file type/);
  await refused(at("docs/link-to-hidden.json"), /hidden/);
});

test("PACKFORAI_ALLOWED_DIRS limits reading to the listed folders", async () => {
  const allowedDirs = [at("docs"), at("does-not-exist")].join(path.delimiter);
  assert.equal((await readLocalDocument(at("docs/report.pdf"), { allowedDirs })).filename, "report.pdf");
  assert.equal((await readLocalDocument(at("docs/..notes.pdf"), { allowedDirs })).filename, "..notes.pdf");
  await refused(at("docs-other/report.pdf"), /PACKFORAI_ALLOWED_DIRS/, { allowedDirs }); // shares the "docs" prefix
  await refused(at("docs/link-outside.pdf"), /PACKFORAI_ALLOWED_DIRS/, { allowedDirs });
  await refused(at("docs/../docs-other/report.pdf"), /PACKFORAI_ALLOWED_DIRS/, { allowedDirs });
  await refused(at("docs/notes.txt"), /Unsupported file type/, { allowedDirs });
  // The listed folder may itself be a link.
  assert.equal((await readLocalDocument(at("docs/report.pdf"), { allowedDirs: at("docs-link") })).filename, "report.pdf");
});

test("a listed folder may be hidden; a list without a usable folder allows nothing", async () => {
  assert.equal((await readLocalDocument(at(".hidden/deep/creds.json"), { allowedDirs: at(".hidden") })).filename, "creds.json");
  for (const allowedDirs of [path.delimiter, "docs", "~/Documents", at("does-not-exist")]) {
    await refused(at("docs/report.pdf"), /PACKFORAI_ALLOWED_DIRS/, { allowedDirs });
  }
  await refused(at(".env.json"), /hidden/, { allowedDirs: " " }); // blank counts as unset
});

test("folder comparison uses whole path parts, on Windows too", () => {
  assert.ok(isInsideDirectory("/a/b/c.pdf", "/a/b", path.posix));
  assert.ok(!isInsideDirectory("/a/bc/c.pdf", "/a/b", path.posix));
  assert.ok(!isInsideDirectory("/a/b", "/a/b", path.posix));
  assert.ok(isInsideDirectory("/a/c.pdf", "/", path.posix));
  assert.ok(isInsideDirectory("C:\\a\\b\\c.pdf", "C:\\a\\b", path.win32));
  assert.ok(!isInsideDirectory("C:\\a\\bc\\c.pdf", "C:\\a\\b", path.win32));
  assert.ok(!isInsideDirectory("D:\\a\\b\\c.pdf", "C:\\a\\b", path.win32));
});
