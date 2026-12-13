# Project Container

## Product proposal

Project Container is a private workspace for keeping complete project directories online, browsing their contents in a web browser, and sharing selected projects with other people. It treats a project as a set of independent stages rather than a Git repository. Each stage has its own files and folders; a later stage can record which earlier stage it depends on without inheriting or changing that stage's files.

## People and access

- Visitors can create an account, sign in, and sign out. Administrators can be provisioned from multiple numbered username/password pairs in a private `.env` file and sign in with their username or email. When no admin pairs are configured, the first registered account becomes the administrator; later accounts are regular users.
- Every account has a unique, editable user ID. Changing it checks availability and updates future sharing references without changing the account itself.
- The dashboard shows projects owned by the user and projects other users have shared with them. Project owners can share a project by user ID with view access.
- Administrators can see user IDs, names, emails, account dates, project names, owners, and assignments. They can assign a user's access to a project. They cannot browse, preview, or download project files unless they separately have project access.

## Projects and stages

- A project has a name, description, owner, creation/update dates, members, and one or more stages.
- Each stage has a name, optional dependency on an earlier stage, and an independent directory tree. Creating a stage starts with an empty tree; it does not copy or mutate another stage.
- Users can create projects, add stages, rename stages, browse nested folders, and upload files or whole directories while preserving relative paths.
- The project view includes a file list, breadcrumbs, stage selector, upload queue, and file preview. Download actions are available for an individual file, an entire stage, or the complete project with all stages in separate folders.

## Upload and storage design

- The browser breaks files into resumable 8 MiB chunks and uploads a small number concurrently. Upload progress is shown per file and for the whole queue, with readable retry errors.
- The server records each completed chunk and its SHA-256 digest in SQLite only after the bytes have been written and synced. On retry, the browser checks saved chunk digests against the selected local file and sends only missing or changed chunks. A completed file is skipped only when its saved chunk digests match; a changed file starts a new upload.
- Uploads stream to disk rather than accumulating in server memory. The default project quota is 100 GiB, configurable with environment variables. Directory paths are normalized and checked to prevent traversal.
- Files are stored under a configurable persistent data directory, separate from application code. SQLite stores accounts, sessions, projects, stages, memberships, file metadata, and resumable upload state. SQLite WAL mode and indexes support the single-server launch configuration.
- File previews and downloads stream from storage. Video and audio use HTTP byte ranges for seeking. Stage and full-project downloads are streamed ZIP64 archives, so large project contents do not need to fit in memory.

## Browser experience

The website opens on a branded sign-in/sign-up screen. After sign-in, the dashboard gives quick access to owned projects, shared projects, recent activity, account ID settings, and administrator controls when applicable. A project opens into a file workspace with stage navigation, folder browsing, drag-and-drop upload, upload recovery, file preview, and download actions. Text and code are displayed with safe text rendering; images, audio, and video use browser-native viewers. Unsupported types remain downloadable.

The interface will show loading states for authentication, project and file navigation, stage creation, sharing, and every upload. Empty states explain what to do next. Upload failures preserve the resumable session and identify the affected file so a user can retry without starting over.

## Initial implementation and operating assumptions

The first implementation is a self-hosted Node.js application with a static browser client, Node's built-in HTTP and SQLite modules, and local filesystem storage. It has no external runtime package requirement. It supports one application server using a persistent local disk. Configure `DATA_DIR`, `PORT`, `CHUNK_SIZE_BYTES`, and `PROJECT_QUOTA_BYTES` for deployment. Back up both the SQLite database and the data directory together.

For multiple application servers or storage that must outlive a machine, the same metadata model should use a shared database and the file-storage layer should move to an S3-compatible object store with multipart uploads. The initial local-disk version does not claim that a single SQLite database and machine-local disk provide multi-region durability or multi-server coordination.

## Security and data handling

- Passwords are stored as salted scrypt hashes. Sessions use random tokens in HttpOnly, SameSite cookies; only token hashes are stored in SQLite.
- All project, stage, file, share, and admin operations enforce access checks on the server. Admin status does not grant project file access.
- Project paths are validated, file names are served as attachments on download, and text previews escape content by rendering it as text.
- Upload size and project quota limits are checked on the server. Upload body size and timeouts are configured to permit large chunks while limiting stalled connections.
- Deployment should use HTTPS, a persistent data volume, regular backups, and a reverse proxy configured for long-lived streamed responses.

## Delivery plan

1. Write this proposal and confirm the application shape against the starter workspace.
2. Implement account creation, sign-in, sessions, editable user IDs, SQLite metadata, projects, stages, sharing, and the admin assignment view.
3. Implement directory upload, resumable chunk tracking, progress and recovery UI, file listing, previews, range requests, and individual and ZIP64 downloads.
4. Document configuration and startup, then verify the server, auth and access boundaries, stage independence, upload recovery, file preview/download behavior, and the production build/runtime checks available in the workspace.

## Acceptance criteria

- A new user can register, sign in, create a project, add an independent stage, and upload a nested directory without losing its paths.
- An interrupted upload resumes by sending only chunks the server has not recorded.
- Owners can share projects by editable user ID; recipients can browse only projects shared with them.
- Administrators can inspect and assign project membership using metadata without gaining access to file contents.
- Users can preview supported files, seek in media, download a single file, and download a full stage as a streamed archive.
- The server enforces account and project access, path safety, upload limits, and configurable storage/quota settings.
