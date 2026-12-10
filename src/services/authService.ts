import type {Session, SupabaseClient, User} from '@supabase/supabase-js';
import {getSupabaseClient, isSupabaseConfigured} from '../lib/supabase';
import type {CloudUser} from '../types/fixit';
import {ApiError} from './api';

export interface AuthResult {
  user: CloudUser | null;
  access_token: string | null;
  expires_at: string | null;
  requiresEmailConfirmation: boolean;
  message?: string;
}

export type AuthEventKind =
  | 'INITIAL_SESSION'
  | 'SIGNED_IN'
  | 'SIGNED_OUT'
  | 'PASSWORD_RECOVERY'
  | 'TOKEN_REFRESHED'
  | 'USER_UPDATED';

function requireClient(clientOverride?: SupabaseClient | null): SupabaseClient {
  const client = clientOverride ?? getSupabaseClient();
  if (!client || !isSupabaseConfigured()) {
    throw new ApiError(
      'Konfigurasi Supabase belum tersedia (VITE_SUPABASE_URL dan VITE_SUPABASE_PUBLISHABLE_KEY wajib diisi).',
      503,
    );
  }
  return client;
}

function mapAuthError(
  err: {message?: string; status?: number} | null | undefined,
  fallback: string,
): ApiError {
  const raw = (err?.message ?? '').toLowerCase();
  const status = err?.status ?? 400;

  if (raw.includes('already registered') || raw.includes('already exists')) {
    return new ApiError(
      'Email ini sudah terdaftar di akun FixIt. Silakan masuk atau reset kata sandi.',
      409,
    );
  }
  if (raw.includes('invalid login credentials')) {
    return new ApiError('Email atau kata sandi salah.', 401);
  }
  if (raw.includes('email not confirmed')) {
    return new ApiError(
      'Email Anda belum dikonfirmasi. Buka tautan verifikasi yang dikirim ke kotak masuk email Anda.',
      403,
    );
  }
  if (raw.includes('password') && raw.includes('least')) {
    return new ApiError('Kata sandi minimal 8 karakter.', 422);
  }
  if (raw.includes('rate limit') || status === 429) {
    return new ApiError(
      'Terlalu banyak percobaan autentikasi. Coba lagi beberapa menit lagi.',
      429,
    );
  }
  if (raw.includes('same password')) {
    return new ApiError('Kata sandi baru harus berbeda dari kata sandi sebelumnya.', 422);
  }
  return new ApiError(err?.message || fallback, status);
}

async function resolveProfileUser(client: SupabaseClient, authUser: User): Promise<CloudUser> {
  const fallbackName =
    typeof authUser.user_metadata?.display_name === 'string' &&
    authUser.user_metadata.display_name.trim()
      ? authUser.user_metadata.display_name.trim()
      : (authUser.email ?? 'Pengguna FixIt').split('@')[0] || 'Pengguna FixIt';

  let displayName = fallbackName;
  try {
    const {data: profile} = await client
      .from('profiles')
      .select('display_name')
      .eq('id', authUser.id)
      .maybeSingle();
    if (profile && typeof profile.display_name === 'string' && profile.display_name.trim()) {
      displayName = profile.display_name.trim();
    }
  } catch {
    // Fallback cleanly to auth metadata if profile query is transiently unavailable
  }

  return {
    id: authUser.id,
    email: authUser.email ?? '',
    display_name: displayName,
    role: authUser.role ?? 'authenticated',
    created_at: authUser.created_at ?? new Date().toISOString(),
  };
}

function formatSessionExpiry(session: Session | null): string | null {
  if (!session?.expires_at) return null;
  return new Date(session.expires_at * 1000).toISOString();
}

export async function signUpWithSupabase(
  params: {email: string; password: string; displayName: string},
  clientOverride?: SupabaseClient | null,
): Promise<AuthResult> {
  const client = requireClient(clientOverride);
  const cleanEmail = params.email.trim();
  const cleanName = params.displayName.trim() || cleanEmail.split('@')[0] || 'Pengguna FixIt';

  if (params.password.length < 8) {
    throw new ApiError('Kata sandi minimal 8 karakter.', 422);
  }

  const emailRedirectTo =
    typeof window !== 'undefined' && window.location?.origin
      ? `${window.location.origin}/#agent`
      : undefined;

  const {data, error} = await client.auth.signUp({
    email: cleanEmail,
    password: params.password,
    options: {
      data: {display_name: cleanName},
      emailRedirectTo,
    },
  });

  if (error) {
    throw mapAuthError(error, 'Pendaftaran akun Supabase gagal.');
  }

  if (!data.user) {
    throw new ApiError('Pendaftaran gagal: data akun tidak dikembalikan oleh server.', 500);
  }

  // Supabase sends an email confirmation link when confirmations are enabled (session is null).
  if (!data.session) {
    return {
      user: null,
      access_token: null,
      expires_at: null,
      requiresEmailConfirmation: true,
      message:
        'Akun berhasil dibuat. Periksa kotak masuk atau folder spam email Anda untuk konfirmasi sebelum masuk.',
    };
  }

  const cloudUser = await resolveProfileUser(client, data.user);
  return {
    user: cloudUser,
    access_token: data.session.access_token,
    expires_at: formatSessionExpiry(data.session),
    requiresEmailConfirmation: false,
  };
}

export async function signInWithSupabase(
  params: {email: string; password: string},
  clientOverride?: SupabaseClient | null,
): Promise<AuthResult> {
  const client = requireClient(clientOverride);
  const {data, error} = await client.auth.signInWithPassword({
    email: params.email.trim(),
    password: params.password,
  });

  if (error) {
    throw mapAuthError(error, 'Masuk akun Supabase gagal.');
  }
  if (!data.user || !data.session) {
    throw new ApiError('Sesi akun tidak diterima setelah login.', 401);
  }

  const cloudUser = await resolveProfileUser(client, data.user);
  return {
    user: cloudUser,
    access_token: data.session.access_token,
    expires_at: formatSessionExpiry(data.session),
    requiresEmailConfirmation: false,
  };
}

export async function signOutFromSupabase(clientOverride?: SupabaseClient | null): Promise<void> {
  const client = clientOverride ?? getSupabaseClient();
  if (!client) return;
  await client.auth.signOut();
}

export async function requestPasswordResetEmail(
  email: string,
  clientOverride?: SupabaseClient | null,
): Promise<string> {
  const client = requireClient(clientOverride);
  const cleanEmail = email.trim();
  if (!cleanEmail) {
    throw new ApiError('Masukkan alamat email akun Anda terlebih dahulu.', 422);
  }

  const redirectTo =
    typeof window !== 'undefined' && window.location?.origin
      ? `${window.location.origin}/#reset-password`
      : undefined;

  const {error} = await client.auth.resetPasswordForEmail(cleanEmail, {redirectTo});
  if (error) {
    throw mapAuthError(error, 'Gagal mengirim tautan reset kata sandi.');
  }

  return 'Jika email terdaftar, tautan pemulihan kata sandi telah dikirim ke kotak masuk Anda.';
}

export async function updateSupabasePassword(
  newPassword: string,
  clientOverride?: SupabaseClient | null,
): Promise<void> {
  const client = requireClient(clientOverride);
  if (newPassword.length < 8) {
    throw new ApiError('Kata sandi baru minimal 8 karakter.', 422);
  }
  const {error} = await client.auth.updateUser({password: newPassword});
  if (error) {
    throw mapAuthError(error, 'Gagal memperbarui kata sandi akun.');
  }
}

export async function updateUserDisplayName(
  userId: string,
  displayName: string,
  clientOverride?: SupabaseClient | null,
): Promise<CloudUser> {
  const client = requireClient(clientOverride);
  const cleanName = displayName.trim().slice(0, 100);
  if (!cleanName) {
    throw new ApiError('Nama tampilan tidak boleh kosong.', 422);
  }

  const {error: profileErr} = await client
    .from('profiles')
    .update({display_name: cleanName})
    .eq('id', userId);

  if (profileErr) {
    throw new ApiError('Gagal memperbarui profil pengguna.', 400);
  }

  const {data: authData, error: authErr} = await client.auth.updateUser({
    data: {display_name: cleanName},
  });
  if (authErr || !authData.user) {
    throw mapAuthError(authErr, 'Gagal menyinkronkan metadata profil.');
  }

  return resolveProfileUser(client, authData.user);
}

export async function getActiveSupabaseSession(
  clientOverride?: SupabaseClient | null,
): Promise<{user: CloudUser; accessToken: string} | null> {
  const client = clientOverride ?? getSupabaseClient();
  if (!client) return null;

  const {data, error} = await client.auth.getSession();
  if (error || !data.session?.user) {
    return null;
  }

  const cloudUser = await resolveProfileUser(client, data.session.user);
  return {
    user: cloudUser,
    accessToken: data.session.access_token,
  };
}

export function subscribeSupabaseAuth(
  onChange: (
    event: AuthEventKind,
    sessionState: {user: CloudUser; accessToken: string} | null,
  ) => void,
  clientOverride?: SupabaseClient | null,
): () => void {
  const client = clientOverride ?? getSupabaseClient();
  if (!client) {
    return () => {};
  }

  const {
    data: {subscription},
  } = client.auth.onAuthStateChange((event, session) => {
    const mappedEvent = event as AuthEventKind;
    if (!session?.user) {
      onChange(mappedEvent, null);
      return;
    }
    void resolveProfileUser(client, session.user).then((cloudUser) => {
      onChange(mappedEvent, {
        user: cloudUser,
        accessToken: session.access_token,
      });
    });
  });

  return () => {
    subscription.unsubscribe();
  };
}
