import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deflateRawSync, deflateSync } from "node:zlib";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_EXTRACTED_TEXT_CHARS,
  RuntimeError,
  sanitizeFileName,
  sanitizeRelativePath,
} from "@pba/contracts/workbench";
import { extractFileText } from "./file-extract.ts";
import { resolveConfinedPath, WorkspaceFiles, WorkspaceRegistry } from "./workspace-fs.ts";

function buildZip(entries: { name: string; data: Buffer; compress?: boolean }[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.compress ? 8 : 0;
    const payload = entry.compress ? deflateRawSync(entry.data) : entry.data;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function buildFlatePdf(contentStreams: string[]): Buffer {
  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  contentStreams.forEach((content, index) => {
    const compressed = deflateSync(Buffer.from(content, "latin1"));
    chunks.push(
      Buffer.from(
        `${index + 1} 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`,
        "latin1",
      ),
      compressed,
      Buffer.from("\nendstream\nendobj\n", "latin1"),
    );
  });
  chunks.push(Buffer.from("%%EOF\n", "latin1"));
  return Buffer.concat(chunks);
}

test("WorkspaceRegistry handles default workspace, CRUD, persistence, and isolation", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "pba-ws-registry-"));
  const externalDir = join(baseDir, "custom-external");
  try {
    const dataDir = join(baseDir, "data");
    const defaultId = "11111111-1111-4111-8111-111111111111";
    const registry = new WorkspaceRegistry({ dataDir, defaultWorkspaceId: defaultId });

    const initial = await registry.list();
    assert.equal(initial.length, 1);
    assert.equal(initial[0]?.id, defaultId);
    assert.equal(initial[0]?.isDefault, true);
    assert.ok(initial[0]?.rootPath.endsWith("/workspaces/default"));

    const registryStat = await stat(join(dataDir, "workspaces.json"));
    assert.equal(registryStat.mode & 0o777, 0o600);

    const managed = await registry.create({ name: "Research Project" });
    assert.equal(managed.name, "Research Project");
    assert.equal(managed.isDefault, undefined);

    const custom = await registry.create({ name: "External Repo", rootPath: externalDir });
    assert.equal(custom.name, "External Repo");
    assert.ok((await stat(custom.rootPath)).isDirectory());

    const reloaded = new WorkspaceRegistry({ dataDir, defaultWorkspaceId: defaultId });
    const all = await reloaded.list();
    assert.equal(all.length, 3);
    assert.equal((await reloaded.get(managed.id))?.name, "Research Project");

    const filesA = await reloaded.files(defaultId);
    const filesB = await reloaded.files(managed.id);
    await filesA.writeArtifact("notes.md", "workspace-a-secret");
    await filesB.writeArtifact("notes.md", "workspace-b-data");
    assert.equal(await filesA.readTextFile("artifacts/notes.md"), "workspace-a-secret");
    assert.equal(await filesB.readTextFile("artifacts/notes.md"), "workspace-b-data");

    await assert.rejects(
      () => reloaded.remove(defaultId),
      (error: unknown) =>
        error instanceof RuntimeError && error.message === "cannot_remove_default_workspace",
    );

    assert.equal(await reloaded.remove(managed.id), true);
    assert.equal(await reloaded.get(managed.id), null);
    assert.equal((await reloaded.list()).length, 2);
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("WorkspaceRegistry.rename persists custom and default workspace renames and validates inputs", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "pba-ws-rename-"));
  try {
    const dataDir = join(baseDir, "data");
    const defaultId = "11111111-1111-4111-8111-111111111111";
    const registry = new WorkspaceRegistry({ dataDir, defaultWorkspaceId: defaultId });
    const created = await registry.create({ name: "Old Project" });

    const renamedCustom = await registry.rename(created.id, "  Renamed Project  ");
    assert.equal(renamedCustom.name, "Renamed Project");
    assert.equal(renamedCustom.rootPath, created.rootPath);

    const renamedDefault = await registry.rename(defaultId, "主工作区");
    assert.equal(renamedDefault.name, "主工作区");
    assert.equal(renamedDefault.isDefault, true);

    const reloaded = new WorkspaceRegistry({ dataDir, defaultWorkspaceId: defaultId });
    assert.equal((await reloaded.get(created.id))?.name, "Renamed Project");
    const reloadedDefault = await reloaded.get(defaultId);
    assert.equal(reloadedDefault?.name, "主工作区");
    assert.equal(reloadedDefault?.isDefault, true);

    await assert.rejects(
      () => reloaded.rename(created.id, "   "),
      (error: unknown) =>
        error instanceof RuntimeError &&
        error.message === "invalid_workspace_name" &&
        error.statusCode === 400,
    );
    await assert.rejects(
      () => reloaded.rename("missing-workspace-id", "Valid Name"),
      (error: unknown) =>
        error instanceof RuntimeError && error.message === "workspace_not_found" && error.statusCode === 404,
    );
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("SessionWorkspaceFiles strictly isolates artifacts and uploads per conversation and preserves legacy scope", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "pba-ws-session-files-"));
  try {
    const wsFiles = new WorkspaceFiles(baseDir, "ws-iso");
    const convA = "11111111-1111-4111-8111-111111111111";
    const convB = "22222222-2222-4222-8222-222222222222";
    const sessionA = wsFiles.forConversation(convA);
    const sessionB = wsFiles.forConversation(convB);

    // Pre-existing legacy workspace-level artifact
    await wsFiles.writeArtifact("legacy.md", "legacy workspace report");

    const artA = await sessionA.writeArtifact("report.md", "Session A report");
    assert.equal(artA.path, "artifacts/report.md");
    assert.equal(artA.workspaceRelativePath, `sessions/${convA}/artifacts/report.md`);

    const nestedA = await sessionA.writeArtifact("tables/prices.csv", "item,price\nA,100\n");
    assert.equal(nestedA.path, "tables/prices.csv");

    const artB = await sessionB.writeArtifact("report.md", "Session B secret");
    assert.equal(artB.workspaceRelativePath, `sessions/${convB}/artifacts/report.md`);

    const uploadA = await sessionA.saveAttachment({
      name: "a-notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Upload for A", "utf8"),
    });
    const uploadB = await sessionB.saveAttachment({
      name: "b-notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Upload for B", "utf8"),
    });
    const uploadAFileName = uploadA.relativePath.split("/").at(-1) ?? "";
    const uploadBFileName = uploadB.relativePath.split("/").at(-1) ?? "";

    // Session A sees only Session A's artifacts and uploads.
    const listedA = await sessionA.listFiles();
    assert.deepEqual(
      listedA.map((entry) => ({
        path: entry.path,
        workspaceRelativePath: entry.workspaceRelativePath,
        kind: entry.kind,
      })),
      [
        {
          path: "artifacts/report.md",
          workspaceRelativePath: `sessions/${convA}/artifacts/report.md`,
          kind: "artifact",
        },
        {
          path: "tables/prices.csv",
          workspaceRelativePath: `sessions/${convA}/tables/prices.csv`,
          kind: "artifact",
        },
        {
          path: `uploads/${uploadAFileName}`,
          workspaceRelativePath: `uploads/${convA}/${uploadAFileName}`,
          kind: "upload",
        },
      ],
    );

    // Session B sees only Session B's files.
    const listedB = await sessionB.listFiles();
    assert.deepEqual(
      listedB.map((entry) => entry.path),
      ["artifacts/report.md", `uploads/${uploadBFileName}`],
    );

    // Reading works for session artifacts, session uploads, and backward-compatible workspace-relative aliases.
    assert.equal(await sessionA.readTextFile("artifacts/report.md"), "Session A report");
    assert.equal(await sessionA.readTextFile(`sessions/${convA}/artifacts/report.md`), "Session A report");
    assert.equal(await sessionA.readTextFile(`uploads/${uploadAFileName}`), "Upload for A");
    assert.equal(await sessionA.readTextFile(uploadA.relativePath), "Upload for A");
    assert.equal(await sessionB.readTextFile("artifacts/report.md"), "Session B secret");

    // Cross-session access, manifest.json, and traversal are strictly forbidden.
    for (const forbidden of [
      `sessions/${convB}/artifacts/report.md`,
      `uploads/${convB}/${uploadBFileName}`,
      "uploads/manifest.json",
      `uploads/${convA}/manifest.json`,
      "../legacy.md",
      `../../sessions/${convB}/artifacts/report.md`,
    ]) {
      await assert.rejects(
        () => sessionA.readTextFile(forbidden),
        (error: unknown) => error instanceof RuntimeError && error.statusCode === 403,
        forbidden,
      );
      await assert.rejects(
        () => sessionA.resolveDownload(forbidden),
        (error: unknown) => error instanceof RuntimeError && error.statusCode === 403,
        forbidden,
      );
    }

    // Write guards: uploads readonly & sessions prefix forbidden.
    await assert.rejects(
      () => sessionA.writeArtifact("uploads/forged.txt", "no"),
      (error: unknown) => error instanceof RuntimeError && error.message === "workspace_uploads_readonly",
    );
    await assert.rejects(
      () => sessionA.writeArtifact(`sessions/${convB}/pwn.txt`, "no"),
      (error: unknown) => error instanceof RuntimeError && error.statusCode === 403,
    );

    // Delete artifact works, rejects uploads, and returns false when missing.
    assert.equal(await sessionA.deleteArtifact("tables/prices.csv"), true);
    assert.equal(await sessionA.deleteArtifact("tables/prices.csv"), false);
    await assert.rejects(
      () => sessionA.deleteArtifact(`uploads/${uploadAFileName}`),
      (error: unknown) => error instanceof RuntimeError && error.message === "workspace_uploads_readonly",
    );

    // Legacy workspace scope lists only pre-existing workspace-level files, excluding sessions/ and uploads/.
    const legacyFiles = await wsFiles.listFiles(undefined, { scope: "legacy" });
    assert.deepEqual(
      legacyFiles.map((entry) => entry.path),
      ["artifacts/legacy.md"],
    );
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("path confinement blocks traversal, absolute paths, NUL bytes, and symlink escapes", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "pba-ws-confinement-"));
  try {
    const workspaceRoot = join(baseDir, "workspace");
    const outsideDir = join(baseDir, "outside");
    await mkdir(workspaceRoot, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    const outsideSecret = join(outsideDir, "secret.txt");
    await writeFile(outsideSecret, "TOP_SECRET", "utf8");

    for (const badPath of [
      "../etc/passwd",
      "artifacts/../../etc/passwd",
      "/etc/passwd",
      "C:\\Windows\\System32\\cmd.exe",
      "notes\0.txt",
      "",
      ".",
      "..",
    ]) {
      assert.throws(
        () => sanitizeRelativePath(badPath),
        (error: unknown) =>
          error instanceof RuntimeError &&
          error.message === "workspace_path_forbidden" &&
          error.statusCode === 403,
        badPath,
      );
      await assert.rejects(
        () => resolveConfinedPath(workspaceRoot, badPath),
        (error: unknown) =>
          error instanceof RuntimeError &&
          error.message === "workspace_path_forbidden" &&
          error.statusCode === 403,
        badPath,
      );
    }

    await symlink(outsideSecret, join(workspaceRoot, "leak.txt"));
    await symlink(outsideDir, join(workspaceRoot, "leak-dir"));
    await symlink(join(outsideDir, "does-not-exist.txt"), join(workspaceRoot, "dangling.txt"));

    const files = new WorkspaceFiles(workspaceRoot, "ws-1");
    for (const escaped of ["leak.txt", "leak-dir/secret.txt", "dangling.txt"]) {
      await assert.rejects(
        () => resolveConfinedPath(workspaceRoot, escaped),
        (error: unknown) =>
          error instanceof RuntimeError &&
          error.message === "workspace_path_forbidden" &&
          error.statusCode === 403,
        escaped,
      );
    }

    await assert.rejects(
      () => files.readTextFile("leak.txt"),
      (error: unknown) => error instanceof RuntimeError && error.statusCode === 403,
    );
    await assert.rejects(
      () => files.writeArtifact("leak-dir/pwn.txt", "bad"),
      (error: unknown) => error instanceof RuntimeError && error.statusCode === 403,
    );
    await assert.rejects(
      () => files.writeArtifact("uploads/forged.txt", "bad"),
      (error: unknown) => error instanceof RuntimeError && error.message === "workspace_uploads_readonly",
    );
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("WorkspaceFiles supports writeArtifact, listFiles, readTextFile, and resolveDownload", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "pba-ws-files-"));
  try {
    const files = new WorkspaceFiles(baseDir, "ws-files");

    const writtenDefault = await files.writeArtifact("summary.md", "# Report\nLine 2\nLine 3");
    assert.equal(writtenDefault.path, "artifacts/summary.md");
    assert.equal(writtenDefault.size, Buffer.byteLength("# Report\nLine 2\nLine 3", "utf8"));

    const writtenNested = await files.writeArtifact("tables/jobs.csv", "company,role\nAcme,Engineer\n");
    assert.equal(writtenNested.path, "tables/jobs.csv");

    await mkdir(join(baseDir, ".git"), { recursive: true });
    await writeFile(join(baseDir, ".git", "HEAD"), "ref: refs/heads/main\n");
    await mkdir(join(baseDir, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(baseDir, "node_modules", "pkg", "index.js"), "export {};");
    await writeFile(join(baseDir, ".env"), "SECRET=1");

    const listed = await files.listFiles();
    assert.deepEqual(
      listed.map((entry) => ({ path: entry.path, kind: entry.kind })),
      [
        { path: "artifacts/summary.md", kind: "artifact" },
        { path: "tables/jobs.csv", kind: "artifact" },
      ],
    );

    const listedSub = await files.listFiles("tables");
    assert.equal(listedSub.length, 1);
    assert.equal(listedSub[0]?.path, "tables/jobs.csv");

    assert.equal(await files.readTextFile("artifacts/summary.md", 0, 8), "# Report");
    assert.equal(await files.readTextFile("artifacts/summary.md", 9, 6), "Line 2");

    const download = await files.resolveDownload("tables/jobs.csv");
    assert.equal(download.name, "jobs.csv");
    assert.equal(download.mimeType, "text/csv; charset=utf-8");
    assert.equal(await readFile(download.absolutePath, "utf8"), "company,role\nAcme,Engineer\n");
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("extractFileText parses TXT, synthetic DOCX, FlateDecode PDF, images, and bounds output", async () => {
  const txt = await extractFileText(Buffer.from("\uFEFFHello\r\nWorld\n", "utf8"), "notes.txt", "text/plain");
  assert.equal(txt, "Hello\nWorld");

  const huge = "A".repeat(MAX_EXTRACTED_TEXT_CHARS + 5000);
  const bounded = await extractFileText(Buffer.from(huge, "utf8"), "huge.md", "text/markdown");
  assert.equal(bounded.length, MAX_EXTRACTED_TEXT_CHARS);

  const documentXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    "<w:body>",
    "<w:p><w:r><w:t>Alice Chen &amp; Partners</w:t></w:r></w:p>",
    "<w:p><w:r><w:t>Role:</w:t><w:tab/><w:t>Staff Engineer &lt;AI&gt;</w:t></w:r></w:p>",
    "<w:p><w:r><w:t>&#x7B80;&#x5386;</w:t></w:r></w:p>",
    "</w:body></w:document>",
  ].join("");
  const docxBuffer = buildZip([
    { name: "[Content_Types].xml", data: Buffer.from("<Types/>", "utf8"), compress: true },
    { name: "word/document.xml", data: Buffer.from(documentXml, "utf8"), compress: true },
  ]);
  const docxText = await extractFileText(
    docxBuffer,
    "resume.docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  assert.match(docxText, /Alice Chen & Partners/);
  assert.match(docxText, /Role:\tStaff Engineer <AI>/);
  assert.match(docxText, /简历/);

  const pdfBuffer = buildFlatePdf([
    "BT /F1 12 Tf 72 720 Td (Alice Resume) Tj 0 -18 Td [(Senior) -220 (Engineer)] TJ 0 -18 Td <FEFF4F60597D> Tj ET",
  ]);
  const pdfText = await extractFileText(pdfBuffer, "resume.pdf", "application/pdf");
  assert.match(pdfText, /Alice Resume/);
  assert.match(pdfText, /Senior Engineer/);
  assert.match(pdfText, /你好/);

  const imageNotice = await extractFileText(Buffer.from([0x89, 0x50, 0x4e, 0x47]), "photo.png", "image/png");
  assert.equal(imageNotice, "[Image attachment: photo.png, 4 bytes]");

  assert.equal(await extractFileText(Buffer.from("not-a-valid-zip"), "broken.docx", ""), "");
  assert.equal(await extractFileText(Buffer.from("%PDF-broken-binary\x00\xff"), "broken.pdf", ""), "");
});

test("WorkspaceFiles saves, lists, resolves, and deletes conversation attachments safely", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "pba-ws-attachments-"));
  try {
    const files = new WorkspaceFiles(baseDir, "ws-att");
    const convA = "conv-aaaa-1111";
    const convB = "conv-bbbb-2222";

    assert.equal(sanitizeFileName("../../My Resume?.pdf"), "My Resume_.pdf");
    assert.equal(sanitizeFileName("张三_简历 2026.pdf"), "张三_简历 2026.pdf");

    const pdfBuf = buildFlatePdf(["BT (Alice Resume) Tj ET"]);
    const expectedSha = createHash("sha256").update(pdfBuf).digest("hex");

    const saved = await files.saveAttachment(convA, {
      name: "../../Alice Resume?.pdf",
      mimeType: "application/pdf",
      buffer: pdfBuf,
    });
    assert.equal(saved.workspaceId, "ws-att");
    assert.equal(saved.conversationId, convA);
    assert.equal(saved.name, "Alice Resume_.pdf");
    assert.equal(saved.size, pdfBuf.length);
    assert.equal(saved.sha256, expectedSha);
    assert.match(saved.relativePath, /^uploads\/conv-aaaa-1111\/.+Alice Resume_\.pdf$/);
    assert.match(saved.extractedText, /Alice Resume/);

    const manifestRaw = await readFile(join(baseDir, "uploads", convA, "manifest.json"), "utf8");
    const manifest = JSON.parse(manifestRaw) as { id: string }[];
    assert.equal(manifest.length, 1);
    assert.equal(manifest[0]?.id, saved.id);

    const listedFiles = await files.listFiles();
    assert.equal(listedFiles.length, 1);
    assert.equal(listedFiles[0]?.kind, "upload");
    assert.equal(listedFiles[0]?.path, saved.relativePath);

    assert.equal((await files.listAttachments(convA)).length, 1);
    assert.equal((await files.listAttachments(convB)).length, 0);

    const resolved = await files.resolveAttachmentPath(convA, saved.id);
    assert.ok(resolved);
    assert.equal(resolved.attachment.id, saved.id);
    assert.equal(resolved.size, pdfBuf.length);
    assert.equal(await files.resolveAttachmentPath(convB, saved.id), null);

    assert.equal(await files.readTextFile(saved.relativePath), "Alice Resume");

    assert.equal(await files.deleteAttachment(convA, saved.id), true);
    assert.equal(await files.deleteAttachment(convA, saved.id), false);
    assert.equal((await files.listAttachments(convA)).length, 0);
    assert.equal(await files.resolveAttachmentPath(convA, saved.id), null);

    await assert.rejects(
      () =>
        files.saveAttachment(convA, {
          name: "too-big.txt",
          buffer: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1),
        }),
      (error: unknown) =>
        error instanceof RuntimeError && error.message === "attachment_too_large" && error.statusCode === 413,
    );
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});
