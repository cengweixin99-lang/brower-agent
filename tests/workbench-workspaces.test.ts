import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { workbenchServer } from "../apps/api/src/workbench/server.ts";
import { loadUpload } from "../apps/browser-worker/src/workbench/form-execution.ts";
import { LocalOrchestrator } from "../apps/worker/src/workbench/local-orchestrator.ts";
import { chromium, WorkspacePage } from "../packages/browser/src/workbench.ts";
import {
  type Action,
  type BrowserAction,
  type Conversation,
  type ConversationAttachment,
  type ConversationView,
  type Execution,
  RuntimeError,
  type SessionFilesResponse,
  type WorkspaceDir,
  type WorkspaceFileEntry,
  type WorkspaceTreeResponse,
} from "../packages/contracts/src/workbench/index.ts";
import { SqliteWorkbenchStore } from "../packages/persistence/src/workbench/sqlite-store.ts";
import { workbenchPermission } from "../packages/policy/src/workbench.ts";
import { Runtime, WorkspaceRegistry } from "../packages/runtime/src/index.ts";

function buildSyntheticPdf(text: string): Buffer {
  const escaped = text.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const pdf = [
    "%PDF-1.4",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >> endobj",
    `4 0 obj << /Length ${Buffer.byteLength(stream, "utf8")} >> stream\n${stream}\nendstream endobj`,
    "%%EOF",
  ].join("\n");
  return Buffer.from(pdf, "utf8");
}

test("multi-workspace isolation, attachments API, workspace downloads, and deletion guards", async () => {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "pba-ws-api-"));
  const defaultWorkspaceId = "00000000-0000-4000-8000-000000000001";
  const store = new SqliteWorkbenchStore(path.join(tmpDir, "workbench.db"));
  await store.initialize();
  const defaultRuntime = new Runtime(store, defaultWorkspaceId, randomUUID);
  const registry = new WorkspaceRegistry({
    dataDir: path.join(tmpDir, "data"),
    defaultWorkspaceId,
  });
  const server = workbenchServer(defaultRuntime, undefined, undefined, undefined, { registry });
  try {
    // 1. Default workspace is always present.
    const initialWorkspaces = await server.inject({ method: "GET", url: "/workspaces" });
    assert.equal(initialWorkspaces.statusCode, 200);
    const initialBody = initialWorkspaces.json() as {
      workspaces: WorkspaceDir[];
      defaultWorkspaceId: string;
    };
    assert.equal(initialBody.defaultWorkspaceId, defaultWorkspaceId);
    assert.equal(initialBody.workspaces.length, 1);
    assert.equal(initialBody.workspaces[0]?.id, defaultWorkspaceId);

    // 2. Create two isolated workspaces and verify automatic default profile seeding.
    const createA = await server.inject({
      method: "POST",
      url: "/workspaces",
      payload: { name: "工作区 Alpha" },
    });
    assert.equal(createA.statusCode, 201);
    const wsA = createA.json() as WorkspaceDir;

    const createB = await server.inject({
      method: "POST",
      url: "/workspaces",
      payload: { name: "工作区 Beta" },
    });
    assert.equal(createB.statusCode, 201);
    const wsB = createB.json() as WorkspaceDir;

    const profilesA = (
      await server.inject({
        method: "GET",
        url: "/profiles",
        headers: { "x-pba-workspace-id": wsA.id },
      })
    ).json() as { id: string; name: string }[];
    const profilesB = (
      await server.inject({
        method: "GET",
        url: `/profiles?workspaceId=${encodeURIComponent(wsB.id)}`,
      })
    ).json() as { id: string; name: string }[];
    assert.equal(profilesA.length, 1);
    assert.equal(profilesA[0]?.name, "默认身份");
    assert.equal(profilesB.length, 1);
    assert.equal(profilesB[0]?.name, "默认身份");
    assert.notEqual(profilesA[0]?.id, profilesB[0]?.id);

    // 3. Create isolated conversations in each workspace and verify strict scoping.
    const convARes = await server.inject({
      method: "POST",
      url: "/conversations",
      headers: { "x-pba-workspace-id": wsA.id },
      payload: {
        commandId: randomUUID(),
        expectedVersion: 0,
        profileId: profilesA[0]?.id,
        title: "Alpha 对话",
      },
    });
    assert.equal(convARes.statusCode, 200);
    const convAId = (convARes.json() as { id: string }).id;

    const convBRes = await server.inject({
      method: "POST",
      url: "/conversations",
      headers: { "x-pba-workspace-id": wsB.id },
      payload: {
        commandId: randomUUID(),
        expectedVersion: 0,
        profileId: profilesB[0]?.id,
        title: "Beta 对话",
      },
    });
    assert.equal(convBRes.statusCode, 200);
    const convBId = (convBRes.json() as { id: string }).id;

    const listA = (
      await server.inject({
        method: "GET",
        url: "/conversations",
        headers: { "x-pba-workspace-id": wsA.id },
      })
    ).json() as { id: string; title: string }[];
    const listB = (
      await server.inject({
        method: "GET",
        url: "/conversations",
        headers: { "x-pba-workspace-id": wsB.id },
      })
    ).json() as { id: string; title: string }[];
    const listDefault = (await server.inject({ method: "GET", url: "/conversations" })).json() as {
      id: string;
    }[];

    assert.deepEqual(
      listA.map((c) => c.id),
      [convAId],
    );
    assert.deepEqual(
      listB.map((c) => c.id),
      [convBId],
    );
    assert.equal(listDefault.length, 0);

    // Cross-workspace conversation view must be rejected as 404.
    const crossView = await server.inject({
      method: "GET",
      url: `/conversations/${convBId}`,
      headers: { "x-pba-workspace-id": wsA.id },
    });
    assert.equal(crossView.statusCode, 404);

    // handoff-status resolves conversations in non-default workspaces even without x-pba-workspace-id header.
    const handoffNoHeader = await server.inject({
      method: "GET",
      url: `/conversations/${convAId}/handoff-status?image=0`,
    });
    assert.equal(handoffNoHeader.statusCode, 200);
    assert.equal((handoffNoHeader.json() as { url: string }).url, "about:blank");

    // 4. Conversation attachments upload (TXT + PDF), view hydration, and deletion.
    const txtContent = "Candidate: Alice Chen\nRole: Staff Engineer";
    const uploadTxt = await server.inject({
      method: "POST",
      url: `/conversations/${convAId}/attachments`,
      headers: { "x-pba-workspace-id": wsA.id },
      payload: {
        name: "notes.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from(txtContent, "utf8").toString("base64"),
      },
    });
    assert.equal(uploadTxt.statusCode, 201);
    const txtAttachment = uploadTxt.json() as ConversationAttachment;
    assert.equal(txtAttachment.name, "notes.txt");
    assert.equal(txtAttachment.workspaceId, wsA.id);
    assert.equal(txtAttachment.conversationId, convAId);
    assert.match(txtAttachment.extractedText, /Alice Chen/);

    const pdfBuffer = buildSyntheticPdf("Alice Resume PDF 2026");
    const uploadPdf = await server.inject({
      method: "POST",
      url: `/conversations/${convAId}/attachments`,
      headers: { "x-pba-workspace-id": wsA.id },
      payload: {
        name: "resume.pdf",
        mimeType: "application/pdf",
        dataBase64: pdfBuffer.toString("base64"),
      },
    });
    assert.equal(uploadPdf.statusCode, 201);
    const pdfAttachment = uploadPdf.json() as ConversationAttachment;
    assert.equal(pdfAttachment.mimeType, "application/pdf");
    assert.match(pdfAttachment.extractedText, /Alice Resume PDF 2026/);

    // Invalid base64 rejected with 400.
    const badBase64 = await server.inject({
      method: "POST",
      url: `/conversations/${convAId}/attachments`,
      headers: { "x-pba-workspace-id": wsA.id },
      payload: {
        name: "broken.txt",
        dataBase64: "not-valid-base64!!!",
      },
    });
    assert.equal(badBase64.statusCode, 400);

    // GET /conversations/:id includes attachments with extractedText.
    const viewARes = await server.inject({
      method: "GET",
      url: `/conversations/${convAId}`,
      headers: { "x-pba-workspace-id": wsA.id },
    });
    assert.equal(viewARes.statusCode, 200);
    const viewA = viewARes.json() as ConversationView;
    assert.equal(viewA.attachments?.length, 2);
    assert.ok(viewA.attachments?.some((a) => a.id === pdfAttachment.id && a.extractedText.includes("Alice")));

    // GET /conversations/:id/attachments lists both.
    const listAttachments = (
      await server.inject({
        method: "GET",
        url: `/conversations/${convAId}/attachments`,
        headers: { "x-pba-workspace-id": wsA.id },
      })
    ).json() as { attachments: ConversationAttachment[] };
    assert.equal(listAttachments.attachments.length, 2);

    // Delete TXT attachment and verify only PDF remains.
    const delTxt = await server.inject({
      method: "DELETE",
      url: `/conversations/${convAId}/attachments/${txtAttachment.id}`,
      headers: { "x-pba-workspace-id": wsA.id },
    });
    assert.equal(delTxt.statusCode, 200);
    assert.deepEqual(delTxt.json(), { ok: true });

    const afterDel = (
      await server.inject({
        method: "GET",
        url: `/conversations/${convAId}/attachments`,
        headers: { "x-pba-workspace-id": wsA.id },
      })
    ).json() as { attachments: ConversationAttachment[] };
    assert.deepEqual(
      afterDel.attachments.map((a) => a.id),
      [pdfAttachment.id],
    );

    // 5. Workspace artifact write, listing, download, and path traversal rejection.
    const wsAFiles = await registry.files(wsA.id);
    const written = await wsAFiles.writeArtifact("report.md", "# Summary\nWorkspace A report.");
    assert.equal(written.path, "artifacts/report.md");

    const filesRes = await server.inject({
      method: "GET",
      url: `/workspaces/${wsA.id}/files`,
    });
    assert.equal(filesRes.statusCode, 200);
    const filesBody = filesRes.json() as { workspace: WorkspaceDir; files: WorkspaceFileEntry[] };
    assert.equal(filesBody.workspace.id, wsA.id);
    assert.ok(filesBody.files.some((f) => f.path === "artifacts/report.md" && f.kind === "artifact"));
    assert.ok(filesBody.files.some((f) => f.kind === "upload" && f.name.endsWith("resume.pdf")));

    const downloadRes = await server.inject({
      method: "GET",
      url: `/workspaces/${wsA.id}/files/download?path=${encodeURIComponent("artifacts/report.md")}`,
    });
    assert.equal(downloadRes.statusCode, 200);
    assert.match(String(downloadRes.headers["content-disposition"]), /^attachment;/);
    assert.equal(downloadRes.headers["x-content-type-options"], "nosniff");
    assert.equal(downloadRes.body, "# Summary\nWorkspace A report.");

    // Traversal and absolute paths must be blocked with 403.
    const traversalRes = await server.inject({
      method: "GET",
      url: `/workspaces/${wsA.id}/files/download?path=${encodeURIComponent("../../etc/passwd")}`,
    });
    assert.equal(traversalRes.statusCode, 403);

    const absoluteRes = await server.inject({
      method: "GET",
      url: `/workspaces/${wsA.id}/files/download?path=${encodeURIComponent("/etc/passwd")}`,
    });
    assert.equal(absoluteRes.statusCode, 403);

    const missingPathRes = await server.inject({
      method: "GET",
      url: `/workspaces/${wsA.id}/files/download`,
    });
    assert.equal(missingPathRes.statusCode, 400);

    // 6. Verify loadUpload authorizes uploaded conversation attachments via WorkspaceFiles.
    const fakeWorkspacePage = {} as WorkspacePage;
    const dummyExecution = {
      run: {
        id: randomUUID(),
        workspaceId: wsA.id,
        conversationId: convAId,
        sessionId: randomUUID(),
        goal: "Upload resume",
        status: "running",
        reason: null,
        epoch: 1,
        summary: "",
        error: null,
        steps: 0,
        control: null,
        restoreCheckpoint: false,
      },
    } as Execution;
    const uploadAction = {
      request: {
        type: "upload_file",
        fileId: pdfAttachment.id,
        target: {
          observationId: randomUUID(),
          documentId: randomUUID(),
          frameId: randomUUID(),
          elementId: "file-input-1",
        },
      },
    } as Action;
    await loadUpload(fakeWorkspacePage, dummyExecution, uploadAction, wsAFiles);
    assert.equal(fakeWorkspacePage.upload?.file.id, pdfAttachment.id);
    assert.equal(fakeWorkspacePage.upload?.file.name, "resume.pdf");
    assert.deepEqual(fakeWorkspacePage.upload?.buffer, pdfBuffer);

    await assert.rejects(
      () =>
        loadUpload(
          fakeWorkspacePage,
          dummyExecution,
          {
            ...uploadAction,
            request: { ...uploadAction.request, fileId: randomUUID() },
          } as Action,
          wsAFiles,
        ),
      (error: unknown) => error instanceof RuntimeError && error.message === "attachment_not_authorized",
    );

    // 7. Workspace deletion guards: default workspace -> 409; workspace with active run -> 409; idle -> 200.
    const deleteDefault = await server.inject({
      method: "DELETE",
      url: `/workspaces/${defaultWorkspaceId}`,
    });
    assert.equal(deleteDefault.statusCode, 409);

    // Start an active (queued) run in Workspace A.
    const sendMsg = await server.inject({
      method: "POST",
      url: `/conversations/${convAId}/messages`,
      headers: { "x-pba-workspace-id": wsA.id },
      payload: {
        commandId: randomUUID(),
        expectedVersion: 1,
        text: "总结已上传的简历",
      },
    });
    assert.equal(sendMsg.statusCode, 200);
    const activeRunId = (sendMsg.json() as { id: string }).id;

    const deleteActive = await server.inject({
      method: "DELETE",
      url: `/workspaces/${wsA.id}`,
    });
    assert.equal(deleteActive.statusCode, 409);

    // Verify LocalOrchestrator with multi-workspace runtimes drains the non-default workspace outbox.
    const executedRuns: string[] = [];
    const wsARuntime = new Runtime(store, wsA.id, randomUUID);
    const orchestrator = new LocalOrchestrator({
      runtime: defaultRuntime,
      runtimes: async () => [defaultRuntime, wsARuntime],
      executeRun: async (runId) => {
        executedRuns.push(runId);
        return "end";
      },
      pollIntervalMs: 50,
    });
    orchestrator.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 120));
    } finally {
      await orchestrator.stop();
    }
    assert.deepEqual(executedRuns, [activeRunId]);

    // Idle Workspace B can be deleted cleanly.
    const deleteIdle = await server.inject({
      method: "DELETE",
      url: `/workspaces/${wsB.id}`,
    });
    assert.equal(deleteIdle.statusCode, 200);
    assert.deepEqual(deleteIdle.json(), { ok: true });
  } finally {
    await server.close();
    await store.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("workspace rename, tree endpoint, optional-profile session creation, archive filter, and per-session file isolation", async () => {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "pba-ws-tree-api-"));
  const defaultWorkspaceId = "00000000-0000-4000-8000-000000000001";
  const store = new SqliteWorkbenchStore(path.join(tmpDir, "workbench.db"));
  await store.initialize();
  const defaultRuntime = new Runtime(store, defaultWorkspaceId, randomUUID);
  const registry = new WorkspaceRegistry({
    dataDir: path.join(tmpDir, "data"),
    defaultWorkspaceId,
  });
  const server = workbenchServer(defaultRuntime, undefined, undefined, undefined, { registry });
  try {
    // 1. Create a workspace and rename both default and custom workspaces.
    const createdRes = await server.inject({
      method: "POST",
      url: "/workspaces",
      payload: { name: "项目一" },
    });
    assert.equal(createdRes.statusCode, 201);
    const projectWs = createdRes.json() as WorkspaceDir;

    const patchRename = await server.inject({
      method: "PATCH",
      url: `/workspaces/${projectWs.id}`,
      payload: { name: "电商比价项目" },
    });
    assert.equal(patchRename.statusCode, 200);
    assert.equal((patchRename.json() as WorkspaceDir).name, "电商比价项目");

    const postRenameDefault = await server.inject({
      method: "POST",
      url: `/workspaces/${defaultWorkspaceId}/rename`,
      payload: { name: "默认项目" },
    });
    assert.equal(postRenameDefault.statusCode, 200);
    const renamedDefault = postRenameDefault.json() as WorkspaceDir;
    assert.equal(renamedDefault.name, "默认项目");
    assert.equal(renamedDefault.isDefault, true);

    const invalidRename = await server.inject({
      method: "PATCH",
      url: `/workspaces/${projectWs.id}`,
      payload: { name: "   " },
    });
    assert.equal(invalidRename.statusCode, 400);

    // 2. Create sessions without explicit profileId or title via both endpoints.
    const sessDefaultRes = await server.inject({
      method: "POST",
      url: `/workspaces/${defaultWorkspaceId}/conversations`,
      payload: {
        commandId: randomUUID(),
        expectedVersion: 0,
      },
    });
    assert.equal(sessDefaultRes.statusCode, 200);
    const sessDefaultId = (sessDefaultRes.json() as { id: string }).id;

    const sessARes = await server.inject({
      method: "POST",
      url: `/workspaces/${projectWs.id}/conversations`,
      payload: {
        commandId: randomUUID(),
        expectedVersion: 0,
        title: "会话 A",
      },
    });
    assert.equal(sessARes.statusCode, 200);
    const sessAId = (sessARes.json() as { id: string }).id;

    const sessBRes = await server.inject({
      method: "POST",
      url: "/conversations",
      payload: {
        commandId: randomUUID(),
        expectedVersion: 0,
        workspaceId: projectWs.id,
        title: "会话 B",
      },
    });
    assert.equal(sessBRes.statusCode, 200);
    const sessBId = (sessBRes.json() as { id: string }).id;

    // 3. Archive & unarchive filtering on GET /conversations and GET /workspaces/tree.
    const viewB = (
      await server.inject({
        method: "GET",
        url: `/conversations/${sessBId}`,
        headers: { "x-pba-workspace-id": projectWs.id },
      })
    ).json() as ConversationView;

    const archiveB = await server.inject({
      method: "POST",
      url: `/conversations/${sessBId}/archive`,
      headers: { "x-pba-workspace-id": projectWs.id },
      payload: {
        commandId: randomUUID(),
        expectedVersion: viewB.conversation.version,
        archived: true,
      },
    });
    assert.equal(archiveB.statusCode, 200);

    const activeConvs = (
      await server.inject({
        method: "GET",
        url: "/conversations?archived=false",
        headers: { "x-pba-workspace-id": projectWs.id },
      })
    ).json() as Conversation[];
    assert.deepEqual(
      activeConvs.map((c) => c.id),
      [sessAId],
    );

    const archivedConvs = (
      await server.inject({
        method: "GET",
        url: "/conversations?archived=true",
        headers: { "x-pba-workspace-id": projectWs.id },
      })
    ).json() as Conversation[];
    assert.deepEqual(
      archivedConvs.map((c) => c.id),
      [sessBId],
    );

    const treeActive = (
      await server.inject({ method: "GET", url: "/workspaces/tree?archived=false" })
    ).json() as WorkspaceTreeResponse;
    assert.equal(treeActive.defaultWorkspaceId, defaultWorkspaceId);
    assert.equal(treeActive.workspaces.length, 2);
    const defaultNode = treeActive.workspaces.find((w) => w.id === defaultWorkspaceId);
    const projectNode = treeActive.workspaces.find((w) => w.id === projectWs.id);
    assert.equal(defaultNode?.name, "默认项目");
    assert.ok(defaultNode?.defaultProfileId);
    assert.deepEqual(
      defaultNode?.conversations.map((c) => ({ id: c.id, title: c.title })),
      [{ id: sessDefaultId, title: "对话 1" }],
    );
    assert.deepEqual(
      projectNode?.conversations.map((c) => c.id),
      [sessAId],
    );

    // Restore archived session B and confirm tree?archived=all shows both.
    const archivedViewB = (
      await server.inject({
        method: "GET",
        url: `/conversations/${sessBId}`,
        headers: { "x-pba-workspace-id": projectWs.id },
      })
    ).json() as ConversationView;
    const unarchiveB = await server.inject({
      method: "POST",
      url: `/conversations/${sessBId}/archive`,
      headers: { "x-pba-workspace-id": projectWs.id },
      payload: {
        commandId: randomUUID(),
        expectedVersion: archivedViewB.conversation.version,
        archived: false,
      },
    });
    assert.equal(unarchiveB.statusCode, 200);

    const treeAll = (
      await server.inject({ method: "GET", url: "/workspaces/tree?archived=all" })
    ).json() as WorkspaceTreeResponse;
    const restoredProjectNode = treeAll.workspaces.find((w) => w.id === projectWs.id);
    assert.deepEqual(
      restoredProjectNode?.conversations.map((c) => ({ id: c.id, archived: c.archived })),
      [
        { id: sessAId, archived: false },
        { id: sessBId, archived: false },
      ],
    );

    // 4. Per-session workspace file isolation & legacy workspace file compatibility.
    const projectFiles = await registry.files(projectWs.id);
    await projectFiles.writeArtifact("legacy-shared.md", "Legacy root doc");
    await projectFiles.forConversation(sessAId).writeArtifact("summary.md", "Only for Session A");
    await projectFiles.forConversation(sessBId).writeArtifact("summary.md", "Only for Session B");

    const uploadA = await server.inject({
      method: "POST",
      url: `/conversations/${sessAId}/attachments`,
      headers: { "x-pba-workspace-id": projectWs.id },
      payload: {
        name: "spec-a.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("Spec A content", "utf8").toString("base64"),
      },
    });
    assert.equal(uploadA.statusCode, 201);
    const attA = uploadA.json() as ConversationAttachment;
    const attAName = attA.relativePath.split("/").at(-1) ?? "";

    const filesARes = await server.inject({
      method: "GET",
      url: `/conversations/${sessAId}/files`,
      headers: { "x-pba-workspace-id": projectWs.id },
    });
    assert.equal(filesARes.statusCode, 200);
    const filesA = filesARes.json() as SessionFilesResponse;
    assert.equal(filesA.conversationId, sessAId);
    assert.ok(filesA.sessionRootPath.endsWith(`/sessions/${sessAId}`));
    assert.deepEqual(
      filesA.files.map((f) => ({
        path: f.path,
        workspaceRelativePath: f.workspaceRelativePath,
        kind: f.kind,
      })),
      [
        {
          path: "artifacts/summary.md",
          workspaceRelativePath: `sessions/${sessAId}/artifacts/summary.md`,
          kind: "artifact",
        },
        {
          path: `uploads/${attAName}`,
          workspaceRelativePath: `uploads/${sessAId}/${attAName}`,
          kind: "upload",
        },
      ],
    );

    const filesBRes = await server.inject({
      method: "GET",
      url: `/conversations/${sessBId}/files?workspaceId=${encodeURIComponent(projectWs.id)}`,
    });
    assert.equal(filesBRes.statusCode, 200);
    const filesB = filesBRes.json() as SessionFilesResponse;
    assert.deepEqual(
      filesB.files.map((f) => f.path),
      ["artifacts/summary.md"],
    );

    // Download session-isolated artifact and upload; block cross-session read.
    const dlA = await server.inject({
      method: "GET",
      url: `/conversations/${sessAId}/files/download?path=${encodeURIComponent("artifacts/summary.md")}&workspaceId=${encodeURIComponent(projectWs.id)}`,
    });
    assert.equal(dlA.statusCode, 200);
    assert.equal(dlA.body, "Only for Session A");

    const dlB = await server.inject({
      method: "GET",
      url: `/conversations/${sessBId}/files/download?path=${encodeURIComponent("artifacts/summary.md")}&workspaceId=${encodeURIComponent(projectWs.id)}`,
    });
    assert.equal(dlB.statusCode, 200);
    assert.equal(dlB.body, "Only for Session B");

    const dlUploadA = await server.inject({
      method: "GET",
      url: `/conversations/${sessAId}/files/download?path=${encodeURIComponent(`uploads/${attAName}`)}&workspaceId=${encodeURIComponent(projectWs.id)}`,
    });
    assert.equal(dlUploadA.statusCode, 200);
    assert.equal(dlUploadA.body, "Spec A content");

    const crossSessionDl = await server.inject({
      method: "GET",
      url: `/conversations/${sessBId}/files/download?path=${encodeURIComponent(`uploads/${sessAId}/${attAName}`)}&workspaceId=${encodeURIComponent(projectWs.id)}`,
    });
    assert.equal(crossSessionDl.statusCode, 403);

    // Delete session artifact works, rejects uploads, returns 404 on repeat.
    const delArtifact = await server.inject({
      method: "DELETE",
      url: `/conversations/${sessAId}/files?path=${encodeURIComponent("artifacts/summary.md")}`,
      headers: { "x-pba-workspace-id": projectWs.id },
    });
    assert.equal(delArtifact.statusCode, 200);
    assert.deepEqual(delArtifact.json(), { ok: true });

    const delUploadForbidden = await server.inject({
      method: "DELETE",
      url: `/conversations/${sessAId}/files?path=${encodeURIComponent(`uploads/${attAName}`)}`,
      headers: { "x-pba-workspace-id": projectWs.id },
    });
    assert.equal(delUploadForbidden.statusCode, 403);

    // Legacy workspace scope returns only workspace-root files without sessions/ or uploads/.
    const legacyRes = await server.inject({
      method: "GET",
      url: `/workspaces/${projectWs.id}/files?scope=legacy`,
    });
    assert.equal(legacyRes.statusCode, 200);
    const legacyBody = legacyRes.json() as { files: WorkspaceFileEntry[] };
    assert.deepEqual(
      legacyBody.files.map((f) => f.path),
      ["artifacts/legacy-shared.md"],
    );
  } finally {
    await server.close();
    await store.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("static UI serves /icons/* and /fonts/* safely with expected MIME types", async () => {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "pba-static-ui-"));
  const defaultWorkspaceId = "00000000-0000-4000-8000-000000000001";
  const staticDir = path.join(tmpDir, "dist");
  await mkdir(path.join(staticDir, "icons"), { recursive: true });
  await mkdir(path.join(staticDir, "fonts"), { recursive: true });
  await writeFile(path.join(staticDir, "index.html"), "<!doctype html><html></html>", "utf8");
  await writeFile(path.join(staticDir, "icons", "clock.svg"), "<svg></svg>", "utf8");
  await writeFile(path.join(staticDir, "fonts", "geist-regular.ttf"), Buffer.from([0, 1, 0, 0]));

  const store = new SqliteWorkbenchStore(path.join(tmpDir, "workbench.db"));
  await store.initialize();
  const runtime = new Runtime(store, defaultWorkspaceId, randomUUID);
  const server = workbenchServer(runtime, undefined, undefined, undefined, { staticDir });
  try {
    const iconRes = await server.inject({ method: "GET", url: "/icons/clock.svg" });
    assert.equal(iconRes.statusCode, 200);
    assert.match(String(iconRes.headers["content-type"]), /^image\/svg\+xml/);
    assert.equal(iconRes.body, "<svg></svg>");

    const fontRes = await server.inject({ method: "GET", url: "/fonts/geist-regular.ttf" });
    assert.equal(fontRes.statusCode, 200);
    assert.match(String(fontRes.headers["content-type"]), /^font\/ttf/);

    const traversalRes = await server.inject({ method: "GET", url: "/icons/%2e%2e/index.html" });
    assert.equal(traversalRes.statusCode, 404);
  } finally {
    await server.close();
    await store.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("conversation PDF attachment upload_file passes inspect, policy, and perform on a file input", async () => {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "pba-ws-upload-"));
  const workspaceId = randomUUID();
  const conversationId = randomUUID();
  const profileId = randomUUID();
  const registry = new WorkspaceRegistry({
    dataDir: path.join(tmpDir, "data"),
    defaultWorkspaceId: workspaceId,
  });
  const wsFiles = await registry.files(workspaceId);
  const pdfBuffer = buildSyntheticPdf("Alice Resume Upload E2E");
  const savedAttachment = await wsFiles.saveAttachment(conversationId, {
    name: "resume.pdf",
    mimeType: "application/pdf",
    buffer: pdfBuffer,
  });

  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  try {
    const page = await browser.newPage();
    const workspace = new WorkspacePage(page);
    await page.setContent(
      `<form>
        <label>Full Name <input id="name" type="text" /></label>
        <label>Upload Resume <input id="resume" type="file" accept=".pdf" /></label>
      </form>`,
    );
    const execution = {
      run: {
        id: randomUUID(),
        workspaceId,
        conversationId,
        sessionId: randomUUID(),
        goal: "Upload my resume PDF",
        status: "running",
        reason: null,
        epoch: 1,
        summary: "",
        error: null,
        steps: 0,
        control: null,
        restoreCheckpoint: false,
      },
      session: { id: randomUUID(), profileId },
    } as Execution;

    const observed = await workspace.observe(execution);
    const fileControl = observed.elements.find((el) => el.control?.kind === "file");
    const textControl = observed.elements.find((el) => el.control?.kind === "text");
    assert.ok(fileControl, "file input must be observed");
    assert.ok(textControl, "text input must be observed");

    const uploadActionRequest: BrowserAction = {
      type: "upload_file",
      target: fileControl.target,
      fileId: savedAttachment.id,
    };
    const actionRecord = { request: uploadActionRequest } as Action;

    // Without loadUpload, inspect rejects unauthorized attachment.
    await assert.rejects(
      () => workspace.inspect(uploadActionRequest, profileId),
      (error: unknown) =>
        error instanceof RuntimeError && error.message === "attachment_target_not_authorized",
    );

    // Load verified conversation attachment into workspace.upload.
    await loadUpload(workspace, execution, actionRecord, wsFiles);

    // Targeting a non-file control must still be rejected.
    await assert.rejects(
      () =>
        workspace.inspect(
          { type: "upload_file", target: textControl.target, fileId: savedAttachment.id },
          profileId,
        ),
      (error: unknown) =>
        error instanceof RuntimeError && error.message === "attachment_target_not_authorized",
    );

    // Inspect + policy + perform on the file input succeeds cleanly.
    const inspected = await workspace.inspect(uploadActionRequest, profileId);
    assert.match(inspected.binding.preview, /resume\.pdf/);
    assert.equal(inspected.facts.authorizedFile, true);
    assert.equal(workbenchPermission(inspected.facts, false).decision, "allow");

    let dispatched = false;
    const rawResult = await workspace.perform(uploadActionRequest, async () => {
      dispatched = true;
    });
    assert.equal(dispatched, true);
    const receipt = JSON.parse(rawResult) as {
      kind: string;
      id: string;
      fileName: string;
      accepted: boolean;
    };
    assert.deepEqual(receipt, {
      kind: "attachment_verification",
      id: savedAttachment.id,
      fileName: "resume.pdf",
      accepted: true,
    });

    const selectedNames = await page.evaluate(() => {
      const input = document.getElementById("resume") as HTMLInputElement | null;
      return Array.from(input?.files ?? []).map((f) => f.name);
    });
    assert.deepEqual(selectedNames, ["resume.pdf"]);

    // Hidden <input type="file"> adjacent to a custom SPA upload button (e.g. "更新")
    // and unrelated non-upload buttons.
    await page.setContent(
      `<form>
        <div class="upload-box">
          <input id="hidden-resume" type="file" accept=".pdf" style="display:none" />
          <button type="button" id="update-btn">更新</button>
        </div>
        <button type="button" id="save-btn">保存草稿</button>
      </form>`,
    );
    const spaObserved = await workspace.observe(execution);
    const updateBtn = spaObserved.elements.find((el) => el.name === "更新");
    const saveBtn = spaObserved.elements.find((el) => el.name === "保存草稿");
    assert.ok(updateBtn, "custom upload trigger button must be observed");
    assert.ok(saveBtn, "save button must be observed");

    await loadUpload(workspace, execution, actionRecord, wsFiles);
    await assert.rejects(
      () =>
        workspace.inspect(
          { type: "upload_file", target: saveBtn.target, fileId: savedAttachment.id },
          profileId,
        ),
      (error: unknown) =>
        error instanceof RuntimeError && error.message === "attachment_target_not_authorized",
    );

    const spaUpload: BrowserAction = {
      type: "upload_file",
      target: updateBtn.target,
      fileId: savedAttachment.id,
    };
    const spaInspected = await workspace.inspect(spaUpload, profileId);
    assert.match(spaInspected.binding.preview, /resume\.pdf/);
    const spaRawResult = await workspace.perform(spaUpload, async () => {});
    assert.equal(JSON.parse(spaRawResult).accepted, true);
    const hiddenNames = await page.evaluate(() => {
      const input = document.getElementById("hidden-resume") as HTMLInputElement | null;
      return Array.from(input?.files ?? []).map((f) => f.name);
    });
    assert.deepEqual(hiddenNames, ["resume.pdf"]);
  } finally {
    await browser.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
