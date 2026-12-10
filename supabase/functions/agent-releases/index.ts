import {buildCorsHeaders, handlePreflight, jsonError, jsonResponse} from '../_shared/cors.ts';

const REPO_URL = 'https://github.com/J13PhantomByte/FixIt---Sistem-Pakar-Diagnosis';
const RELEASES_API_URL =
  'https://api.github.com/repos/J13PhantomByte/FixIt---Sistem-Pakar-Diagnosis/releases/latest';
const RELEASES_PAGE_URL = `${REPO_URL}/releases`;
const FALLBACK_VERSION = '1.1.0';

function isSafeGithubAssetUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    return (
      parsed.hostname === 'github.com' ||
      parsed.hostname.endsWith('.githubusercontent.com') ||
      parsed.hostname === 'api.github.com'
    );
  } catch {
    return false;
  }
}

Deno.serve(async (req: Request): Promise<Response> => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  const {headers: corsHeaders} = buildCorsHeaders(req);

  if (req.method !== 'GET') {
    return jsonError(405, 'Metode tidak diizinkan. Gunakan GET.', corsHeaders);
  }

  try {
    const ghResp = await fetch(RELEASES_API_URL, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'FixIt-Agent-Release-Check',
      },
    });

    if (!ghResp.ok) {
      return jsonResponse(
        {
          published: false,
          repo_url: REPO_URL,
          releases_page_url: RELEASES_PAGE_URL,
          version: FALLBACK_VERSION,
          tag_name: null,
          published_at: null,
          windows_installer: null,
          windows_portable: null,
          linux_status: 'source_only',
          macos_status: 'source_only',
          status_message:
            'Paket installer Windows (.exe) belum dipublikasikan di GitHub Releases. Jalankan workflow rilis atau build lokal.',
        },
        200,
        corsHeaders,
      );
    }

    const release = (await ghResp.json()) as {
      tag_name?: string;
      published_at?: string;
      assets?: Array<{name?: string; browser_download_url?: string; size?: number}>;
    };

    const assets = Array.isArray(release.assets) ? release.assets : [];
    const installer = assets.find(
      (a) =>
        typeof a.name === 'string' &&
        a.name.toLowerCase().includes('setup') &&
        a.name.toLowerCase().endsWith('.exe') &&
        isSafeGithubAssetUrl(a.browser_download_url),
    );
    const portable = assets.find(
      (a) =>
        typeof a.name === 'string' &&
        !a.name.toLowerCase().includes('setup') &&
        a.name.toLowerCase().endsWith('.exe') &&
        isSafeGithubAssetUrl(a.browser_download_url),
    );

    const tagName = typeof release.tag_name === 'string' ? release.tag_name : null;
    const version = tagName ? tagName.replace(/^v/i, '') : FALLBACK_VERSION;
    const published = Boolean(installer || portable);

    return jsonResponse(
      {
        published,
        repo_url: REPO_URL,
        releases_page_url: RELEASES_PAGE_URL,
        version,
        tag_name: tagName,
        published_at: typeof release.published_at === 'string' ? release.published_at : null,
        windows_installer: installer
          ? {
              name: installer.name!,
              download_url: installer.browser_download_url!,
              size_bytes: typeof installer.size === 'number' ? installer.size : null,
            }
          : null,
        windows_portable: portable
          ? {
              name: portable.name!,
              download_url: portable.browser_download_url!,
              size_bytes: typeof portable.size === 'number' ? portable.size : null,
            }
          : null,
        linux_status: 'source_only',
        macos_status: 'source_only',
        status_message: published
          ? `Rilis resmi FixIt Diagnostic Agent ${tagName ?? `v${version}`} siap diunduh untuk Windows 64-bit.`
          : 'Rilis ditemukan, namun paket biner .exe belum tersedia pada aset rilis.',
      },
      200,
      corsHeaders,
    );
  } catch {
    return jsonResponse(
      {
        published: false,
        repo_url: REPO_URL,
        releases_page_url: RELEASES_PAGE_URL,
        version: FALLBACK_VERSION,
        tag_name: null,
        published_at: null,
        windows_installer: null,
        windows_portable: null,
        linux_status: 'source_only',
        macos_status: 'source_only',
        status_message: 'Pemeriksaan rilis GitHub sementara tidak dapat dijangkau.',
      },
      200,
      corsHeaders,
    );
  }
});
