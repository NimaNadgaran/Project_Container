# Project Container

Project Container is a self-hosted workspace for storing complete project directories, organizing files into independent stages, previewing files in a browser, and sharing projects with other accounts. The product proposal is in [PROJECT_PROPOSAL.md](PROJECT_PROPOSAL.md).

## Requirements and setup

Use Node.js 22.13 or newer. The application uses Node's built-in HTTP server and SQLite support, so it has no runtime package dependencies.

Copy `.env.example` to `.env` if you want to configure administrator accounts. Keep `.env` private; it is excluded from Git. Without configured administrators, the first account created through sign-up becomes the administrator.

## Run locally

```powershell
npm start
```

Open `http://localhost:3001`. Configure administrator credentials with numbered `ADMIN_N_USERNAME` and `ADMIN_N_PASSWORD` pairs before starting the server. Add `ADMIN_N_EMAIL` to set an email; otherwise the server assigns `admin-N@admins.local`. Configured administrators can sign in using their username or email.

For live reload while developing:

```powershell
npm run dev
```

Run the automated server and API checks with:

```powershell
npm test
```

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3001` | HTTP port |
| `DATA_DIR` | `./data` | Persistent SQLite database and project-file storage |
| `CHUNK_SIZE_BYTES` | `8388608` | Resumable upload chunk size (8 MiB) |
| `PROJECT_QUOTA_BYTES` | `107374182400` | Maximum stored bytes per project (100 GiB) |
| `MAX_FILE_BYTES` | project quota | Maximum size of a single file |

Admin accounts use `ADMIN_1_USERNAME` and `ADMIN_1_PASSWORD`, then `ADMIN_2_USERNAME` and `ADMIN_2_PASSWORD`, and so on. The server provisions them at startup and stores only salted scrypt password hashes in SQLite. Use long, unique passwords.

Keep `DATA_DIR` on a persistent volume with enough free space for all project files. Back up the SQLite database and its matching project folders together. Upload chunks are streamed to disk and verified with SHA-256 before they are marked received. Retrying the same file resumes matching chunks; each saved chunk is checked against the selected local file so same-size edits cannot reuse stale bytes. Abandoned partial sessions expire after 30 days.

Each stage stores its own file tree. A dependency on an earlier stage is descriptive metadata; it does not copy files or make stages share storage. Stage archives are generated as streamed ZIP64 downloads, so archive contents are not buffered in application memory.

The `data/` directory is runtime storage and is ignored by Git except for the checked-in Blender artwork sources and assets under `data/blender_files/container/`. Keep the runtime SQLite database and project files together when backing up or moving the installation. Do not delete them to clean build or cache files.

## Deployment

This configuration targets one Node.js application server with a persistent local disk. Put it behind HTTPS and configure the reverse proxy to pass large request bodies and stream downloads without buffering. The built-in 100 GiB project quota is a per-project limit, not a disk-space reservation; monitor the volume and set a lower limit when appropriate. Back up the database and file volume on the same schedule.

For multiple application servers or storage that must outlive a machine, use a shared database and move the file-storage layer to S3-compatible object storage with multipart uploads. The local SQLite and disk setup does not coordinate concurrent writers across several server instances.

## Repository layout

- `server.js` — HTTP server, API, authentication, SQLite schema, and file storage.
- `public/` — browser application, styles, and landing-page artwork.
- `test/` — automated server and API tests.
- `scripts/` — artwork generation utilities.
- `data/` — local runtime storage; back it up and keep it out of source control.

## Included capabilities

- Email and password sign-up/sign-in with salted scrypt password hashes and secure HTTP-only session cookies.
- Editable unique user IDs, project sharing, and view/edit access.
- Administrator views for account and project metadata, with project assignment controls and no implicit access to project files.
- Projects with independent stages, nested file browsing, directory drag-and-drop, and folder uploads.
- Resumable 8 MiB chunk uploads with per-file progress, retry feedback, and path preservation.
- Browser previews for images, audio, video, PDFs, text, and source files; HTTP range support for media seeking.
- Individual file downloads, streamed ZIP64 downloads for each stage, and one archive containing every stage in a project.
