import type { ActiveCloudProvider, CloudProvider, StorageProviderDefinition } from '../../src/types/skyvault.ts';
import { POOLED_ALL_PROVIDER_PRESETS } from '../pooled/types.ts';

function specFromPreset(
  id: ActiveCloudProvider,
  opts: {
    short_name: string;
    default_order: number;
    category: StorageProviderDefinition['category'];
    description: string;
    auth_method: StorageProviderDefinition['auth_method'];
    registration_url: string;
    registration_steps: string[];
    developer_docs_url: string;
    permission_summary: string;
    requested_scopes: string[];
    limitation_reason?: string | null;
  },
): StorageProviderDefinition {
  const preset = POOLED_ALL_PROVIDER_PRESETS.find((p) => p.id === id);
  return {
    id,
    name: preset?.name ?? opts.short_name,
    short_name: opts.short_name,
    is_default: true,
    default_order: opts.default_order,
    category: opts.category,
    description: opts.description,
    integration_state: 'ready',
    status_label: 'Ready · Direct Credentials',
    auth_method: opts.auth_method,
    supports_create_account: true,
    registration_url: opts.registration_url,
    registration_steps: opts.registration_steps,
    developer_docs_url: opts.developer_docs_url,
    permission_summary: opts.permission_summary,
    requested_scopes: opts.requested_scopes,
    required_env_vars: [],
    missing_env_vars: [],
    limitation_reason: opts.limitation_reason ?? null,
    typical_free_quota_bytes: preset?.typicalFreeQuotaBytes ?? 10 * 1024 * 1024 * 1024,
    typical_free_quota_hint: preset?.typicalFreeQuotaHint ?? 'Free tier quota editable',
    default_endpoint_hint: preset?.defaultEndpointHint,
    default_region: preset?.defaultRegion,
    capabilities: {
      list_files: true,
      upload_files: true,
      download_files: true,
      delete_files: true,
      create_folders: true,
      move_files: false,
      share_links: false,
      search: true,
      sync: true,
      storage_quota: true,
      multi_account: true,
    },
  };
}

const PROVIDER_DEFINITIONS: StorageProviderDefinition[] = [
  specFromPreset('cloudflare_r2', {
    short_name: 'Cloudflare R2',
    default_order: 1,
    category: 'object_storage',
    description:
      'Zero-egress S3-compatible object storage with a typical 10 GB free tier. Connect using your R2 S3 endpoint, bucket name, and scoped API token keys.',
    auth_method: 's3_keys',
    registration_url: 'https://dash.cloudflare.com/sign-up/r2',
    registration_steps: [
      'Create a free Cloudflare account and enable Cloudflare R2 in the dashboard.',
      'Create a private R2 bucket and copy its S3 API endpoint (https://<account-id>.r2.cloudflarestorage.com).',
      'Under R2 → Manage R2 API Tokens, generate an Object Read & Write token scoped to your bucket, then paste Access Key ID & Secret Access Key below.',
    ],
    developer_docs_url: 'https://developers.cloudflare.com/r2/api/s3/tokens/',
    permission_summary:
      'Uses bucket-scoped Cloudflare R2 S3 Access Keys encrypted server-side with AES-256-GCM.',
    requested_scopes: ['r2:object-read', 'r2:object-write', 'r2:bucket-head'],
  }),
  specFromPreset('backblaze_b2', {
    short_name: 'Backblaze B2',
    default_order: 2,
    category: 'object_storage',
    description:
      'High-durability S3-compatible object storage with a typical 10 GB free tier. Connect using a bucket-scoped B2 Application Key (keyID + applicationKey).',
    auth_method: 's3_keys',
    registration_url: 'https://www.backblaze.com/sign-up/cloud-storage',
    registration_steps: [
      'Sign up on Backblaze B2 and create a private bucket (note the S3 Endpoint displayed on the bucket card).',
      'Open App Keys → Add a New Application Key restricted to that bucket with Read & Write access.',
      'Paste the keyID, applicationKey, bucket name, and S3 endpoint into Sky Vault to run a live write verification probe.',
    ],
    developer_docs_url: 'https://www.backblaze.com/docs/cloud-storage-s3-compatible-api',
    permission_summary:
      'Uses a bucket-scoped Backblaze B2 Application Key encrypted server-side with AES-256-GCM.',
    requested_scopes: ['b2:listFiles', 'b2:readFiles', 'b2:writeFiles', 'b2:deleteFiles'],
  }),
  specFromPreset('storj', {
    short_name: 'Storj DCS',
    default_order: 3,
    category: 'object_storage',
    description:
      'Decentralized encrypted S3-compatible cloud storage with a typical 25 GB free tier. Connect with S3 Gateway MT credentials.',
    auth_method: 's3_keys',
    registration_url: 'https://www.storj.io/signup',
    registration_steps: [
      'Create a free Storj account and create a bucket in your Storj project.',
      'Open Access → Create S3 Credentials in the Storj console to generate your S3 Access Key, Secret Key, and Gateway endpoint.',
      'Enter https://gateway.storjshare.io, your bucket name, and S3 keys in Sky Vault.',
    ],
    developer_docs_url: 'https://storj.dev/dcs/api-reference/s3-compatible-gateway',
    permission_summary:
      'Uses project/bucket-scoped Storj S3 Gateway credentials encrypted server-side with AES-256-GCM.',
    requested_scopes: ['s3:ListBucket', 's3:GetObject', 's3:PutObject', 's3:DeleteObject'],
  }),
  specFromPreset('tigris', {
    short_name: 'Tigris Data',
    default_order: 4,
    category: 'object_storage',
    description:
      'Globally distributed S3-compatible object storage with a typical 5 GB free tier. Connect with a Tigris bucket access key.',
    auth_method: 's3_keys',
    registration_url: 'https://www.tigrisdata.com/',
    registration_steps: [
      'Create a free Tigris account and create a private storage bucket.',
      'Generate an Access Key pair (tid_ / tsec_) with Editor access to that bucket.',
      'Paste https://fly.storage.tigris.dev, your bucket name, Access Key ID, and Secret Access Key in Sky Vault.',
    ],
    developer_docs_url: 'https://www.tigrisdata.com/docs/sdks/s3/aws-js-sdk/',
    permission_summary:
      'Uses a bucket-scoped Tigris S3 Access Key encrypted server-side with AES-256-GCM.',
    requested_scopes: ['s3:ListBucket', 's3:GetObject', 's3:PutObject', 's3:DeleteObject'],
  }),
  specFromPreset('mega', {
    short_name: 'MEGA',
    default_order: 5,
    category: 'privacy',
    description:
      'End-to-end encrypted cloud storage with a typical 20 GB free tier. Connects directly on the Sky Vault server using your MEGA email and password.',
    auth_method: 'email_password',
    registration_url: 'https://mega.nz/register',
    registration_steps: [
      'Register a free MEGA account on mega.nz and verify your email address.',
      'Save your MEGA recovery key securely inside your personal password manager.',
      'Enter your MEGA email and password into Sky Vault’s encrypted credential form (stored encrypted with AES-256-GCM).',
    ],
    developer_docs_url: 'https://mega.io/developers',
    permission_summary:
      'Connects over MEGA’s native encrypted protocol; credentials are encrypted server-side with per-user AES-256-GCM and never returned to the browser.',
    requested_scopes: ['mega:files-read', 'mega:files-write', 'mega:quota'],
  }),
  specFromPreset('webdav', {
    short_name: 'WebDAV (Nextcloud / ownCloud / NAS)',
    default_order: 6,
    category: 'enterprise',
    description:
      'Connect any Nextcloud, ownCloud, Hetzner Storage Box, or personal WebDAV server using an App Password or token.',
    auth_method: 'webdav_auth',
    registration_url: 'https://www.hetzner.com/storage/storage-box',
    registration_steps: [
      'Sign up with a WebDAV-enabled cloud host (e.g. Hetzner Storage Box, Nextcloud, ownCloud) or enable WebDAV on your NAS.',
      'Generate a dedicated App Password (recommended) and copy your WebDAV base URL (e.g. https://host/dav/files/user).',
      'Paste the WebDAV URL, username, and App Password into Sky Vault to verify live read/write access.',
    ],
    developer_docs_url: 'https://datatracker.ietf.org/doc/html/rfc4918',
    permission_summary:
      'Connects over HTTPS WebDAV using revocable per-app credentials confined strictly inside your configured base folder.',
    requested_scopes: ['webdav:read', 'webdav:write', 'webdav:quota'],
  }),
  specFromPreset('sftp', {
    short_name: 'SFTP Server',
    default_order: 7,
    category: 'enterprise',
    description:
      'Connect any remote SFTP server or storage box using hostname, port, username, and password or PEM private key.',
    auth_method: 'sftp_auth',
    registration_url: 'https://www.hetzner.com/storage/storage-box',
    registration_steps: [
      'Provision an SFTP-enabled storage box or SSH file server and note its public hostname and port (default 22).',
      'Create a dedicated SFTP user or SSH key pair confined to your Sky Vault directory.',
      'Paste host, port, username, and password/PEM key in Sky Vault to test write/delete access.',
    ],
    developer_docs_url: 'https://www.ssh.com/academy/ssh/sftp-ssh-file-transfer-protocol',
    permission_summary:
      'Connects over encrypted SSH/SFTP with strict SSRF host validation and POSIX base-directory path confinement.',
    requested_scopes: ['sftp:read', 'sftp:write', 'sftp:list'],
  }),
  {
    id: 'google_drive',
    name: 'Google Drive',
    short_name: 'Google Drive',
    is_default: true,
    default_order: 8,
    category: 'consumer',
    description:
      '15 GB consumer cloud storage currently running in Simulated Demo Mode. Live Google Drive OAuth API integration is paused for this presentation.',
    integration_state: 'demo_mode',
    status_label: 'Demo Mode · OAuth On Hold',
    auth_method: 'oauth_demo',
    supports_create_account: true,
    registration_url: 'https://workspace.google.com/products/drive/',
    registration_steps: [
      'Live Google Drive OAuth 2.0 is currently paused for this presentation.',
      'A simulated 15 GB Google Drive account with sample photos, videos, and documents is pre-populated in Connected Accounts.',
      'When live OAuth is enabled later, sign in with Google to sync real Drive quotas and files.',
    ],
    developer_docs_url: 'https://developers.google.com/drive/api',
    permission_summary:
      'Demo Mode active: simulated quota and sample folders are shown without connecting real Google OAuth credentials.',
    requested_scopes: ['drive.file', 'drive.metadata.readonly'],
    required_env_vars: ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET'],
    missing_env_vars: [],
    limitation_reason: 'Live Google Drive OAuth API integration is on hold; using realistic simulated data.',
    typical_free_quota_bytes: 15 * 1024 * 1024 * 1024,
    typical_free_quota_hint: '15 GB simulated demo allocation',
    capabilities: {
      list_files: true,
      upload_files: true,
      download_files: true,
      delete_files: true,
      create_folders: true,
      move_files: true,
      share_links: false,
      search: true,
      sync: true,
      storage_quota: true,
      multi_account: true,
    },
  },
  {
    id: 'dropbox',
    name: 'Dropbox',
    short_name: 'Dropbox',
    is_default: true,
    default_order: 9,
    category: 'consumer',
    description:
      'Cross-device cloud file storage currently running in Simulated Demo Mode. Live Dropbox OAuth API integration is paused for this presentation.',
    integration_state: 'demo_mode',
    status_label: 'Demo Mode · OAuth On Hold',
    auth_method: 'oauth_demo',
    supports_create_account: true,
    registration_url: 'https://www.dropbox.com/register',
    registration_steps: [
      'Live Dropbox OAuth 2.0 is currently paused for this presentation.',
      'A simulated 5 GB Dropbox demo account with audio masters and finance spreadsheets is active in Connected Accounts.',
      'When live OAuth is enabled later, authorize Sky Vault via Dropbox OAuth.',
    ],
    developer_docs_url: 'https://www.dropbox.com/developers/documentation',
    permission_summary:
      'Demo Mode active: simulated quota and sample folders are shown without connecting real Dropbox OAuth tokens.',
    requested_scopes: ['files.metadata.read', 'files.content.read', 'files.content.write'],
    required_env_vars: ['DROPBOX_APP_KEY', 'DROPBOX_APP_SECRET'],
    missing_env_vars: [],
    limitation_reason: 'Live Dropbox OAuth API integration is on hold; using realistic simulated data.',
    typical_free_quota_bytes: 5 * 1024 * 1024 * 1024,
    typical_free_quota_hint: '5 GB simulated demo allocation',
    capabilities: {
      list_files: true,
      upload_files: true,
      download_files: true,
      delete_files: true,
      create_folders: true,
      move_files: true,
      share_links: false,
      search: true,
      sync: true,
      storage_quota: true,
      multi_account: true,
    },
  },
  {
    id: 'onedrive',
    name: 'Microsoft OneDrive',
    short_name: 'OneDrive',
    is_default: true,
    default_order: 10,
    category: 'consumer',
    description:
      'Microsoft cloud drive integration currently running in Simulated Demo Mode. Live OneDrive Graph OAuth API integration is paused for this presentation.',
    integration_state: 'demo_mode',
    status_label: 'Demo Mode · OAuth On Hold',
    auth_method: 'oauth_demo',
    supports_create_account: true,
    registration_url: 'https://onedrive.live.com/',
    registration_steps: [
      'Live Microsoft Graph OneDrive OAuth is currently paused for this presentation.',
      'A simulated 5 GB Microsoft OneDrive account with family photos and brand assets is pre-loaded in Connected Accounts.',
      'When live OAuth is enabled later, authorize via Microsoft Entra ID.',
    ],
    developer_docs_url: 'https://learn.microsoft.com/en-us/onedrive/developer/',
    permission_summary:
      'Demo Mode active: simulated quota and sample folders are shown without Microsoft Graph OAuth credentials.',
    requested_scopes: ['Files.ReadWrite.AppFolder', 'User.Read'],
    required_env_vars: ['ONEDRIVE_CLIENT_ID', 'ONEDRIVE_CLIENT_SECRET'],
    missing_env_vars: [],
    limitation_reason: 'Live Microsoft OneDrive OAuth API integration is on hold; using realistic simulated data.',
    typical_free_quota_bytes: 5 * 1024 * 1024 * 1024,
    typical_free_quota_hint: '5 GB simulated demo allocation',
    capabilities: {
      list_files: true,
      upload_files: true,
      download_files: true,
      delete_files: true,
      create_folders: true,
      move_files: true,
      share_links: false,
      search: true,
      sync: true,
      storage_quota: true,
      multi_account: true,
    },
  },
  {
    id: 'box',
    name: 'Box',
    short_name: 'Box',
    is_default: true,
    default_order: 11,
    category: 'enterprise',
    description:
      'Enterprise content cloud integration currently running in Simulated Demo Mode. Live Box OAuth API integration is paused for this presentation.',
    integration_state: 'demo_mode',
    status_label: 'Demo Mode · OAuth On Hold',
    auth_method: 'oauth_demo',
    supports_create_account: true,
    registration_url: 'https://account.box.com/signup/personal',
    registration_steps: [
      'Live Box OAuth 2.0 is currently paused for this presentation.',
      'A simulated 10 GB Box account with signed contracts, video walkthroughs, and archive bundles is pre-loaded in Connected Accounts.',
      'When live OAuth is enabled later, authorize Sky Vault via Box OAuth.',
    ],
    developer_docs_url: 'https://developer.box.com/reference/',
    permission_summary:
      'Demo Mode active: simulated quota and sample folders are shown without Box OAuth credentials.',
    requested_scopes: ['root_readwrite'],
    required_env_vars: ['BOX_CLIENT_ID', 'BOX_CLIENT_SECRET'],
    missing_env_vars: [],
    limitation_reason: 'Live Box OAuth API integration is on hold; using realistic simulated data.',
    typical_free_quota_bytes: 10 * 1024 * 1024 * 1024,
    typical_free_quota_hint: '10 GB simulated demo allocation',
    capabilities: {
      list_files: true,
      upload_files: true,
      download_files: true,
      delete_files: true,
      create_folders: true,
      move_files: true,
      share_links: false,
      search: true,
      sync: true,
      storage_quota: true,
      multi_account: true,
    },
  },
];

export function listProviderDefinitions(): StorageProviderDefinition[] {
  return PROVIDER_DEFINITIONS.map((def) => ({
    ...def,
    capabilities: { ...def.capabilities },
    registration_steps: [...def.registration_steps],
    requested_scopes: [...def.requested_scopes],
    required_env_vars: [...def.required_env_vars],
    missing_env_vars: [...def.missing_env_vars],
  }));
}

export function getProviderDefinition(
  providerId: CloudProvider,
): StorageProviderDefinition | undefined {
  return listProviderDefinitions().find((p) => p.id === providerId);
}
