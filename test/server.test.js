const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');

async function findPort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => listener.listen(0, '127.0.0.1', resolve).once('error', reject));
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  return port;
}

function serverEnvironment(port, dataDir, extra = {}) {
  const environment = { ...process.env, PORT: String(port), DATA_DIR: dataDir, DOTENV_PATH: path.join(dataDir, 'test.env') };
  for (const key of Object.keys(environment)) if (/^ADMIN_\d+_(USERNAME|PASSWORD|EMAIL)$/.test(key)) delete environment[key];
  return { ...environment, ...extra };
}

async function waitForServer(baseUrl, child) {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (child.exitCode !== null) throw new Error(`Server exited before it was ready (code ${child.exitCode}).`);
    try {
      const response = await fetch(baseUrl);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Server did not become ready in time.');
}

async function launchTestServer(t, extra = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'project-container-extra-'));
  const port = await findPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: serverEnvironment(port, dataDir, extra),
    stdio: 'ignore'
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exited;
    }
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await waitForServer(baseUrl, child);
  return { baseUrl, child, dataDir };
}

function getCookie(response) {
  const cookies = response.headers.getSetCookie?.() || [response.headers.get('set-cookie') || ''];
  const match = cookies.join(';').match(/pc_session=([^;]+)/);
  assert.ok(match, 'sign in should set an HttpOnly session cookie');
  return match[1];
}

async function jsonRequest(baseUrl, route, cookie, method = 'GET', payload) {
  const headers = {};
  if (cookie) headers.cookie = `pc_session=${cookie}`;
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${route}`, { method, headers, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
  const body = await response.json();
  return { response, body };
}

async function signUp(baseUrl, values) {
  const response = await fetch(`${baseUrl}/api/auth/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(values) });
  const body = await response.json();
  assert.equal(response.status, 201, body.error);
  return { cookie: getCookie(response), user: body.user };
}

async function sendChunk(baseUrl, uploadId, index, bytes, cookie, digest = crypto.createHash('sha256').update(bytes).digest('hex')) {
  const response = await fetch(`${baseUrl}/api/uploads/${uploadId}/${index}`, { method: 'PUT', headers: { cookie: `pc_session=${cookie}`, 'x-chunk-sha256': digest }, body: bytes });
  return { response, body: await response.json() };
}

function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  return (value ^ 0xffffffff) >>> 0;
}

test('accounts, project boundaries, stages, resumable chunks, previews, and archives work end to end', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'project-container-'));
  const port = await findPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: serverEnvironment(port, dataDir, { CHUNK_SIZE_BYTES: String(1024 * 1024), PROJECT_QUOTA_BYTES: String(20 * 1024 * 1024) }),
    stdio: 'ignore'
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await waitForServer(baseUrl, child);

  const landing = await fetch(baseUrl);
  const landingHtml = await landing.text();
  assert.match(landingHtml, /Project Container/);
  assert.match(landingHtml, /href="\/workspace\.html\?auth=login"/);
  assert.match(landingHtml, /href="\/workspace\.html\?auth=signup"/);
  assert.match(landingHtml, /<header class="landing-nav">/);
  assert.match(landingHtml, /<footer class="landing-footer">/);
  assert.doesNotMatch(landingHtml, /app\.js/);
  const workspace = await fetch(`${baseUrl}/workspace.html?auth=signup`);
  assert.equal(workspace.status, 200);
  assert.match(await workspace.text(), /id="auth-form"/);
  const glassBackdrop = await fetch(`${baseUrl}/glass_middle1.png`);
  assert.equal(glassBackdrop.status, 200);
  assert.match(glassBackdrop.headers.get('content-type') || '', /image\/png/);
  const first = await signUp(baseUrl, { name: 'Workspace Admin', userId: 'workspace-admin', email: 'admin@example.test', password: 'a-long-test-password' });
  assert.equal(first.user.role, 'admin');
  const owner = await signUp(baseUrl, { name: 'Project Owner', userId: 'owner-account', email: 'owner@example.test', password: 'another-long-password' });
  assert.equal(owner.user.role, 'user');
  const viewer = await signUp(baseUrl, { name: 'Project Viewer', userId: 'viewer-account', email: 'viewer@example.test', password: 'viewer-long-password' });

  const created = await jsonRequest(baseUrl, '/api/projects', owner.cookie, 'POST', { name: 'Archive project', description: 'A nested directory test' });
  assert.equal(created.response.status, 201, created.body.error);
  const projectId = created.body.projectId;
  const invalidProjectEdit = await jsonRequest(baseUrl, `/api/projects/${projectId}`, owner.cookie, 'PATCH', { name: 'x', description: '' });
  assert.equal(invalidProjectEdit.response.status, 400);
  const projectEdit = await jsonRequest(baseUrl, `/api/projects/${projectId}`, owner.cookie, 'PATCH', { name: 'Archive project', description: 'Project details were updated.' });
  assert.equal(projectEdit.response.status, 200);
  const detail = await jsonRequest(baseUrl, `/api/projects/detail?projectId=${projectId}`, owner.cookie);
  assert.equal(detail.body.stages.length, 1);
  assert.equal(detail.body.project.description, 'Project details were updated.');
  const firstStage = detail.body.stages[0];

  const fileBytes = Buffer.alloc(1024 * 1024 + 321);
  for (let index = 0; index < fileBytes.length; index++) fileBytes[index] = index % 251;
  const modifiedAt = 1_700_000_000_000;
  const init = await jsonRequest(baseUrl, '/api/uploads/init', owner.cookie, 'POST', {
    projectId, stageId: firstStage.id, path: 'src/deep/blob.bin', size: fileBytes.length, lastModified: modifiedAt
  });
  assert.equal(init.response.status, 201, init.body.error);
  assert.equal(init.body.chunkSize, 1024 * 1024);
  const initialStatus = await jsonRequest(baseUrl, `/api/uploads/${init.body.uploadId}`, owner.cookie);
  assert.equal(initialStatus.response.status, 200);
  assert.equal(initialStatus.body.receivedChunks.length, 0);
  const incomplete = await jsonRequest(baseUrl, `/api/uploads/${init.body.uploadId}/complete`, owner.cookie, 'POST', {});
  assert.equal(incomplete.response.status, 409);
  assert.equal(incomplete.body.code, 'CHUNKS_MISSING');
  const firstChunk = fileBytes.subarray(0, init.body.chunkSize);
  const saved = await sendChunk(baseUrl, init.body.uploadId, 0, firstChunk, owner.cookie);
  assert.equal(saved.response.status, 200, saved.body.error);

  const changedChunk = Buffer.from(firstChunk);
  changedChunk[0] ^= 0xff;
  const changedSaved = await sendChunk(baseUrl, init.body.uploadId, 0, changedChunk, owner.cookie);
  assert.equal(changedSaved.response.status, 200, changedSaved.body.error);
  const rejectedReplacement = await sendChunk(baseUrl, init.body.uploadId, 0, firstChunk, owner.cookie, '0'.repeat(64));
  assert.equal(rejectedReplacement.response.status, 400);
  const statusAfterRejectedReplacement = await jsonRequest(baseUrl, `/api/uploads/${init.body.uploadId}`, owner.cookie);
  assert.equal(statusAfterRejectedReplacement.body.receivedChunks.length, 1);
  assert.equal(statusAfterRejectedReplacement.body.receivedChunks[0].sha256, crypto.createHash('sha256').update(changedChunk).digest('hex'));
  const changedResume = await jsonRequest(baseUrl, '/api/uploads/init', owner.cookie, 'POST', {
    projectId, stageId: firstStage.id, path: 'src/deep/blob.bin', size: fileBytes.length, lastModified: modifiedAt
  });
  assert.notEqual(changedResume.body.receivedChunks[0].sha256, crypto.createHash('sha256').update(firstChunk).digest('hex'));
  const restoredChunk = await sendChunk(baseUrl, init.body.uploadId, 0, firstChunk, owner.cookie);
  assert.equal(restoredChunk.response.status, 200, restoredChunk.body.error);

  const resumed = await jsonRequest(baseUrl, '/api/uploads/init', owner.cookie, 'POST', {
    projectId, stageId: firstStage.id, path: 'src/deep/blob.bin', size: fileBytes.length, lastModified: modifiedAt
  });
  assert.equal(resumed.body.resumed, true);
  assert.deepEqual(resumed.body.receivedChunks.map(chunk => chunk.chunkIndex), [0]);
  assert.equal(resumed.body.receivedChunks[0].sha256, crypto.createHash('sha256').update(firstChunk).digest('hex'));
  const finalChunk = fileBytes.subarray(init.body.chunkSize);
  const savedFinal = await sendChunk(baseUrl, resumed.body.uploadId, 1, finalChunk, owner.cookie);
  assert.equal(savedFinal.response.status, 200, savedFinal.body.error);
  const complete = await jsonRequest(baseUrl, `/api/uploads/${resumed.body.uploadId}/complete`, owner.cookie, 'POST', {});
  assert.equal(complete.response.status, 200, complete.body.error);

  const parallelBytes = Buffer.alloc(2 * 1024 * 1024 + 17);
  for (let index = 0; index < parallelBytes.length; index++) parallelBytes[index] = (index * 7) % 253;
  const parallelUpload = await jsonRequest(baseUrl, '/api/uploads/init', owner.cookie, 'POST', {
    projectId, stageId: firstStage.id, path: 'zz-parallel/parts.bin', size: parallelBytes.length, lastModified: modifiedAt + 3
  });
  assert.equal(parallelUpload.response.status, 201, parallelUpload.body.error);
  const chunkResults = await Promise.all(Array.from({ length: parallelUpload.body.chunkCount }, (_, index) => {
    const start = index * parallelUpload.body.chunkSize;
    const end = Math.min(parallelBytes.length, start + parallelUpload.body.chunkSize);
    return sendChunk(baseUrl, parallelUpload.body.uploadId, index, parallelBytes.subarray(start, end), owner.cookie);
  }));
  assert.ok(chunkResults.every(result => result.response.status === 200), chunkResults.map(result => result.body.error).join('; '));
  const parallelComplete = await jsonRequest(baseUrl, `/api/uploads/${parallelUpload.body.uploadId}/complete`, owner.cookie, 'POST', {});
  assert.equal(parallelComplete.response.status, 200, parallelComplete.body.error);
  const parallelFile = await fetch(`${baseUrl}/api/file?projectId=${projectId}&stageId=${firstStage.id}&path=zz-parallel%2Fparts.bin`, { headers: { cookie: `pc_session=${owner.cookie}` } });
  assert.deepEqual(Buffer.from(await parallelFile.arrayBuffer()), parallelBytes);

  const rootFiles = await jsonRequest(baseUrl, `/api/files?projectId=${projectId}&stageId=${firstStage.id}`, owner.cookie);
  assert.deepEqual(rootFiles.body.items.map(item => [item.name, item.type]), [['src', 'folder'], ['zz-parallel', 'folder']]);
  const nestedFiles = await jsonRequest(baseUrl, `/api/files?projectId=${projectId}&stageId=${firstStage.id}&path=src%2Fdeep`, owner.cookie);
  assert.equal(nestedFiles.body.items[0].path, 'src/deep/blob.bin');

  const unicodeBytes = Buffer.from('Unicode folder names stay browsable.', 'utf8');
  const unicodeUpload = await jsonRequest(baseUrl, '/api/uploads/init', owner.cookie, 'POST', { projectId, stageId: firstStage.id, path: '資料/🪴.txt', size: unicodeBytes.length, lastModified: modifiedAt + 1 });
  assert.equal(unicodeUpload.response.status, 201, unicodeUpload.body.error);
  const unicodeChunk = await sendChunk(baseUrl, unicodeUpload.body.uploadId, 0, unicodeBytes, owner.cookie);
  assert.equal(unicodeChunk.response.status, 200, unicodeChunk.body.error);
  const unicodeComplete = await jsonRequest(baseUrl, `/api/uploads/${unicodeUpload.body.uploadId}/complete`, owner.cookie, 'POST', {});
  assert.equal(unicodeComplete.response.status, 200, unicodeComplete.body.error);
  const unicodeFiles = await jsonRequest(baseUrl, `/api/files?projectId=${projectId}&stageId=${firstStage.id}&path=${encodeURIComponent('資料')}`, owner.cookie);
  assert.equal(unicodeFiles.body.items[0].name, '🪴.txt');
  const emptyUpload = await jsonRequest(baseUrl, '/api/uploads/init', owner.cookie, 'POST', { projectId, stageId: firstStage.id, path: 'zz-empty.txt', size: 0, lastModified: modifiedAt + 2 });
  assert.equal(emptyUpload.response.status, 201, emptyUpload.body.error);
  assert.equal(emptyUpload.body.chunkCount, 0);
  const emptyComplete = await jsonRequest(baseUrl, `/api/uploads/${emptyUpload.body.uploadId}/complete`, owner.cookie, 'POST', {});
  assert.equal(emptyComplete.response.status, 200, emptyComplete.body.error);
  const emptyFile = await fetch(`${baseUrl}/api/file?projectId=${projectId}&stageId=${firstStage.id}&path=zz-empty.txt`, { headers: { cookie: `pc_session=${owner.cookie}` } });
  assert.equal(emptyFile.status, 200);
  assert.equal(Number(emptyFile.headers.get('content-length')), 0);
  assert.equal((await emptyFile.arrayBuffer()).byteLength, 0);

  const oversizedUpload = await jsonRequest(baseUrl, '/api/uploads/init', owner.cookie, 'POST', { projectId, stageId: firstStage.id, path: 'too-large.bin', size: 21 * 1024 * 1024 });
  assert.equal(oversizedUpload.response.status, 413);
  const pendingLarge = await jsonRequest(baseUrl, '/api/uploads/init', owner.cookie, 'POST', { projectId, stageId: firstStage.id, path: 'pending-large.bin', size: 11 * 1024 * 1024 });
  assert.equal(pendingLarge.response.status, 201, pendingLarge.body.error);
  const overQuota = await jsonRequest(baseUrl, '/api/uploads/init', owner.cookie, 'POST', { projectId, stageId: firstStage.id, path: 'pending-large.bin', size: 11 * 1024 * 1024, forceNew: true });
  assert.equal(overQuota.response.status, 413);
  assert.equal(overQuota.body.code, 'PROJECT_QUOTA');

  const fileUrl = `/api/file?projectId=${projectId}&stageId=${firstStage.id}&path=src%2Fdeep%2Fblob.bin`;
  const range = await fetch(`${baseUrl}${fileUrl}`, { headers: { cookie: `pc_session=${owner.cookie}`, range: 'bytes=17-48' } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), fileBytes.subarray(17, 49));
  const fileResponse = await fetch(`${baseUrl}${fileUrl}`, { headers: { cookie: `pc_session=${owner.cookie}` } });
  assert.deepEqual(Buffer.from(await fileResponse.arrayBuffer()), fileBytes);
  const fileHead = await fetch(`${baseUrl}${fileUrl}`, { method: 'HEAD', headers: { cookie: `pc_session=${owner.cookie}` } });
  assert.equal(fileHead.status, 200);
  assert.equal(Number(fileHead.headers.get('content-length')), fileBytes.length);
  assert.equal((await fileHead.arrayBuffer()).byteLength, 0);
  const missingStageHead = await fetch(`${baseUrl}/api/file?projectId=${projectId}&stageId=missing-stage&path=src%2Fdeep%2Fblob.bin`, { method: 'HEAD', headers: { cookie: `pc_session=${owner.cookie}` } });
  assert.equal(missingStageHead.status, 404);
  const invalidRange = await fetch(`${baseUrl}${fileUrl}`, { headers: { cookie: `pc_session=${owner.cookie}`, range: `bytes=${fileBytes.length}-` } });
  assert.equal(invalidRange.status, 416);
  assert.equal(invalidRange.headers.get('content-range'), `bytes */${fileBytes.length}`);

  const newStage = await jsonRequest(baseUrl, `/api/projects/${projectId}/stages`, owner.cookie, 'POST', { name: 'Revision 2', dependsOnStageId: firstStage.id });
  assert.equal(newStage.response.status, 201, newStage.body.error);
  assert.equal(newStage.body.dependsOnStageId, firstStage.id);
  const reorderedStages = await jsonRequest(baseUrl, `/api/projects/${projectId}/stages/order`, owner.cookie, 'PATCH', { stageIds: [newStage.body.id, firstStage.id] });
  assert.equal(reorderedStages.response.status, 200, reorderedStages.body.error);
  const reorderedDetail = await jsonRequest(baseUrl, `/api/projects/detail?projectId=${projectId}`, owner.cookie);
  assert.deepEqual(reorderedDetail.body.stages.map(stage => stage.id), [newStage.body.id, firstStage.id]);
  const invalidOrder = await jsonRequest(baseUrl, `/api/projects/${projectId}/stages/order`, owner.cookie, 'PATCH', { stageIds: [firstStage.id, firstStage.id] });
  assert.equal(invalidOrder.response.status, 400);
  const restoredOrder = await jsonRequest(baseUrl, `/api/projects/${projectId}/stages/order`, owner.cookie, 'PATCH', { stageIds: [firstStage.id, newStage.body.id] });
  assert.equal(restoredOrder.response.status, 200, restoredOrder.body.error);
  const invalidStage = await jsonRequest(baseUrl, `/api/projects/${projectId}/stages`, owner.cookie, 'POST', { name: 'x', dependsOnStageId: crypto.randomUUID() });
  assert.equal(invalidStage.response.status, 400);
  const emptyStage = await jsonRequest(baseUrl, `/api/files?projectId=${projectId}&stageId=${newStage.body.id}`, owner.cookie);
  assert.equal(emptyStage.body.items.length, 0);

  const badPath = await jsonRequest(baseUrl, '/api/uploads/init', owner.cookie, 'POST', { projectId, stageId: firstStage.id, path: '../outside.txt', size: 0 });
  assert.equal(badPath.response.status, 400);
  const unassignedAdmin = await jsonRequest(baseUrl, `/api/files?projectId=${projectId}&stageId=${firstStage.id}`, first.cookie);
  assert.equal(unassignedAdmin.response.status, 403);
  const adminDashboard = await jsonRequest(baseUrl, '/api/dashboard', first.cookie);
  assert.ok(adminDashboard.body.admin.projects.some(project => project.id === projectId && project.name === 'Archive project'));
  assert.equal(JSON.stringify(adminDashboard.body.admin).includes('src/deep/blob.bin'), false);

  const share = await jsonRequest(baseUrl, `/api/projects/${projectId}/share`, owner.cookie, 'POST', { userId: viewer.user.userId, access: 'view' });
  assert.equal(share.response.status, 200, share.body.error);
  const viewerCannotReorderStages = await jsonRequest(baseUrl, `/api/projects/${projectId}/stages/order`, viewer.cookie, 'PATCH', { stageIds: [firstStage.id, newStage.body.id] });
  assert.equal(viewerCannotReorderStages.response.status, 403);
  const selfShare = await jsonRequest(baseUrl, `/api/projects/${projectId}/share`, owner.cookie, 'POST', { userId: owner.user.userId, access: 'edit' });
  assert.equal(selfShare.response.status, 400);
  const viewerFiles = await jsonRequest(baseUrl, `/api/files?projectId=${projectId}&stageId=${firstStage.id}`, viewer.cookie);
  assert.equal(viewerFiles.body.items[0].name, 'src');
  const viewerCannotEdit = await jsonRequest(baseUrl, `/api/projects/${projectId}/stages`, viewer.cookie, 'POST', { name: 'Not allowed' });
  assert.equal(viewerCannotEdit.response.status, 403);
  const viewerAccessUpgrade = await jsonRequest(baseUrl, `/api/projects/${projectId}/share`, owner.cookie, 'POST', { userId: viewer.user.userId, access: 'edit' });
  assert.equal(viewerAccessUpgrade.response.status, 200);
  const viewerStillCannotManageSharing = await jsonRequest(baseUrl, `/api/projects/${projectId}/share`, viewer.cookie, 'POST', { userId: first.user.userId, access: 'view' });
  assert.equal(viewerStillCannotManageSharing.response.status, 403);
  const viewerStage = await jsonRequest(baseUrl, `/api/projects/${projectId}/stages`, viewer.cookie, 'POST', { name: 'Viewer contribution' });
  assert.equal(viewerStage.response.status, 201, viewerStage.body.error);
  const renameId = await jsonRequest(baseUrl, '/api/me/user-id', viewer.cookie, 'PATCH', { userId: 'viewer-renamed' });
  assert.equal(renameId.response.status, 200);
  const conflictingRename = await jsonRequest(baseUrl, '/api/me/user-id', viewer.cookie, 'PATCH', { userId: owner.user.userId });
  assert.equal(conflictingRename.response.status, 409);
  const nonAdminAssignment = await jsonRequest(baseUrl, '/api/admin/assignments', owner.cookie, 'POST', { projectId, userId: viewer.user.userId, access: 'view' });
  assert.equal(nonAdminAssignment.response.status, 403);
  const assignAdmin = await jsonRequest(baseUrl, '/api/admin/assignments', first.cookie, 'POST', { projectId, userId: first.user.userId, access: 'view' });
  assert.equal(assignAdmin.response.status, 200, assignAdmin.body.error);
  const assignedFiles = await jsonRequest(baseUrl, `/api/files?projectId=${projectId}&stageId=${firstStage.id}`, first.cookie);
  assert.equal(assignedFiles.response.status, 200);
  const ownerView = await jsonRequest(baseUrl, `/api/projects/detail?projectId=${projectId}`, owner.cookie);
  assert.ok(ownerView.body.members.some(member => member.userId === 'viewer-renamed'));
  assert.ok(ownerView.body.members.some(member => member.userId === 'viewer-renamed' && member.access === 'edit'));
  const removeViewer = await fetch(`${baseUrl}/api/projects/${projectId}/share/viewer-renamed`, { method: 'DELETE', headers: { cookie: `pc_session=${owner.cookie}` } });
  assert.equal(removeViewer.status, 200);
  const removedViewer = await jsonRequest(baseUrl, `/api/projects/detail?projectId=${projectId}`, viewer.cookie);
  assert.equal(removedViewer.response.status, 403);
  const removeAssignment = await jsonRequest(baseUrl, '/api/admin/assignments', first.cookie, 'DELETE', { projectId, userId: first.user.userId });
  assert.equal(removeAssignment.response.status, 200);
  const removedAssignment = await jsonRequest(baseUrl, `/api/files?projectId=${projectId}&stageId=${firstStage.id}`, first.cookie);
  assert.equal(removedAssignment.response.status, 403);

  const archive = await fetch(`${baseUrl}/api/archive?projectId=${projectId}&stageId=${firstStage.id}`, { headers: { cookie: `pc_session=${owner.cookie}` } });
  assert.equal(archive.status, 200);
  const archiveBytes = Buffer.from(await archive.arrayBuffer());
  assert.equal(archiveBytes.readUInt32LE(0), 0x04034b50);
  const filenameLength = archiveBytes.readUInt16LE(26);
  const extraLength = archiveBytes.readUInt16LE(28);
  const archiveFileStart = 30 + filenameLength + extraLength;
  assert.deepEqual(archiveBytes.subarray(archiveFileStart, archiveFileStart + fileBytes.length), fileBytes);
  const dataDescriptor = archiveFileStart + fileBytes.length;
  assert.equal(archiveBytes.readUInt32LE(dataDescriptor), 0x08074b50);
  assert.equal(archiveBytes.readUInt32LE(dataDescriptor + 4), crc32(fileBytes));
  assert.notEqual(archiveBytes.indexOf(Buffer.from('PK\x06\x06')), -1, 'stage download should include a ZIP64 end record');
  const fullArchive = await fetch(`${baseUrl}/api/archive?projectId=${projectId}`, { headers: { cookie: `pc_session=${owner.cookie}` } });
  assert.equal(fullArchive.status, 200);
  const fullArchiveBytes = Buffer.from(await fullArchive.arrayBuffer());
  assert.notEqual(fullArchiveBytes.indexOf(Buffer.from('01-Stage 1/src/deep/blob.bin')), -1, 'project download should retain files under their stage');
  assert.notEqual(fullArchiveBytes.indexOf(Buffer.from('PK\x06\x06')), -1, 'project download should include a ZIP64 end record');

  const existingFile = await jsonRequest(baseUrl, '/api/uploads/init', owner.cookie, 'POST', { projectId, stageId: firstStage.id, path: 'src/deep/blob.bin', size: fileBytes.length, lastModified: modifiedAt });
  assert.equal(existingFile.body.alreadyUploaded, true);
  assert.equal(existingFile.body.receivedChunks.length, 2);
  const editedBytes = Buffer.from(fileBytes);
  editedBytes[0] ^= 0xff;
  const forcedUpload = await jsonRequest(baseUrl, '/api/uploads/init', owner.cookie, 'POST', { projectId, stageId: firstStage.id, path: 'src/deep/blob.bin', size: editedBytes.length, lastModified: modifiedAt, forceNew: true });
  assert.equal(forcedUpload.response.status, 201, forcedUpload.body.error);
  for (let index = 0; index < forcedUpload.body.chunkCount; index++) {
    const start = index * forcedUpload.body.chunkSize;
    const end = Math.min(editedBytes.length, start + forcedUpload.body.chunkSize);
    const savedChunk = await sendChunk(baseUrl, forcedUpload.body.uploadId, index, editedBytes.subarray(start, end), owner.cookie);
    assert.equal(savedChunk.response.status, 200, savedChunk.body.error);
  }
  const replacedFile = await jsonRequest(baseUrl, `/api/uploads/${forcedUpload.body.uploadId}/complete`, owner.cookie, 'POST', {});
  assert.equal(replacedFile.response.status, 200, replacedFile.body.error);
  const editedFile = await fetch(`${baseUrl}${fileUrl}`, { headers: { cookie: `pc_session=${owner.cookie}` } });
  assert.deepEqual(Buffer.from(await editedFile.arrayBuffer()), editedBytes);
});

test('multiple configured administrators are provisioned and can sign in by username', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'project-container-admins-'));
  const port = await findPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: serverEnvironment(port, dataDir, {
      ADMIN_1_USERNAME: 'primary-admin',
      ADMIN_1_PASSWORD: 'primary-admin-test-password',
      ADMIN_1_EMAIL: 'primary-admin@example.test',
      ADMIN_2_USERNAME: 'backup-admin',
      ADMIN_2_PASSWORD: 'backup-admin-test-password'
    }),
    stdio: 'ignore'
  });
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGTERM');
    if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve));
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await waitForServer(baseUrl, child);

  for (const [username, password, email] of [
    ['primary-admin', 'primary-admin-test-password', 'primary-admin@example.test'],
    ['backup-admin', 'backup-admin-test-password', 'admin-2@admins.local']
  ]) {
    const response = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: username, password })
    });
    const body = await response.json();
    assert.equal(response.status, 200, body.error);
    assert.equal(body.user.role, 'admin');
    assert.equal(body.user.loginName, username);
    assert.equal(body.user.email, email);
  }

  const regularUser = await signUp(baseUrl, { name: 'New Member', userId: 'new-member', email: 'member@example.test', password: 'member-long-password' });
  assert.equal(regularUser.user.role, 'user');
});

test('signup validation and concurrent account creation return stable results', { timeout: 30000 }, async t => {
  const { baseUrl } = await launchTestServer(t);

  const unauthenticated = await jsonRequest(baseUrl, '/api/me');
  assert.equal(unauthenticated.response.status, 401);
  assert.equal(unauthenticated.body.code, 'UNAUTHENTICATED');

  const malformed = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{'
  });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error, 'Request body must be valid JSON.');

  const invalidSignup = await jsonRequest(baseUrl, '/api/auth/signup', null, 'POST', {
    name: 'A', userId: 'bad id', email: 'not-an-email', password: 'short'
  });
  assert.equal(invalidSignup.response.status, 400);

  const registrations = await Promise.all(Array.from({ length: 6 }, (_, index) => fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: `Concurrent User ${index}`, userId: `concurrent-${index}`, email: `concurrent-${index}@example.test`, password: 'concurrent-test-password' })
  }).then(async response => ({ response, body: await response.json() }))));
  assert.ok(registrations.every(result => result.response.status === 201), registrations.map(result => result.body.error).join('; '));
  assert.equal(registrations.filter(result => result.body.user.role === 'admin').length, 1, 'only the first account should receive initial administrator access');
  const administrator = registrations.find(result => result.body.user.role === 'admin');
  const administratorCookie = getCookie(administrator.response);

  const duplicateIdentity = { name: 'Duplicate Account', userId: 'duplicate-user', email: 'duplicate@example.test', password: 'duplicate-test-password' };
  const duplicateResults = await Promise.all(Array.from({ length: 10 }, () => fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(duplicateIdentity)
  }).then(async response => ({ status: response.status, body: await response.json() }))));
  assert.equal(duplicateResults.filter(result => result.status === 201).length, 1);
  assert.equal(duplicateResults.filter(result => result.status === 409 && result.body.code === 'USER_ID_TAKEN').length, 9);

  const duplicateEmail = await Promise.all(Array.from({ length: 6 }, (_, index) => fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: `Email Collision ${index}`, userId: `email-collision-${index}`, email: 'same@example.test', password: 'collision-test-password' })
  }).then(async response => ({ status: response.status, body: await response.json() }))));
  assert.equal(duplicateEmail.filter(result => result.status === 201).length, 1);
  assert.equal(duplicateEmail.filter(result => result.status === 409 && result.body.code === 'EMAIL_TAKEN').length, 5);

  const wrongPassword = await jsonRequest(baseUrl, '/api/auth/login', null, 'POST', { email: 'concurrent-0@example.test', password: 'incorrect-password' });
  assert.equal(wrongPassword.response.status, 401);
  const me = await jsonRequest(baseUrl, '/api/me', administratorCookie);
  assert.equal(me.response.status, 200);
  assert.equal(me.body.user.role, 'admin');
  const logout = await jsonRequest(baseUrl, '/api/auth/logout', administratorCookie, 'POST', {});
  assert.equal(logout.response.status, 200);
  const afterLogout = await jsonRequest(baseUrl, '/api/me', administratorCookie);
  assert.equal(afterLogout.response.status, 401);
});

test('server handles 1000 simultaneous authenticated and static requests with 100 projects', { timeout: 30000 }, async t => {
  const { baseUrl } = await launchTestServer(t);
  const account = await signUp(baseUrl, { name: 'Load Test Owner', userId: 'load-owner', email: 'load-owner@example.test', password: 'load-test-owner-password' });

  const projects = await Promise.all(Array.from({ length: 100 }, (_, index) => jsonRequest(baseUrl, '/api/projects', account.cookie, 'POST', {
    name: `Load project ${String(index).padStart(2, '0')}`, description: 'Project for concurrent request testing'
  })));
  assert.ok(projects.every(result => result.response.status === 201), projects.map(result => result.body.error).join('; '));
  const projectId = projects[0].body.projectId;

  const routes = [
    ...Array.from({ length: 300 }, () => '/api/dashboard'),
    ...Array.from({ length: 200 }, () => '/api/projects'),
    ...Array.from({ length: 200 }, () => '/api/me'),
    ...Array.from({ length: 150 }, () => `/api/projects/detail?projectId=${projectId}`),
    ...Array.from({ length: 150 }, () => '/workspace.html?auth=login')
  ];
  const startedAt = performance.now();
  const responses = await Promise.all(routes.map(async route => {
    const response = await fetch(`${baseUrl}${route}`, { headers: { cookie: `pc_session=${account.cookie}` } });
    const body = await response.text();
    return { route, status: response.status, body };
  }));
  const elapsedMs = performance.now() - startedAt;
  const failures = responses.filter(response => response.status !== 200);
  assert.equal(failures.length, 0, `${failures.length} of ${responses.length} requests failed after ${elapsedMs.toFixed(0)} ms: ${failures.slice(0, 3).map(item => `${item.route} (${item.status})`).join(', ')}`);
  for (const result of responses.filter(response => response.route.startsWith('/api/'))) assert.doesNotThrow(() => JSON.parse(result.body), `${result.route} should return JSON`);
  assert.equal(responses.length, 1000);
  assert.ok(elapsedMs < 30000, `1000 requests took ${elapsedMs.toFixed(0)} ms`);
});
