# Sky Vault — Setup, Architecture & Integration Status

## 1. Platform & Initial Launch Scope
- **Platforms**: Web + Android Companion.
- **Web App**: React 19 + TypeScript + Tailwind CSS v4 + TanStack Query + Motion, backed by Express (`server.ts`) and Supabase Authentication + Postgres.
- **Current Launch Status**:
  - **Active**: Supabase Email/Password Authentication, persistent sessions, password recovery, per-user `profiles`, `user_settings`, and `user_dashboard_data` with Row Level Security (RLS), plus optional Admin Config mode.
  - **Temporarily Disabled (Coming Soon)**: External storage connections (Google Drive, Dropbox, OneDrive, Box, S3, MEGA, WebDAV, SFTP), real file uploads/downloads, and device backup/recovery transfers.
  - **Payments**: Flutterwave is disabled. Paystack remains inactive unless `PAYSTACK_SECRET_KEY` is configured (`Payment Activation Pending`).

## 2. Supabase Authentication & Database Setup
1. Apply the SQL migrations in `supabase/migrations/` in order, including `202612110006_supabase_auth_profiles_dashboard.sql`, which configures:
   - `public.profiles` (auto-provisioned on `auth.users` signup via `handle_new_user()`)
   - `public.user_settings` (`default_section`, `email_notifications`, `security_alerts`, `compact_mode`)
   - `public.user_dashboard_data` (`workspace_title`, `dashboard_note`, `pinned_sections`, `saved_items`)
   - Strict Row Level Security (`auth.uid() = user_id`) on all user tables.
2. Configure environment variables:
   - **Frontend (build-time, optional if set on backend)**: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` (and `VITE_API_BASE_URL` when deployed separately from Cloud Run)
   - **Backend / Secrets panel**: `SUPABASE_URL`, `SUPABASE_ANON_KEY` (public key — automatically passed to the frontend via `/api/auth/bootstrap` if `VITE_*` is not available), `SUPABASE_SERVICE_ROLE_KEY` (never exposed to the browser), `ENCRYPTION_KEY`, and optional `ADMIN_ACCESS_PASSWORD` / `ADMIN_EMAILS`.

## 3. Running Without Storage Credentials
- Auth, profiles, settings, dashboard data, and `/api/health` operate without `SKYVAULT_DATA_DIR`, S3 credentials, or local writable directories.
- Storage-dependent services treat `SKYVAULT_DATA_DIR` as optional when initial-launch storage is disabled.

## 4. Build, Test & Vercel Deployment
- `npm install`
- `npm run build`
- `npm start` (starts Express serving both `/api/*` and `dist/` on `0.0.0.0:$PORT`)
- **Option A — Vercel Standalone (Frontend + Direct Supabase Auth & RLS)**:
  - Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` in Vercel Environment Variables.
  - Add your Vercel URL (`https://<your-app>.vercel.app`) to Supabase **Authentication -> URL Configuration** (`Site URL` and `Redirect URLs`).
- **Option B — Vercel + Cloud Run / Express Backend**:
  - Set `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, and `VITE_API_BASE_URL` on Vercel.
  - Set `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `ENCRYPTION_KEY`, and `FRONTEND_URL` on the backend host.

