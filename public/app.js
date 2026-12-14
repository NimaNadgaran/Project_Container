const state = {
  user: null,
  page: 'dashboard',
  projects: [],
  admin: null,
  project: null,
  activeStageId: null,
  folder: '',
  fileItems: [],
  search: '',
  authMode: 'login',
  uploads: [],
  latestUploadBatchId: null,
  uploadRunning: false,
  queueCollapsed: false,
  stageEnteringId: null
};

const uploadStore = (() => {
  let database;
  function open() {
    if (!database) database = new Promise((resolve, reject) => {
      const request = indexedDB.open('project-container-upload-queue', 2);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('queues')) db.createObjectStore('queues');
        if (!db.objectStoreNames.contains('uploadItems')) {
          const items = db.createObjectStore('uploadItems', { keyPath: 'key' });
          items.createIndex('userId', 'userId', { unique: false });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return database;
  }
  async function transact(storeName, mode, callback) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const result = callback(store);
      tx.oncomplete = () => resolve(result?.result);
      tx.onerror = () => reject(tx.error);
    });
  }
  return {
    save: async (userId, uploads) => transact('uploadItems', 'readwrite', store => {
      for (const upload of uploads) store.put({ key: `${userId}::${upload.id}`, userId, upload });
    }),
    remove: (userId, uploadId) => transact('uploadItems', 'readwrite', store => store.delete(`${userId}::${uploadId}`)),
    load: async userId => {
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['uploadItems', 'queues'], 'readwrite');
        const items = tx.objectStore('uploadItems');
        const records = items.index('userId').getAll(userId);
        const legacyStore = tx.objectStore('queues');
        const legacy = legacyStore.get(userId);
        tx.oncomplete = () => {
          const saved = records.result.map(record => record.upload);
          const oldItems = Array.isArray(legacy.result) ? legacy.result : [];
          if (oldItems.length) {
            const migration = db.transaction(['uploadItems', 'queues'], 'readwrite');
            const migrate = migration.objectStore('uploadItems');
            for (const upload of oldItems) migrate.put({ key: `${userId}::${upload.id}`, userId, upload });
            migration.objectStore('queues').delete(userId);
            migration.oncomplete = () => resolve([...saved, ...oldItems]);
            migration.onerror = () => reject(migration.error);
          } else resolve(saved);
        };
        tx.onerror = () => reject(tx.error);
      });
    },
    clear: async userId => {
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['uploadItems', 'queues'], 'readwrite');
        const store = tx.objectStore('uploadItems');
        const keys = store.index('userId').getAllKeys(userId);
        const legacy = tx.objectStore('queues');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        keys.onsuccess = () => keys.result.forEach(key => store.delete(key));
        legacy.delete(userId);
      });
    }
  };
})();

const authView = document.querySelector('#auth-view');
const landingView = document.querySelector('#landing-view');
const appView = document.querySelector('#app-view');
const bootView = document.querySelector('#boot-view');
const viewContent = document.querySelector('#view-content');
const modalRoot = document.querySelector('#modal-root');
const toastRoot = document.querySelector('#toast-root');
const folderPicker = document.createElement('input');
folderPicker.type = 'file';
folderPicker.multiple = true;
folderPicker.setAttribute('webkitdirectory', '');
folderPicker.setAttribute('directory', '');
folderPicker.hidden = true;
document.body.append(folderPicker);

const textExtensions = new Set(['txt','md','markdown','json','js','jsx','ts','tsx','css','html','xml','yaml','yml','toml','ini','env','py','rb','go','rs','java','c','cc','cpp','h','hpp','sql','sh','bash','log','csv','svg','php']);
const iconTones = ['tone-green', 'tone-gold', 'tone-lilac', 'tone-blue'];

function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

function formatBytes(bytes = 0) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const amount = bytes / (1024 ** index);
  return `${amount >= 100 || index === 0 ? Math.round(amount) : amount.toFixed(1)} ${units[index]}`;
}

function formatDate(timestamp) {
  if (!timestamp) return '—';
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: new Date(timestamp).getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined }).format(new Date(timestamp));
}

function initials(value = 'U') {
  return value.trim().split(/\s+/).slice(0, 2).map(part => part[0] || '').join('').toUpperCase() || 'U';
}

function iconFor(projectId = '') {
  let hash = 0;
  for (const char of projectId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return { tone: iconTones[hash % iconTones.length], glyph: ['▱', '◈', '▤', '⌘'][hash % 4] };
}

function fileKind(name = '') {
  const extension = name.split('.').pop().toLowerCase();
  if (['png','jpg','jpeg','gif','webp','svg','heic','ico'].includes(extension)) return { type: 'image', glyph: '▧' };
  if (['mp4','mov','webm','avi','mp3','wav','m4a','aac'].includes(extension)) return { type: 'media', glyph: '♫' };
  if (['js','jsx','ts','tsx','py','go','rs','java','c','cc','cpp','sh','php','sql','html','css'].includes(extension)) return { type: 'code', glyph: '</>' };
  return { type: 'file', glyph: ['pdf','doc','docx'].includes(extension) ? '▤' : '≡' };
}

function fileUrl(projectId, stageId, filePath, download = false) {
  const query = new URLSearchParams({ projectId, stageId, path: filePath });
  if (download) query.set('download', '1');
  return `/api/file?${query}`;
}

async function api(url, options = {}) {
  const headers = new Headers(options.headers || {});
  let body = options.body;
  if (body !== undefined && !(body instanceof Blob) && !(body instanceof FormData) && typeof body !== 'string') {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(body);
  }
  const response = await fetch(url, { credentials: 'same-origin', ...options, headers, body });
  const contentType = response.headers.get('content-type') || '';
  const result = contentType.includes('application/json') ? await response.json() : null;
  if (!response.ok) throw new Error(result?.error || `Request failed (${response.status}).`);
  return result;
}

function showToast(message, type = 'success') {
  const toast = document.createElement('div');
  toast.className = `toast ${type === 'error' ? 'error' : ''}`;
  toast.innerHTML = `<span class="toast-icon">${type === 'error' ? '!' : '✓'}</span><span>${escapeHtml(message)}</span>`;
  toastRoot.append(toast);
  window.setTimeout(() => toast.remove(), 3800);
}

function setAuthMode(mode) {
  state.authMode = mode;
  document.querySelectorAll('[data-auth-tab]').forEach(button => {
    const active = button.dataset.authTab === mode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  });
  const signup = mode === 'signup';
  document.querySelector('#signup-fields').hidden = !signup;
  document.querySelector('#auth-title').textContent = signup ? 'Make room for your work' : 'Welcome back';
  document.querySelector('#auth-subtitle').textContent = signup ? 'Create your account and start a workspace.' : 'Sign in to pick up where you left off.';
  document.querySelector('#auth-submit span:first-child').textContent = signup ? 'Create account' : 'Sign in';
  document.querySelector('#auth-password').autocomplete = signup ? 'new-password' : 'current-password';
  const identifier = document.querySelector('#auth-email');
  identifier.type = signup ? 'email' : 'text';
  identifier.autocomplete = signup ? 'email' : 'username';
  identifier.placeholder = signup ? 'you@example.com' : 'you@example.com or username';
  document.querySelector('#auth-identifier-label').textContent = signup ? 'Email address' : 'Email address or admin username';
  document.querySelector('#auth-message').hidden = true;
}

function showAuth() {
  bootView.hidden = true;
  landingView.hidden = true;
  appView.hidden = true;
  authView.hidden = false;
  setAuthMode(state.authMode || 'login');
}

function showLanding() {
  bootView.hidden = true;
  authView.hidden = true;
  appView.hidden = true;
  landingView.hidden = false;
}

function showApp() {
  bootView.hidden = true;
  landingView.hidden = true;
  authView.hidden = true;
  appView.hidden = false;
  syncAccount();
  renderNavigation();
  renderCurrentPage();
}

function syncAccount() {
  document.querySelector('#sidebar-name').textContent = state.user.name;
  document.querySelector('#sidebar-user-id').textContent = `@${state.user.userId}`;
  document.querySelector('#sidebar-avatar').textContent = initials(state.user.name);
  document.querySelector('#topbar-avatar').textContent = initials(state.user.name);
  document.querySelector('#topbar-user-name').textContent = state.user.name.split(' ')[0];
  const owned = state.projects.filter(project => project.access === 'owner');
  const used = owned.reduce((total, project) => total + Number(project.bytes || 0), 0);
  const largestProject = Math.max(0, ...owned.map(project => Number(project.bytes || 0)));
  document.querySelector('#owned-count').textContent = owned.length;
  document.querySelector('#storage-label').innerHTML = `${formatBytes(used)} <small>used</small>`;
  document.querySelector('#storage-meter').style.width = `${Math.min(100, largestProject / (100 * 1024 ** 3) * 100)}%`;
  document.querySelector('.storage-foot span:first-child').textContent = 'Largest project';
  const recent = state.projects.slice(0, 4);
  document.querySelector('#sidebar-recent').innerHTML = recent.length ? recent.map(project => `<button class="recent-link" data-open-project="${escapeHtml(project.id)}"><span class="recent-dot"></span><span>${escapeHtml(project.name)}</span></button>`).join('') : '<div class="sidebar-empty">Your recent projects<br>will show up here.</div>';
  const adminButton = document.querySelector('[data-page="admin"]');
  if (state.user.role === 'admin' && !adminButton) {
    const button = document.createElement('button');
    button.className = 'nav-item';
    button.dataset.page = 'admin';
    button.innerHTML = '<span class="nav-icon">♙</span>People & access';
    document.querySelector('.side-nav').append(button);
  }
  if (state.user.role !== 'admin' && adminButton) adminButton.remove();
}

async function refreshDashboard() {
  const result = await api('/api/dashboard');
  state.projects = result.projects;
  state.admin = result.admin;
  syncAccount();
}

function renderNavigation() {
  document.querySelectorAll('.nav-item').forEach(button => button.classList.toggle('active', button.dataset.page === state.page || (state.page === 'project' && button.dataset.page === 'projects')));
  const titles = { dashboard: 'Overview', projects: 'My projects', shared: 'Shared with me', account: 'Account settings', admin: 'People & access', project: state.project?.name || 'Project' };
  document.querySelector('#topbar-title').textContent = titles[state.page] || 'Overview';
  document.querySelector('#topbar-kicker').textContent = state.page === 'project' ? 'PROJECT SPACE' : 'YOUR WORKSPACE';
}

function projectCard(project) {
  const icon = iconFor(project.id);
  const owner = project.access === 'owner';
  return `<article class="project-card" data-open-project="${escapeHtml(project.id)}" tabindex="0" role="button" aria-label="Open ${escapeHtml(project.name)}">
    <div class="project-card-top"><span class="project-icon ${icon.tone}">${icon.glyph}</span><button class="card-more" data-project-menu="${escapeHtml(project.id)}" aria-label="Project options">···</button></div>
    <h3>${escapeHtml(project.name)}</h3><p>${escapeHtml(project.description || 'A space for files, notes, and what comes next.')}</p>
    <div class="project-card-foot"><span>${project.stageCount} ${project.stageCount === 1 ? 'stage' : 'stages'}</span><span>·</span><span>${project.fileCount} ${project.fileCount === 1 ? 'file' : 'files'}</span><span class="foot-spacer"></span>${owner ? '' : `<span class="access-tag">${escapeHtml(project.access)}</span>`}<span>${formatDate(project.updatedAt)}</span></div>
  </article>`;
}

function emptyState(icon, title, copy, buttonText = '', buttonAction = '') {
  return `<div class="empty-state"><div><div class="empty-icon">${icon}</div><h3>${escapeHtml(title)}</h3><p>${escapeHtml(copy)}</p>${buttonText ? `<button class="button button-secondary" ${buttonAction}>${escapeHtml(buttonText)}</button>` : ''}</div></div>`;
}

function renderDashboard() {
  const owned = state.projects.filter(project => project.access === 'owner');
  const shared = state.projects.filter(project => project.access !== 'owner');
  const firstName = state.user.name.split(' ')[0];
  return `<section class="welcome-banner"><div class="welcome-copy"><div class="page-kicker">A GOOD PLACE TO PICK UP</div><h1>Good to see you, ${escapeHtml(firstName)}.</h1><p>Your next idea, next version, or next big thing starts here.</p><button class="button button-primary" data-action="new-project"><span class="button-icon">＋</span> Start a project <span>→</span></button></div><div class="banner-art" aria-hidden="true"><div class="art-ring"></div><div class="art-ring ring-two"></div><div class="art-card card-back"><span class="art-card-line"></span><span class="art-card-line short"></span></div><div class="art-card card-front"><span class="art-card-dots"><i></i><i></i><i></i></span><span class="art-card-line"></span><span class="art-card-line short"></span></div></div></section>
    <section><div class="section-heading"><div><h2>Your projects</h2><p>All the work you’re keeping close.</p></div>${owned.length ? '<button class="text-button" data-page="projects">See all <span>→</span></button>' : ''}</div>${owned.length ? `<div class="project-grid">${owned.slice(0, 3).map(projectCard).join('')}</div>` : emptyState('▣', 'A space with your name on it', 'Create a project, then bring in an entire folder to get started.', 'Create your first project', 'data-action="new-project"')}</section>
    ${shared.length ? `<section class="shared-section"><div class="section-heading"><div><h2>Shared with you</h2><p>Projects someone invited you into.</p></div><button class="text-button" data-page="shared">View shared <span>→</span></button></div><div class="shared-list">${shared.slice(0, 4).map(project => { const icon = iconFor(project.id); return `<div class="shared-row" data-open-project="${escapeHtml(project.id)}"><span class="project-icon ${icon.tone}">${icon.glyph}</span><div class="shared-row-copy"><strong>${escapeHtml(project.name)}</strong><small>By ${escapeHtml(project.ownerName)} <span>·</span> ${project.stageCount} stages</small></div><span class="shared-row-meta">${escapeHtml(project.access)} access</span><span class="switch-caret">→</span></div>`; }).join('')}</div></section>` : ''}`;
}

function renderProjectList(projects, title, copy, ownedOnly = false) {
  const action = ownedOnly ? '<button class="button button-primary" data-action="new-project"><span class="button-icon">＋</span> New project</button>' : '';
  return `<div class="page-header"><div><div class="page-kicker">YOUR FILES, IN CONTEXT</div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(copy)}</p></div>${action}</div>${projects.length ? `<div class="list-panel"><div class="list-panel-head"><span>PROJECT</span><span>ACCESS</span><span>STAGES</span><span>UPDATED</span></div>${projects.map(project => { const icon = iconFor(project.id); return `<div class="list-panel-row" data-open-project="${escapeHtml(project.id)}"><div class="list-project"><span class="project-icon ${icon.tone}">${icon.glyph}</span><span class="list-project-copy"><strong>${escapeHtml(project.name)}</strong><small>${escapeHtml(project.description || (project.access === 'owner' ? 'Your project' : `Shared by ${project.ownerName}`))}</small></span></div><span class="list-cell"><span class="access-pill">${escapeHtml(project.access === 'owner' ? 'Owner' : project.access)}</span></span><span class="list-cell">${project.stageCount} stages</span><span class="list-cell">${formatDate(project.updatedAt)}</span></div>`; }).join('')}</div>` : emptyState('▱', ownedOnly ? 'Nothing here just yet' : 'No shared projects yet', ownedOnly ? 'Create a project to give your files a home.' : 'When someone shares a project with your user ID, it will show up here.', ownedOnly ? 'Create a project' : '', ownedOnly ? 'data-action="new-project"' : '')}`;
}

function renderAccount() {
  return `<div class="page-header"><div><div class="page-kicker">YOUR SPACE, YOUR SETTINGS</div><h1>Account settings</h1><p>Keep your profile details up to date.</p></div></div>
    <section class="settings-card"><h2>Your unique ID</h2><p>Other people can use this ID to share projects with you. You can change it whenever you like.</p><form class="settings-form" id="user-id-form"><div class="field-block"><label class="field-label" for="settings-user-id">User ID</label><div class="field-wrap"><span class="field-icon">@</span><input id="settings-user-id" name="userId" value="${escapeHtml(state.user.userId)}" maxlength="24" autocomplete="off" required></div></div><button class="button button-primary" type="submit">Save ID</button></form><div class="settings-info"><div class="settings-stat"><small>DISPLAY NAME</small><strong>${escapeHtml(state.user.name)}</strong></div><div class="settings-stat"><small>EMAIL ADDRESS</small><strong>${escapeHtml(state.user.email)}</strong></div><div class="settings-stat"><small>ACCOUNT TYPE</small><strong>${state.user.role === 'admin' ? 'Administrator' : 'Member'}</strong></div></div></section>
    <section class="settings-card"><h2>Sign out</h2><p>Sign out of this workspace on this device.</p><button class="button button-secondary" data-action="logout">Sign out</button></section>`;
}

function renderAdmin() {
  if (state.user.role !== 'admin' || !state.admin) return emptyState('♙', 'Administrator access required', 'This area is only available to the workspace administrator.');
  const users = state.admin.users;
  const projects = state.admin.projects;
  return `<div class="page-header"><div><div class="page-kicker">WORKSPACE ADMINISTRATION</div><h1>People & access</h1><p>Manage accounts and project assignments. Project files stay private.</p></div><span class="access-tag">${users.length} ${users.length === 1 ? 'person' : 'people'}</span></div>
    <div class="admin-layout"><section class="admin-panel"><div class="admin-panel-head"><h2>People in this workspace</h2><p>Account details and the projects they can access.</p></div><div class="admin-table-head"><span>PERSON</span><span>PROJECTS</span><span>ROLE</span></div>${users.map(person => `<div class="admin-user-row"><div class="admin-person"><span class="user-avatar">${initials(person.name)}</span><span class="admin-person-copy"><strong>${escapeHtml(person.name)} <small>@${escapeHtml(person.userId)}</small></strong><small>${escapeHtml(person.email)}</small></span></div><span class="admin-cell">${person.ownedCount} owned · ${person.sharedCount} shared</span><span><span class="role-tag ${person.role === 'admin' ? 'admin' : ''}">${escapeHtml(person.role)}</span></span></div>`).join('')}</section>
    <section class="admin-panel"><div class="admin-panel-head"><h2>Project assignments</h2><p>Access management only. File contents are not visible here.</p></div><div class="assignment-box"><h3>Give someone access</h3><form id="assignment-form" class="assignment-controls"><select class="select-input" name="userId" aria-label="Choose a person" required><option value="">Choose a person…</option>${users.map(person => `<option value="${escapeHtml(person.userId)}">${escapeHtml(person.name)} · @${escapeHtml(person.userId)}</option>`).join('')}</select><select class="select-input" name="projectId" aria-label="Choose a project" required><option value="">Choose a project…</option>${projects.map(project => `<option value="${escapeHtml(project.id)}">${escapeHtml(project.name)} · ${escapeHtml(project.ownerName)}</option>`).join('')}</select><select class="select-input" name="access" aria-label="Choose access"><option value="view">Can view</option><option value="edit">Can edit</option></select><button class="button button-primary" type="submit">Assign access</button></form></div><div class="assignment-box"><h3>Current assignments <span class="role-tag">${projects.length} projects</span></h3><div class="assignment-projects">${projects.length ? projects.map(project => `<div class="assignment-project"><div class="assignment-project-head"><strong>${escapeHtml(project.name)}</strong><small>Owner: ${escapeHtml(project.ownerName)}</small></div><div class="assignment-members">${project.members.length ? project.members.map(member => `<span class="member-chip">@${escapeHtml(member.userId)} · ${escapeHtml(member.access)}<button data-remove-assignment="${escapeHtml(project.id)}" data-user-id="${escapeHtml(member.userId)}" title="Remove access">×</button></span>`).join('') : '<span class="admin-cell">No assignments</span>'}</div></div>`).join('') : '<span class="admin-cell">Projects will appear here.</span>'}</div></div></section></div>`;
}

function renderCurrentPage() {
  renderNavigation();
  if (state.page === 'project' && state.project) {
    renderProjectWorkspace();
    return;
  }
  syncProjectLocation(null);
  const owned = state.projects.filter(project => project.access === 'owner');
  const shared = state.projects.filter(project => project.access !== 'owner');
  const renderers = {
    dashboard: renderDashboard,
    projects: () => renderProjectList(owned, 'My projects', 'Everything you own, organized by project.', true),
    shared: () => renderProjectList(shared, 'Shared with me', 'Projects others have shared with your account.'),
    account: renderAccount,
    admin: renderAdmin
  };
  viewContent.innerHTML = (renderers[state.page] || renderDashboard)();
}

function syncProjectLocation(project) {
  const url = new URL(window.location.href);
  if (project) {
    url.searchParams.set('projectId', project.id);
    if (state.activeStageId) url.searchParams.set('stageId', state.activeStageId);
    else url.searchParams.delete('stageId');
    if (state.folder) url.searchParams.set('path', state.folder);
    else url.searchParams.delete('path');
    try {
      localStorage.setItem('project-container-last-project', JSON.stringify({
        projectId: project.id,
        stageId: state.activeStageId,
        path: state.folder
      }));
    } catch { /* The URL still preserves the current project when storage is unavailable. */ }
  } else {
    url.searchParams.delete('projectId');
    url.searchParams.delete('stageId');
    url.searchParams.delete('path');
  }
  window.history.replaceState(window.history.state, '', url);
}

async function restoreProjectFromLocation(route = new URLSearchParams(window.location.search)) {
  let savedRoute = null;
  if (!route.has('projectId')) {
    try { savedRoute = JSON.parse(localStorage.getItem('project-container-last-project') || 'null'); }
    catch { savedRoute = null; }
  }
  const projectId = route.get('projectId') || savedRoute?.projectId;
  if (projectId) {
    await openProject(projectId, route.get('stageId') || savedRoute?.stageId, route.get('path') ?? savedRoute?.path ?? '');
  }
}

async function openProject(projectId, stageId = null, folder = '') {
  viewContent.innerHTML = '<div class="workspace-loading"><span class="spinner"></span><span>Opening project…</span></div>';
  try {
    const result = await api(`/api/projects/detail?projectId=${encodeURIComponent(projectId)}`);
    state.project = result.project;
    state.project.stages = result.stages;
    state.project.members = result.members;
    state.project.canEdit = result.canEdit;
    state.activeStageId = result.stages.some(stage => stage.id === stageId) ? stageId : result.stages[0]?.id || null;
    state.folder = folder;
    state.search = '';
    state.page = 'project';
    await loadFiles();
    renderCurrentPage();
  } catch (error) { showToast(error.message, 'error'); renderCurrentPage(); }
}

async function refreshOpenProject(projectId, stageId) {
  if (!state.project || state.project.id !== projectId) return;
  const result = await api(`/api/projects/detail?projectId=${encodeURIComponent(projectId)}`);
  state.project = { ...result.project, stages: result.stages, members: result.members, canEdit: result.canEdit };
  state.activeStageId = result.stages.some(stage => stage.id === stageId) ? stageId : result.stages[0]?.id || null;
  await loadFiles();
  renderProjectWorkspace();
}

async function loadFiles() {
  if (!state.project || !state.activeStageId) { state.fileItems = []; return; }
  const query = new URLSearchParams({ projectId: state.project.id, stageId: state.activeStageId });
  if (state.folder) query.set('path', state.folder);
  const result = await api(`/api/files?${query}`);
  state.fileItems = result.items;
}

function renderProjectWorkspace() {
  const project = state.project;
  if (!project) return;
  syncProjectLocation(project);
  const stage = project.stages.find(row => row.id === state.activeStageId);
  const enteringStageId = state.stageEnteringId;
  const icon = iconFor(project.id);
  const breadcrumbs = state.folder.split('/').filter(Boolean);
  const parentFolder = breadcrumbs.slice(0, -1).join('/');
  const stageTabs = project.stages.map(item => `<button class="stage-tab ${item.id === stage?.id ? 'active' : ''} ${item.id === state.stageEnteringId ? 'stage-tab-enter' : ''}" data-stage-id="${escapeHtml(item.id)}"><span>${escapeHtml(item.name)}</span><span class="stage-tab-count">${item.fileCount || 0}</span></button>`).join('');
  state.stageEnteringId = null;
  const dependency = stage?.dependsOnName ? `<div class="stage-dependency"><span class="dependency-dot"></span><span>This stage builds on <strong>${escapeHtml(stage.dependsOnName)}</strong>; its files are kept separately.</span></div>` : '';
  const pathCrumbs = `<button data-folder="">All files</button>${breadcrumbs.map((part, index) => `<span>›</span>${index === breadcrumbs.length - 1 ? `<span class="crumb-current">${escapeHtml(part)}</span>` : `<button data-folder="${escapeHtml(breadcrumbs.slice(0, index + 1).join('/'))}">${escapeHtml(part)}</button>`}`).join('')}`;
  const rows = state.fileItems.map(item => {
    if (item.type === 'folder') return `<div class="file-row" data-open-folder="${escapeHtml(item.path)}"><div class="file-name-cell"><span class="file-type-icon folder">▰</span><span class="file-name-main">${escapeHtml(item.name)}</span></div><span class="file-size-cell">Folder</span><span class="file-date-cell">—</span><span></span><button class="file-action file-remove" data-remove-file="${escapeHtml(item.path)}" data-remove-folder="true" title="Remove folder and its contents" aria-label="Remove folder ${escapeHtml(item.name)}">×</button></div>`;
    const kind = fileKind(item.name);
    return `<div class="file-row" data-open-file="${escapeHtml(item.path)}"><div class="file-name-cell"><span class="file-type-icon ${kind.type}">${kind.glyph}</span><span class="file-name-main">${escapeHtml(item.name)}<small class="file-name-sub">${escapeHtml(item.path)}</small></span></div><span class="file-size-cell">${formatBytes(item.size)}</span><span class="file-date-cell">${formatDate(item.modifiedAt)}</span><button class="file-action" data-download-file="${escapeHtml(item.path)}" title="Download file" aria-label="Download ${escapeHtml(item.name)}">↓</button><button class="file-action file-remove" data-remove-file="${escapeHtml(item.path)}" title="Remove file" aria-label="Remove ${escapeHtml(item.name)}">×</button></div>`;
  }).join('');
  viewContent.innerHTML = `<div class="page-header project-header"><div><div class="project-crumb"><button data-page="${project.access === 'owner' ? 'projects' : 'shared'}">Projects</button><span>›</span><span>${escapeHtml(project.ownerName)}</span></div><div class="project-title-row"><span class="project-icon ${icon.tone}">${icon.glyph}</span><h1>${escapeHtml(project.name)}</h1><span class="access-tag project-access">${escapeHtml(project.access)}</span></div><p class="project-subline">${escapeHtml(project.description || 'A project space')} · owned by ${escapeHtml(project.ownerName)}</p></div><div class="page-actions">${project.access === 'owner' ? '<button class="button button-secondary" data-action="edit-project"><span class="button-icon">✎</span> Edit</button><button class="button button-secondary" data-action="share-project"><span class="button-icon">⇄</span> Share</button>' : ''}<a class="button button-secondary" href="/api/archive?projectId=${encodeURIComponent(project.id)}"><span class="button-icon">↓</span> Download project</a></div></div>
    <div class="project-tabs-row"><div class="stage-tabs-scroll"><button class="stage-scroll-cue stage-scroll-left" data-stage-scroll="left" aria-label="Scroll stages left" hidden>‹</button><div class="stage-tabs">${stageTabs}</div><button class="stage-scroll-cue stage-scroll-right" data-stage-scroll="right" aria-label="Scroll stages right" hidden>›</button></div>${project.canEdit ? '<div class="stage-tab-actions"><button class="button button-quiet stage-reorder" data-action="reorder-stages">↕ Reorder</button><button class="button button-quiet stage-add" data-action="new-stage">＋ Add stage</button></div>' : ''}</div>${dependency}
    <div class="project-toolbar"><div class="breadcrumbs">${pathCrumbs}</div><div class="project-toolbar-right"><label class="search-box"><span>⌕</span><input id="file-search" type="search" value="${escapeHtml(state.search)}" placeholder="Find a file…" aria-label="Find a file"></label><a class="text-button" href="/api/archive?projectId=${encodeURIComponent(project.id)}&stageId=${encodeURIComponent(state.activeStageId)}" download>Download stage ↓</a></div></div>
    ${project.canEdit ? `<section class="drop-zone" id="drop-zone"><div class="drop-zone-copy"><span class="upload-cloud">↥</span><div><strong>Drop a folder or files to upload</strong><p>Folders keep their structure. Large uploads can resume after a connection drops.</p></div></div><div class="drop-zone-actions"><button class="button button-secondary" data-action="browse-folder">Choose folder</button><button class="button button-primary" data-action="browse-files">Upload files</button></div></section>` : ''}
    <section class="file-panel"><div class="file-panel-head"><span>NAME</span><span>SIZE</span><span>UPDATED</span><span></span><span></span></div>${rows || `<div class="file-empty">${state.search ? 'No files match that search.' : 'This stage is empty. Add files whenever you are ready.'}</div>`}</section><div class="project-footer"><span>${state.fileItems.length} ${state.fileItems.length === 1 ? 'item' : 'items'} ${state.folder ? `in ${escapeHtml(state.folder)}` : 'in this folder'}</span><span>Separate files · resumable uploads · private by default</span></div>`;
  const backButton = document.createElement('button');
  backButton.className = 'folder-back';
  backButton.dataset.folder = parentFolder;
  backButton.disabled = breadcrumbs.length === 0;
  backButton.setAttribute('aria-label', 'Go to parent folder');
  backButton.textContent = 'Back';
  const breadcrumbsEl = viewContent.querySelector('.breadcrumbs');
  breadcrumbsEl?.prepend(backButton);
  const dropZone = viewContent.querySelector('#drop-zone');
  if (breadcrumbsEl && dropZone) {
    breadcrumbsEl.classList.add('breadcrumbs-under-upload');
    dropZone.insertAdjacentElement('afterend', breadcrumbsEl);
  }
  syncFileSearch();
  syncStageScrollCues();
  if (enteringStageId) requestAnimationFrame(() => {
    [...viewContent.querySelectorAll('.stage-tab')].find(tab => tab.dataset.stageId === enteringStageId)?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
  });
  bindDropZone();
}

function syncStageScrollCues() {
  const wrapper = viewContent.querySelector('.stage-tabs-scroll');
  const tabs = wrapper?.querySelector('.stage-tabs');
  if (!wrapper || !tabs) return;
  const overflowing = tabs.scrollWidth > tabs.clientWidth + 1;
  wrapper.classList.toggle('has-overflow', overflowing);
  wrapper.querySelectorAll('.stage-scroll-cue').forEach(button => { button.hidden = !overflowing; });
}

function syncFileSearch() {
  const input = document.querySelector('#file-search');
  const panel = document.querySelector('.file-panel');
  if (!input || !panel) return;
  const query = input.value.trim().toLowerCase();
  let visibleCount = 0;
  const rows = panel.querySelectorAll('.file-row');
  rows.forEach(row => {
    const matches = row.querySelector('.file-name-main')?.textContent.toLowerCase().includes(query) ?? false;
    row.hidden = !matches;
    if (matches) visibleCount += 1;
  });
  panel.querySelector('.search-empty')?.remove();
  const emptyState = panel.querySelector('.file-empty:not(.search-empty)');
  if (emptyState) emptyState.textContent = query && state.fileItems.length ? 'No files match that search.' : 'This stage is empty. Add files whenever you are ready.';
  if (query && rows.length && visibleCount === 0) {
    panel.insertAdjacentHTML('beforeend', '<div class="file-empty search-empty">No files match that search.</div>');
  }
}

function showModal(title, description, body, wide = false) {
  modalRoot.innerHTML = `<div class="modal-backdrop" data-close-modal><section class="modal-card ${wide ? 'modal-wide' : ''}" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}"><div class="modal-head"><div><h2>${escapeHtml(title)}</h2><p>${escapeHtml(description)}</p></div><button class="modal-close" data-close-modal aria-label="Close">×</button></div>${body}</section></div>`;
}

function closeModal() { modalRoot.innerHTML = ''; }

function persistUploadQueue(uploads) {
  if (!state.user) return Promise.resolve();
  const pending = uploads.filter(upload => upload.status !== 'done').map(upload => ({
    ...upload,
    status: upload.status === 'error' ? 'error' : 'queued',
    progress: 0
  }));
  return pending.length ? uploadStore.save(state.user.userId, pending) : Promise.resolve();
}

function showProjectModal() {
  showModal('Start a project', 'Give this work a name. You can add stages and files next.', `<form class="modal-form" id="project-form"><label class="field-label" for="project-name">Project name</label><div class="field-wrap"><input id="project-name" name="name" maxlength="80" placeholder="e.g. Field notes" required autofocus></div><label class="field-label" for="project-description">A short description <span class="field-hint" style="display:inline">optional</span></label><textarea id="project-description" name="description" maxlength="500" placeholder="What are you working on?"></textarea><div class="modal-error" id="modal-error"></div><div class="modal-actions"><button type="button" class="button button-secondary" data-close-modal>Cancel</button><button class="button button-primary" type="submit">Create project <span>→</span></button></div></form>`);
  document.querySelector('#project-name').focus();
}

function showStageModal() {
  const options = state.project.stages.map(stage => `<option value="${escapeHtml(stage.id)}">${escapeHtml(stage.name)}</option>`).join('');
  showModal('Add a stage', 'A new stage starts with its own empty files and folders.', `<form class="modal-form" id="stage-form"><label class="field-label" for="stage-name">Stage name</label><div class="field-wrap"><input id="stage-name" name="name" maxlength="60" placeholder="e.g. Exploration" required></div><label class="field-label" for="stage-parent">Builds on <span class="field-hint" style="display:inline">optional</span></label><select class="select-input" id="stage-parent" name="dependsOnStageId"><option value="">No dependency</option>${options}</select><p class="field-hint">The dependency is recorded for context. This stage’s files stay independent.</p><div class="modal-error" id="modal-error"></div><div class="modal-actions"><button type="button" class="button button-secondary" data-close-modal>Cancel</button><button class="button button-primary" type="submit">Add stage</button></div></form>`);
}

function showStageOrderModal() {
  const stages = state.project.stages;
  const rows = stages.map((stage, index) => `<li class="stage-order-item" draggable="true" data-sort-stage="${escapeHtml(stage.id)}"><span class="stage-order-grip" aria-hidden="true">⠿</span><span class="stage-order-number">${index + 1}</span><span class="stage-order-name">${escapeHtml(stage.name)}</span><span class="stage-order-controls"><button type="button" data-move-stage="up" aria-label="Move ${escapeHtml(stage.name)} up" ${index === 0 ? 'disabled' : ''}>↑</button><button type="button" data-move-stage="down" aria-label="Move ${escapeHtml(stage.name)} down" ${index === stages.length - 1 ? 'disabled' : ''}>↓</button></span></li>`).join('');
  showModal('Reorder stages', 'Drag stages into the order you want, then apply your changes.', `<form id="stage-order-form"><ol class="stage-order-list">${rows}</ol><div class="modal-error" id="modal-error"></div><div class="modal-actions"><button type="button" class="button button-secondary" data-close-modal>Cancel</button><button class="button button-primary" type="submit">Apply order</button></div></form>`);
}

function updateStageOrderControls() {
  const rows = [...modalRoot.querySelectorAll('.stage-order-item')];
  rows.forEach((row, index) => {
    row.querySelector('.stage-order-number').textContent = String(index + 1);
    const buttons = row.querySelectorAll('[data-move-stage]');
    buttons[0].disabled = index === 0;
    buttons[1].disabled = index === rows.length - 1;
  });
}

function moveStageOrderRow(row, beforeNode) {
  if (!row || beforeNode === row || row.nextElementSibling === beforeNode) return;
  const list = row.parentElement;
  const previousTops = new Map([...list.children].map(item => [item, item.getBoundingClientRect().top]));
  list.insertBefore(row, beforeNode);
  for (const item of list.children) {
    const delta = previousTops.get(item) - item.getBoundingClientRect().top;
    if (delta) item.animate([{ transform: `translateY(${delta}px)` }, { transform: 'translateY(0)' }], { duration: 180, easing: 'ease-out' });
  }
}

async function showShareModal() {
  const members = state.project.members || [];
  const memberMarkup = members.length ? `<div class="share-members">${members.map(member => `<div class="share-member-row"><span class="user-avatar">${initials(member.name)}</span><span class="share-member-info"><strong>${escapeHtml(member.name)}</strong><small>@${escapeHtml(member.userId)}</small></span><select data-member-access="${escapeHtml(member.userId)}" aria-label="${escapeHtml(member.name)} access"><option value="view" ${member.access === 'view' ? 'selected' : ''}>Can view</option><option value="edit" ${member.access === 'edit' ? 'selected' : ''}>Can edit</option></select><button class="share-member-remove" data-remove-member="${escapeHtml(member.userId)}" title="Remove access">×</button></div>`).join('')}</div>` : '<p class="field-hint">No one has access yet.</p>';
  showModal('Share this project', 'Share access using someone’s unique user ID.', `<form class="modal-form" id="share-form"><label class="field-label" for="share-user-id">User ID</label><div class="field-wrap"><span class="field-icon">@</span><input id="share-user-id" name="userId" maxlength="24" placeholder="e.g. alexmorgan" required></div><label class="field-label" for="share-access">Access level</label><select class="select-input" id="share-access" name="access"><option value="view">Can view and download</option><option value="edit">Can view, upload, and add stages</option></select><div class="modal-error" id="modal-error"></div><div class="modal-actions"><button type="button" class="button button-secondary" data-close-modal>Done</button><button class="button button-primary" type="submit">Share project</button></div></form>${memberMarkup}`);
}

function showEditProjectModal() {
  showModal('Edit project details', 'Keep the project name and summary useful for the people you share it with.', `<form class="modal-form" id="edit-project-form"><label class="field-label" for="edit-project-name">Project name</label><div class="field-wrap"><input id="edit-project-name" name="name" maxlength="80" value="${escapeHtml(state.project.name)}" required></div><label class="field-label" for="edit-project-description">Description</label><textarea id="edit-project-description" name="description" maxlength="500" placeholder="What is this project about?">${escapeHtml(state.project.description || '')}</textarea><div class="modal-error" id="modal-error"></div><div class="modal-actions"><button type="button" class="button button-secondary" data-close-modal>Cancel</button><button class="button button-primary" type="submit">Save changes</button></div></form>`);
  document.querySelector('#edit-project-name').focus();
}

async function openPreview(filePath) {
  const name = filePath.split('/').pop();
  const extension = name.split('.').pop().toLowerCase();
  const url = fileUrl(state.project.id, state.activeStageId, filePath);
  showModal(name, filePath, '<div class="preview-body"><div class="preview-loading"><span class="spinner"></span></div></div>', true);
  const preview = document.querySelector('.preview-body');
  try {
    if (['png','jpg','jpeg','gif','webp','svg','heic','ico'].includes(extension)) {
      preview.innerHTML = `<img src="${url}" alt="${escapeHtml(name)}">`;
    } else if (['mp4','mov','webm','avi'].includes(extension)) {
      preview.innerHTML = `<video src="${url}" controls playsinline preload="metadata"></video>`;
    } else if (['mp3','wav','m4a','aac'].includes(extension)) {
      preview.innerHTML = `<audio src="${url}" controls preload="metadata"></audio>`;
    } else if (extension === 'pdf') {
      preview.innerHTML = `<iframe src="${url}" title="${escapeHtml(name)}"></iframe>`;
    } else if (textExtensions.has(extension)) {
      const head = await fetch(url, { method: 'HEAD', credentials: 'same-origin' });
      const size = Number(head.headers.get('content-length') || 0);
      if (!head.ok) throw new Error('Could not open this file.');
      const previewLimit = 3 * 1024 * 1024;
      const response = await fetch(url, { credentials: 'same-origin', headers: size > previewLimit ? { range: `bytes=0-${previewLimit - 1}` } : {} });
      if (!response.ok) throw new Error('Could not open this file.');
      const partialNote = size > previewLimit ? `<div class="preview-note">Showing the first ${formatBytes(previewLimit)} of ${formatBytes(size)}. <a href="${fileUrl(state.project.id, state.activeStageId, filePath, true)}">Download full file</a></div>` : '';
      preview.innerHTML = `<pre>${escapeHtml(await response.text())}</pre>${partialNote}`;
    } else {
      preview.innerHTML = `<div class="preview-note">There’s no browser preview for this file type.<br><br><a class="button button-secondary" href="${fileUrl(state.project.id, state.activeStageId, filePath, true)}">Download file</a></div>`;
    }
  } catch (error) {
    preview.innerHTML = `<div class="preview-note">${escapeHtml(error.message)}<br><br><a class="button button-secondary" href="${fileUrl(state.project.id, state.activeStageId, filePath, true)}">Download file</a></div>`;
  }
}

let queueRenderTimer = null;
function renderQueue() {
  if (queueRenderTimer !== null) return;
  queueRenderTimer = window.setTimeout(() => {
    queueRenderTimer = null;
    renderQueueNow();
  }, 120);
}

function renderQueueNow() {
  const existing = document.querySelector('.upload-queue');
  const queueScrollTop = existing?.querySelector('.queue-items')?.scrollTop ?? 0;
  if (!state.uploads.length) { existing?.remove(); if (state.user) uploadStore.clear(state.user.userId).catch(() => {}); return; }
  state.uploads.sort((a, b) => Number(b.status === 'error') - Number(a.status === 'error'));
  const completed = state.uploads.filter(upload => upload.status === 'done').length;
  const busy = state.uploads.filter(upload => upload.status === 'uploading' || upload.status === 'checking').length;
  const checking = state.uploads.some(upload => upload.status === 'checking');
  const title = checking ? 'Checking saved chunks' : busy ? `Uploading ${busy} ${busy === 1 ? 'file' : 'files'}` : completed === state.uploads.length ? 'Uploads complete' : 'Upload queue';
  const body = state.queueCollapsed ? '' : `<div class="queue-items">${state.uploads.map(upload => `<div class="queue-item"><div class="queue-item-top"><span class="queue-file-icon">${fileKind(upload.path).glyph}</span><span class="queue-file-copy"><strong title="${escapeHtml(upload.path)}">${escapeHtml(upload.path)}</strong><small>${formatBytes(upload.file.size)} · ${upload.status === 'done' ? 'Saved to this stage' : upload.status === 'checking' ? 'Verifying saved chunks against this file' : upload.status === 'uploading' ? 'Resumable upload in progress' : upload.status === 'error' ? 'Upload stopped' : 'Waiting to upload'}</small></span><span class="queue-status ${upload.status === 'error' ? 'error' : upload.status === 'done' ? 'done' : ''}">${upload.status === 'done' ? 'SAVED' : upload.status === 'error' ? 'ERROR' : upload.status === 'checking' ? 'CHECK' : `${Math.floor(upload.progress)}%`}</span></div><div class="queue-track"><span style="width:${upload.progress}%"></span></div>${upload.error ? `<div class="queue-error"><span>${escapeHtml(upload.error)}</span><button class="queue-retry" data-retry-upload="${escapeHtml(upload.id)}">Retry</button></div>` : ''}</div>`).join('')}</div>`;
  const markup = `<aside class="upload-queue"><div class="upload-queue-head"><span class="upload-queue-mark">↥</span><span class="upload-queue-head-copy"><strong>${title}</strong><small>${completed} of ${state.uploads.length} files saved</small></span><button class="queue-collapse" data-action="collapse-queue" aria-label="${state.queueCollapsed ? 'Expand' : 'Collapse'} upload queue">${state.queueCollapsed ? '⌃' : '⌄'}</button><button class="queue-collapse" data-action="dismiss-queue" aria-label="Dismiss upload queue">×</button></div>${body}</aside>`;
  if (existing) {
    const parsed = document.createElement('div');
    parsed.innerHTML = markup;
    const replacement = parsed.firstElementChild;
    const previousItems = existing.querySelector('.queue-items');
    const nextItems = replacement.querySelector('.queue-items');
    if (previousItems && nextItems) {
      previousItems.innerHTML = nextItems.innerHTML;
      nextItems.replaceWith(previousItems);
    }
    existing.replaceWith(replacement);
  } else document.body.insertAdjacentHTML('beforeend', markup);
  const updatedItems = document.querySelector('.upload-queue .queue-items');
  if (updatedItems && !state.queueCollapsed && queueScrollTop) {
    requestAnimationFrame(() => { if (updatedItems.isConnected) updatedItems.scrollTop = queueScrollTop; });
  }
  const batch = state.latestUploadBatchId ? state.uploads.filter(upload => upload.batchId === state.latestUploadBatchId) : [];
  if (batch.length) {
    const total = Math.max(batch.length, ...batch.map(upload => Number(upload.batchTotal) || 0));
    const done = Math.max(total - batch.length, batch.filter(upload => upload.status === 'done').length);
    const summary = document.querySelector('.upload-queue-head-copy small');
    if (summary) summary.textContent = `${done} of ${total} files uploaded · ${total - done} remaining`;
  }
}

function addUploads(files) {
  if (!state.project?.canEdit || !state.activeStageId) return;
  const pendingByKey = new Map(state.uploads.filter(upload => upload.status !== 'done').map(upload => [`${upload.path}:${upload.file.size}:${upload.file.lastModified}`, upload]));
  const additions = [];
  const retried = [];
  for (const file of files) {
    const relativePath = file.relativePath || file.webkitRelativePath || file.name;
    const key = `${relativePath}:${file.size}:${file.lastModified}`;
    const existing = pendingByKey.get(key);
    if (existing) {
      if (existing.status === 'error') {
        existing.file = file;
        existing.status = 'queued';
        existing.progress = 0;
        existing.error = '';
      }
      retried.push(existing);
      continue;
    }
    additions.push({ id: crypto.randomUUID(), file, path: relativePath, progress: 0, status: 'queued', error: '', projectId: state.project.id, stageId: state.activeStageId });
  }
  if (!additions.length && !retried.length) return;
  state.latestUploadBatchId = crypto.randomUUID();
  const batchCreatedAt = Date.now();
  const batchTotal = additions.length + retried.length;
  [...additions, ...retried].forEach(upload => { upload.batchId = state.latestUploadBatchId; upload.batchTotal = batchTotal; upload.batchCreatedAt = batchCreatedAt; });
  state.uploads.push(...additions);
  state.queueCollapsed = false;
  persistUploadQueue([...additions, ...retried]).catch(() => {});
  renderQueue();
  void runUploadQueue();
}

async function uploadOne(upload) {
  upload.status = 'uploading';
  upload.error = '';
  renderQueue();
  try {
    const chunkDigests = new Map();
    const digestFor = async (index, size) => {
      const cacheKey = `${size}:${index}`;
      if (chunkDigests.has(cacheKey)) return chunkDigests.get(cacheKey);
      const bytes = await upload.file.slice(index * size, Math.min(upload.file.size, (index + 1) * size)).arrayBuffer();
      const digestBuffer = await crypto.subtle.digest('SHA-256', bytes);
      const digest = [...new Uint8Array(digestBuffer)].map(byte => byte.toString(16).padStart(2, '0')).join('');
      chunkDigests.set(cacheKey, digest);
      return digest;
    };
    const uploadBody = { projectId: upload.projectId, stageId: upload.stageId, path: upload.path, size: upload.file.size, lastModified: upload.file.lastModified };
    let session = await api('/api/uploads/init', { method: 'POST', body: uploadBody });
    const verifySavedChunks = async chunkRecords => {
      const received = new Set();
      const records = chunkRecords || [];
      upload.status = records.length ? 'checking' : 'uploading';
      upload.progress = 0;
      renderQueue();
      for (let position = 0; position < records.length; position++) {
        const record = records[position];
        const expectedSize = Math.min(session.chunkSize, upload.file.size - record.chunkIndex * session.chunkSize);
        if (record.chunkIndex >= 0 && record.chunkIndex < session.chunkCount && record.size === expectedSize) {
          const digest = await digestFor(record.chunkIndex, session.chunkSize);
          if (digest === record.sha256) received.add(record.chunkIndex);
        }
        upload.progress = Math.floor((position + 1) / records.length * 100);
        renderQueue();
      }
      return received;
    };
    let received = await verifySavedChunks(session.receivedChunks);
    if (session.alreadyUploaded) {
      if (received.size === session.chunkCount && (session.receivedChunks || []).length === session.chunkCount) {
        upload.progress = 100;
        upload.status = 'done';
        renderQueue();
        return;
      }
      session = await api('/api/uploads/init', { method: 'POST', body: { ...uploadBody, forceNew: true } });
      received = await verifySavedChunks(session.receivedChunks);
    }
    const totalChunks = session.chunkCount;
    const chunkSize = session.chunkSize;
    let receivedBytes = 0;
    for (const index of received) receivedBytes += Math.min(chunkSize, upload.file.size - index * chunkSize);
    upload.progress = upload.file.size ? Math.floor(receivedBytes / upload.file.size * 100) : 0;
    renderQueue();
    for (let index = 0; index < totalChunks; index++) {
      if (received.has(index)) continue;
      const start = index * chunkSize;
      const chunk = upload.file.slice(start, Math.min(upload.file.size, start + chunkSize));
      const digest = await digestFor(index, chunkSize);
      let saved = false;
      let lastError;
      for (let attempt = 0; attempt < 3 && !saved; attempt++) {
        try {
          const response = await fetch(`/api/uploads/${encodeURIComponent(session.uploadId)}/${index}`, { method: 'PUT', credentials: 'same-origin', headers: { 'X-Chunk-SHA256': digest }, body: chunk });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error || `Upload failed (${response.status}).`);
          saved = true;
        } catch (error) {
          lastError = error;
          if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 450 * (attempt + 1)));
        }
      }
      if (!saved) throw lastError || new Error('Could not upload this part.');
      receivedBytes += chunk.size;
      upload.progress = upload.file.size ? Math.floor(receivedBytes / upload.file.size * 100) : 100;
      renderQueue();
    }
    await api(`/api/uploads/${encodeURIComponent(session.uploadId)}/complete`, { method: 'POST', body: {} });
    upload.progress = 100;
    upload.status = 'done';
    if (state.user) uploadStore.remove(state.user.userId, upload.id).catch(() => {});
    renderQueue();
  } catch (error) {
    upload.status = 'error';
    upload.error = error.message || 'Upload stopped. Retry to continue from saved chunks.';
    persistUploadQueue([upload]).catch(() => {});
    renderQueue();
  }
}

async function runUploadQueue() {
  if (state.uploadRunning) return;
  state.uploadRunning = true;
  const worker = async () => {
    while (true) {
      const next = state.uploads.find(upload => upload.status === 'queued');
      if (!next) break;
      await uploadOne(next);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
  state.uploadRunning = false;
  if (state.uploads.length && state.uploads.every(upload => upload.status === 'done')) {
    showToast('Your files are saved and ready in this stage.');
    if (state.page === 'project' && state.project?.id === state.uploads[0].projectId && state.activeStageId === state.uploads[0].stageId) {
      try { await refreshDashboard(); await refreshOpenProject(state.project.id, state.activeStageId); }
      catch (error) { showToast(error.message, 'error'); }
    } else await refreshDashboard().catch(() => {});
  } else if (state.uploads.some(upload => upload.status === 'error')) {
    showToast('Some files stopped. Retry them to continue the saved upload.', 'error');
  }
}

async function collectDroppedFiles(dataTransfer) {
  const entries = [...(dataTransfer.items || [])].map(item => item.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) return [...dataTransfer.files].map(file => Object.assign(file, { relativePath: file.webkitRelativePath || file.name }));
  const collected = [];
  async function walk(entry, prefix) {
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      Object.defineProperty(file, 'relativePath', { value: `${prefix}${entry.name}`, configurable: true });
      collected.push(file);
      return;
    }
    if (!entry.isDirectory) return;
    const reader = entry.createReader();
    while (true) {
      const children = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!children.length) break;
      for (const child of children) await walk(child, `${prefix}${entry.name}/`);
    }
  }
  for (const entry of entries) await walk(entry, '');
  return collected;
}

function bindDropZone() {
  const zone = document.querySelector('#drop-zone');
  if (!zone) return;
  zone.addEventListener('dragover', event => { event.preventDefault(); zone.classList.add('dragging'); });
  zone.addEventListener('dragleave', event => { if (!zone.contains(event.relatedTarget)) zone.classList.remove('dragging'); });
  zone.addEventListener('drop', async event => {
    event.preventDefault();
    zone.classList.remove('dragging');
    try { addUploads(await collectDroppedFiles(event.dataTransfer)); }
    catch (error) { showToast(error.message || 'Could not read that folder.', 'error'); }
  });
}

function setModalError(message) {
  const error = document.querySelector('#modal-error');
  if (error) error.textContent = message;
}

document.querySelectorAll('[data-auth-tab]').forEach(button => button.addEventListener('click', () => setAuthMode(button.dataset.authTab)));
document.querySelector('#auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const formData = new FormData(form);
  const message = document.querySelector('#auth-message');
  const submit = document.querySelector('#auth-submit');
  const signup = state.authMode === 'signup';
  message.hidden = true;
  submit.disabled = true;
  submit.querySelector('span:first-child').textContent = signup ? 'Creating account…' : 'Signing in…';
  try {
    const result = await api(`/api/auth/${signup ? 'signup' : 'login'}`, { method: 'POST', body: Object.fromEntries(formData) });
    state.user = result.user;
    await refreshDashboard();
    state.page = 'dashboard';
    const route = new URLSearchParams(window.location.search);
    route.delete('auth');
    const url = new URL(window.location.href);
    url.searchParams.delete('auth');
    window.history.replaceState(window.history.state, '', url);
    showApp();
    await restoreProjectFromLocation(route);
  } catch (error) {
    message.textContent = error.message;
    message.hidden = false;
  } finally {
    submit.disabled = false;
    submit.querySelector('span:first-child').textContent = signup ? 'Create account' : 'Sign in';
  }
});

document.querySelector('.password-toggle').addEventListener('click', event => {
  const input = document.querySelector('#auth-password');
  input.type = input.type === 'password' ? 'text' : 'password';
  event.currentTarget.textContent = input.type === 'password' ? 'Show' : 'Hide';
});

document.body.addEventListener('click', async event => {
  const authLink = event.target.closest('[data-show-auth]');
  if (authLink) {
    if (state.user) { state.page = 'dashboard'; state.project = null; showApp(); return; }
    state.authMode = authLink.dataset.showAuth === 'signup' ? 'signup' : 'login';
    showAuth();
    document.querySelector('#auth-email').focus();
    return;
  }
  const closeButton = event.target.closest('button[data-close-modal]');
  const backdrop = event.target.classList.contains('modal-backdrop');
  if (closeButton || backdrop) { closeModal(); return; }
  const stageScrollCue = event.target.closest('[data-stage-scroll]');
  if (stageScrollCue) {
    const tabs = viewContent.querySelector('.stage-tabs');
    if (tabs) tabs.scrollBy({ left: (stageScrollCue.dataset.stageScroll === 'left' ? -1 : 1) * Math.max(150, tabs.clientWidth * 0.72), behavior: 'smooth' });
    return;
  }
  const moveStageButton = event.target.closest('[data-move-stage]');
  if (moveStageButton) {
    const row = moveStageButton.closest('.stage-order-item');
    const sibling = moveStageButton.dataset.moveStage === 'up' ? row?.previousElementSibling : row?.nextElementSibling;
    if (row && sibling) {
      moveStageOrderRow(row, moveStageButton.dataset.moveStage === 'up' ? sibling : sibling.nextElementSibling);
      updateStageOrderControls();
    }
    return;
  }
  const pageButton = event.target.closest('[data-page]');
  if (pageButton) {
    const page = pageButton.dataset.page;
    if (page === 'admin') await refreshDashboard().catch(() => {});
    state.page = page;
    state.project = null;
    renderCurrentPage();
    return;
  }
  const open = event.target.closest('[data-open-project]');
  if (open && !event.target.closest('[data-project-menu]')) { await openProject(open.dataset.openProject); return; }
  const action = event.target.closest('[data-action]')?.dataset.action;
  if (action) {
    if (action === 'new-project') showProjectModal();
    if (action === 'new-stage') showStageModal();
    if (action === 'reorder-stages') showStageOrderModal();
    if (action === 'share-project') await showShareModal();
    if (action === 'edit-project') showEditProjectModal();
    if (action === 'browse-folder') folderPicker.click();
    if (action === 'browse-files') {
      const picker = document.createElement('input');
      picker.type = 'file'; picker.multiple = true;
      picker.addEventListener('change', () => addUploads([...picker.files].map(file => Object.assign(file, { relativePath: file.name }))));
      picker.click();
    }
    if (action === 'collapse-queue') { state.queueCollapsed = !state.queueCollapsed; renderQueue(); }
    if (action === 'dismiss-queue') {
      if (state.uploadRunning) state.queueCollapsed = true;
      else state.uploads = [];
      renderQueue();
    }
    if (action === 'logout') {
      await api('/api/auth/logout', { method: 'POST', body: {} }).catch(() => {});
      state.user = null; state.projects = []; state.admin = null; state.project = null; state.uploads = [];
      renderQueue(); showAuth();
    }
    return;
  }
  const stageTab = event.target.closest('[data-stage-id]');
  if (stageTab) {
    state.activeStageId = stageTab.dataset.stageId; state.folder = ''; state.search = '';
    try { await loadFiles(); renderProjectWorkspace(); }
    catch (error) { showToast(error.message, 'error'); }
    return;
  }
  const folder = event.target.closest('[data-open-folder]');
  if (folder) {
    state.folder = folder.dataset.openFolder; state.search = '';
    try { await loadFiles(); renderProjectWorkspace(); }
    catch (error) { showToast(error.message, 'error'); }
    return;
  }
  const breadcrumb = event.target.closest('[data-folder]');
  if (breadcrumb) {
    state.folder = breadcrumb.dataset.folder; state.search = '';
    try { await loadFiles(); renderProjectWorkspace(); }
    catch (error) { showToast(error.message, 'error'); }
    return;
  }
  const fileDownload = event.target.closest('[data-download-file]');
  if (fileDownload) { event.stopPropagation(); window.location.assign(fileUrl(state.project.id, state.activeStageId, fileDownload.dataset.downloadFile, true)); return; }
  const removeFile = event.target.closest('[data-remove-file]');
  if (removeFile) {
    event.stopPropagation();
    const path = removeFile.dataset.removeFile;
    const folder = removeFile.dataset.removeFolder === 'true';
    try {
      await api('/api/files', { method: 'DELETE', body: { projectId: state.project.id, stageId: state.activeStageId, path, folder } });
      await refreshDashboard();
      await loadFiles();
      renderProjectWorkspace();
      showToast(folder ? 'Folder and its files removed.' : 'File removed.');
    } catch (error) { showToast(error.message, 'error'); }
    return;
  }
  const file = event.target.closest('[data-open-file]');
  if (file) { await openPreview(file.dataset.openFile); return; }
  const retry = event.target.closest('[data-retry-upload]');
  if (retry) {
    const upload = state.uploads.find(item => item.id === retry.dataset.retryUpload);
    if (upload) { upload.status = 'queued'; upload.error = ''; persistUploadQueue([upload]).catch(() => {}); renderQueue(); void runUploadQueue(); }
    return;
  }
  const removeMember = event.target.closest('[data-remove-member]');
  if (removeMember) {
    try {
      await api(`/api/projects/${encodeURIComponent(state.project.id)}/share/${encodeURIComponent(removeMember.dataset.removeMember)}`, { method: 'DELETE' });
      await openProject(state.project.id); await showShareModal(); showToast('Project access removed.');
    } catch (error) { showToast(error.message, 'error'); }
    return;
  }
  const removeAssignment = event.target.closest('[data-remove-assignment]');
  if (removeAssignment) {
    try {
      await api('/api/admin/assignments', { method: 'DELETE', body: { projectId: removeAssignment.dataset.removeAssignment, userId: removeAssignment.dataset.userId } });
      await refreshDashboard(); renderCurrentPage(); showToast('Project access removed.');
    } catch (error) { showToast(error.message, 'error'); }
  }
});

viewContent.addEventListener('scroll', event => {
  if (event.target.matches?.('.stage-tabs')) syncStageScrollCues();
}, true);
window.addEventListener('resize', syncStageScrollCues);
document.fonts?.ready.then(syncStageScrollCues);

modalRoot.addEventListener('dragstart', event => {
  const row = event.target.closest('.stage-order-item');
  if (!row) return;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', row.dataset.sortStage);
  row.classList.add('dragging');
});

modalRoot.addEventListener('dragover', event => {
  const target = event.target.closest('.stage-order-item');
  const dragged = modalRoot.querySelector('.stage-order-item.dragging');
  if (!target || !dragged || target === dragged) return;
  event.preventDefault();
  const bounds = target.getBoundingClientRect();
  const insertAfter = event.clientY > bounds.top + bounds.height / 2;
  moveStageOrderRow(dragged, insertAfter ? target.nextElementSibling : target);
  updateStageOrderControls();
});

modalRoot.addEventListener('dragend', event => event.target.closest('.stage-order-item')?.classList.remove('dragging'));

folderPicker.addEventListener('change', () => {
  const files = [...folderPicker.files].map(file => Object.assign(file, { relativePath: file.webkitRelativePath || file.name }));
  addUploads(files);
  folderPicker.value = '';
});

viewContent.addEventListener('input', event => {
  if (event.target.id !== 'file-search') return;
  state.search = event.target.value;
  syncFileSearch();
});

modalRoot.addEventListener('submit', async event => {
  event.preventDefault();
  const formData = new FormData(event.target);
  if (event.target.id === 'project-form') {
    const button = event.target.querySelector('[type="submit"]'); button.disabled = true;
    try {
      const result = await api('/api/projects', { method: 'POST', body: Object.fromEntries(formData) });
      closeModal(); await refreshDashboard(); await openProject(result.projectId); showToast('Your project is ready.');
    } catch (error) { setModalError(error.message); button.disabled = false; }
  }
  if (event.target.id === 'stage-form') {
    const button = event.target.querySelector('[type="submit"]'); button.disabled = true;
    try {
      const result = await api(`/api/projects/${encodeURIComponent(state.project.id)}/stages`, { method: 'POST', body: Object.fromEntries(formData) });
      closeModal();
      state.project.stages.push(result);
      state.activeStageId = result.id; state.folder = ''; state.search = ''; state.stageEnteringId = result.id;
      await loadFiles(); renderProjectWorkspace(); showToast('A new independent stage is ready.');
    } catch (error) { setModalError(error.message); button.disabled = false; }
  }
  if (event.target.id === 'stage-order-form') {
    const button = event.target.querySelector('[type="submit"]'); button.disabled = true;
    const stageIds = [...event.target.querySelectorAll('[data-sort-stage]')].map(row => row.dataset.sortStage);
    try {
      await api(`/api/projects/${encodeURIComponent(state.project.id)}/stages/order`, { method: 'PATCH', body: { stageIds } });
      const projectId = state.project.id;
      closeModal(); await refreshOpenProject(projectId, state.activeStageId);
      showToast('Stage order updated.');
    } catch (error) { setModalError(error.message); button.disabled = false; }
  }
  if (event.target.id === 'edit-project-form') {
    const button = event.target.querySelector('[type="submit"]'); button.disabled = true;
    try {
      await api(`/api/projects/${encodeURIComponent(state.project.id)}`, { method: 'PATCH', body: Object.fromEntries(formData) });
      closeModal(); await refreshDashboard(); await openProject(state.project.id); showToast('Project details updated.');
    } catch (error) { setModalError(error.message); button.disabled = false; }
  }
  if (event.target.id === 'share-form') {
    const button = event.target.querySelector('[type="submit"]'); button.disabled = true;
    try {
      await api(`/api/projects/${encodeURIComponent(state.project.id)}/share`, { method: 'POST', body: Object.fromEntries(formData) });
      await openProject(state.project.id); await showShareModal(); showToast('Project shared successfully.');
    } catch (error) { setModalError(error.message); button.disabled = false; }
  }
});

modalRoot.addEventListener('change', async event => {
  const userId = event.target.dataset.memberAccess;
  if (!userId) return;
  try {
    await api(`/api/projects/${encodeURIComponent(state.project.id)}/share`, { method: 'POST', body: { userId, access: event.target.value } });
    await openProject(state.project.id); await showShareModal(); showToast('Access level updated.');
  } catch (error) { showToast(error.message, 'error'); }
});

viewContent.addEventListener('submit', async event => {
  event.preventDefault();
  const formData = new FormData(event.target);
  if (event.target.id === 'user-id-form') {
    const button = event.target.querySelector('[type="submit"]'); button.disabled = true;
    try {
      const result = await api('/api/me/user-id', { method: 'PATCH', body: Object.fromEntries(formData) });
      state.user = result.user; await refreshDashboard(); renderCurrentPage(); showToast('Your user ID has been updated.');
    } catch (error) { showToast(error.message, 'error'); button.disabled = false; }
  }
  if (event.target.id === 'assignment-form') {
    const button = event.target.querySelector('[type="submit"]'); button.disabled = true;
    try {
      await api('/api/admin/assignments', { method: 'POST', body: Object.fromEntries(formData) });
      await refreshDashboard(); renderCurrentPage(); showToast('Project access assigned.');
    } catch (error) { showToast(error.message, 'error'); button.disabled = false; }
  }
});

viewContent.addEventListener('change', async event => {
  const userId = event.target.dataset.memberAccess;
  if (!userId) return;
  try {
    await api(`/api/projects/${encodeURIComponent(state.project.id)}/share`, { method: 'POST', body: { userId, access: event.target.value } });
    await openProject(state.project.id); await showShareModal(); showToast('Access level updated.');
  } catch (error) { showToast(error.message, 'error'); }
});

document.querySelector('#help-button').addEventListener('click', () => showModal('A calm place for project files', 'Project Container keeps each stage separate, while making large uploads easier to recover.', '<div class="settings-info"><div class="settings-stat"><small>UPLOADS</small><strong>Resumable by 8 MiB chunks</strong></div><div class="settings-stat"><small>PREVIEWS</small><strong>Images, media, text, and PDFs</strong></div><div class="settings-stat"><small>SHARING</small><strong>Private until you invite someone</strong></div></div><div class="modal-actions"><button class="button button-primary" data-close-modal>Got it</button></div>'));

async function initialize() {
  const route = new URLSearchParams(window.location.search);
  if (route.get('auth') === 'signup') state.authMode = 'signup';
  try {
    const result = await api('/api/me');
    state.user = result.user;
    if (route.has('auth')) {
      const url = new URL(window.location.href);
      url.searchParams.delete('auth');
      window.history.replaceState(window.history.state, '', url);
      route.delete('auth');
    }
    const savedUploads = await uploadStore.load(state.user.userId).catch(() => []);
    state.uploads = (savedUploads || []).filter(upload => upload.file instanceof Blob).map(upload => ({ ...upload, status: 'queued', error: '' }));
    state.latestUploadBatchId = state.uploads.reduce((latest, upload) => (upload.batchCreatedAt || 0) > (latest?.batchCreatedAt || 0) ? upload : latest, null)?.batchId || null;
    await refreshDashboard();
    showApp();
    if (state.uploads.some(upload => upload.status === 'queued')) { renderQueue(); void runUploadQueue(); }
    await restoreProjectFromLocation(route);
  } catch {
    state.user = null;
    showAuth();
  }
}

initialize();
