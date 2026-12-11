import {lazy, Suspense, useCallback, useEffect, useRef, useState} from 'react';
import {Navbar} from './components/Navbar';
import {LandingPage} from './pages/LandingPage';
import {ApiError, fetchCategories} from './services/api';
import {getActiveSupabaseSession, subscribeSupabaseAuth} from './services/authService';
import {claimDeviceToken, linkGuestDeviceToAccount} from './services/cloudApi';
import {clearGuestSession, loadGuestSession, saveGuestSession} from './services/guestSession';
import type {AppRoute, Category, CloudUser, GuestSessionInfo} from './types/fixit';

const DiagnosisPage = lazy(() =>
  import('./pages/DiagnosisPage').then((mod) => ({default: mod.DiagnosisPage})),
);
const AgentPage = lazy(() => import('./pages/AgentPage').then((mod) => ({default: mod.AgentPage})));
const ToolsPage = lazy(() => import('./pages/ToolsPage').then((mod) => ({default: mod.ToolsPage})));
const HistoryPage = lazy(() =>
  import('./pages/HistoryPage').then((mod) => ({default: mod.HistoryPage})),
);

function RouteLoadingFallback() {
  return (
    <div
      role="status"
      aria-live="polite"
      className="space-y-4 rounded-xl border border-[#263859] bg-[#111C33] p-6"
    >
      <div className="h-5 w-48 animate-pulse rounded bg-[#182642]" />
      <div className="h-24 w-full animate-pulse rounded bg-[#0A1120]" />
      <span className="sr-only">Memuat halaman...</span>
    </div>
  );
}

function routeFromHash(): AppRoute {
  if (typeof window === 'undefined') return 'beranda';
  const rawHash = window.location.hash.replace(/^#/, '').trim();
  const hashRoute = rawHash.split(/[?&]/)[0]?.toLowerCase() ?? '';
  if (
    hashRoute === 'diagnosis' ||
    hashRoute === 'agent' ||
    hashRoute === 'alat' ||
    hashRoute === 'riwayat' ||
    hashRoute === 'reset-password' ||
    hashRoute === 'beranda'
  ) {
    return hashRoute;
  }
  return 'beranda';
}

function extractAndStripClaimToken(): string | null {
  if (typeof window === 'undefined') return null;

  const rawHash = window.location.hash.replace(/^#/, '');
  const hashQIdx = rawHash.indexOf('?');
  const hashRoute = hashQIdx >= 0 ? rawHash.slice(0, hashQIdx) : rawHash;
  const hashParams = new URLSearchParams(hashQIdx >= 0 ? rawHash.slice(hashQIdx + 1) : '');
  const searchParams = new URLSearchParams(window.location.search);

  const token = (hashParams.get('claim') ?? searchParams.get('claim') ?? '').trim();
  if (!token) return null;

  hashParams.delete('claim');
  searchParams.delete('claim');

  const cleanSearch = searchParams.toString();
  const cleanHashQuery = hashParams.toString();
  const resolvedHashRoute = hashRoute || 'agent';
  const nextHash = `#${resolvedHashRoute}${cleanHashQuery ? `?${cleanHashQuery}` : ''}`;
  const nextUrl = `${window.location.pathname}${cleanSearch ? `?${cleanSearch}` : ''}${nextHash}`;
  window.history.replaceState(null, '', nextUrl);
  return token;
}

export default function App() {
  const [route, setRoute] = useState<AppRoute>(() => routeFromHash());
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);

  const [categories, setCategories] = useState<Category[]>([]);
  const [categoriesLoading, setCategoriesLoading] = useState<boolean>(true);
  const [categoriesError, setCategoriesError] = useState<string | null>(null);
  const [cloudUser, setCloudUser] = useState<CloudUser | null>(null);
  const [cloudAccessToken, setCloudAccessToken] = useState<string | null>(null);
  const [authInitialized, setAuthInitialized] = useState<boolean>(false);
  const [guestSession, setGuestSession] = useState<GuestSessionInfo | null>(null);
  const [pendingClaimToken, setPendingClaimToken] = useState<string | null>(() => {
    const tok = extractAndStripClaimToken();
    return tok;
  });
  const [claimingDevice, setClaimingDevice] = useState<boolean>(false);
  const [claimNotice, setClaimNotice] = useState<string | null>(null);
  const [claimError, setClaimError] = useState<string | null>(null);
  const [cloudRefreshNonce, setCloudRefreshNonce] = useState<number>(0);

  const [passwordRecoveryMode, setPasswordRecoveryMode] = useState<boolean>(
    () => routeFromHash() === 'reset-password',
  );
  const linkingInProgressRef = useRef<boolean>(false);

  const loadCategories = useCallback(async () => {
    setCategoriesLoading(true);
    setCategoriesError(null);
    try {
      const data = await fetchCategories();
      setCategories(data);
    } catch (err) {
      setCategoriesError(
        err instanceof ApiError ? err.message : 'Tidak dapat memuat kategori masalah.',
      );
    } finally {
      setCategoriesLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCategories();
    void loadGuestSession().then((savedGuest) => {
      if (savedGuest) {
        setGuestSession(savedGuest);
      }
    });
  }, [loadCategories]);

  useEffect(() => {
    if (pendingClaimToken && route !== 'agent') {
      setRoute('agent');
    }
  }, [pendingClaimToken, route]);

  useEffect(() => {
    let mounted = true;
    void getActiveSupabaseSession().then((session) => {
      if (!mounted) return;
      if (session) {
        setCloudUser(session.user);
        setCloudAccessToken(session.accessToken);
      } else {
        setCloudUser(null);
        setCloudAccessToken(null);
      }
      setAuthInitialized(true);
    });

    const unsub = subscribeSupabaseAuth((event, session) => {
      if (!mounted) return;
      if (event === 'PASSWORD_RECOVERY') {
        setPasswordRecoveryMode(true);
        setRoute('agent');
        if (window.location.hash !== '#agent') {
          window.location.hash = 'agent';
        }
      }
      if (session) {
        setCloudUser(session.user);
        setCloudAccessToken(session.accessToken);
      } else {
        setCloudUser(null);
        setCloudAccessToken(null);
      }
      setAuthInitialized(true);
    });

    return () => {
      mounted = false;
      unsub();
    };
  }, []);

  // Auto-claim device when browser is opened by the Zero-Config Agent
  useEffect(() => {
    if (!authInitialized || !pendingClaimToken) return;
    const tokenToClaim = pendingClaimToken;
    setPendingClaimToken(null);
    setClaimingDevice(true);
    setClaimError(null);

    void claimDeviceToken(tokenToClaim, cloudAccessToken)
      .then(async (res) => {
        if (
          res.mode === 'guest_claimed' &&
          res.guest_session_token &&
          res.realtime_topic &&
          res.expires_at
        ) {
          const nextGuest: GuestSessionInfo = {
            device_id: res.device_id,
            device_name: res.device_name,
            guest_session_token: res.guest_session_token,
            realtime_topic: res.realtime_topic,
            expires_at: res.expires_at,
          };
          await saveGuestSession(nextGuest);
          setGuestSession(nextGuest);
          setClaimNotice(
            `Perangkat "${res.device_name}" terhubung otomatis dalam Mode Tamu. Anda dapat memicu diagnosis, melihat telemetri, atau menautkannya ke akun kapan saja.`,
          );
        } else if (res.mode === 'account_linked') {
          await clearGuestSession();
          setGuestSession(null);
          setClaimNotice(
            `Perangkat "${res.device_name}" berhasil ditautkan otomatis ke akun FixIt Anda.`,
          );
          setCloudRefreshNonce((n) => n + 1);
        }
      })
      .catch((err) => {
        setClaimError(
          err instanceof ApiError
            ? err.message
            : 'Token koneksi otomatis tidak valid atau telah kedaluwarsa. Jalankan ulang Agent atau buka ulang dashboard dari terminal Agent.',
        );
      })
      .finally(() => {
        setClaimingDevice(false);
      });
  }, [authInitialized, pendingClaimToken, cloudAccessToken]);

  // Automatically link active guest device & migrate its history when user signs in
  useEffect(() => {
    if (!authInitialized || !cloudAccessToken || !guestSession || linkingInProgressRef.current) {
      return;
    }
    linkingInProgressRef.current = true;
    void linkGuestDeviceToAccount(cloudAccessToken, {
      guestSessionToken: guestSession.guest_session_token,
    })
      .then(async (res) => {
        await clearGuestSession();
        setGuestSession(null);
        setClaimNotice(
          `Perangkat "${res.device_name}" dan ${res.migrated_diagnoses_count} riwayat diagnosis berhasil ditautkan ke akun FixIt Anda.`,
        );
        setCloudRefreshNonce((n) => n + 1);
      })
      .catch(async (err) => {
        // If guest session was already invalidated/linked elsewhere, clear local vault cleanly
        if (err instanceof ApiError && err.status === 401) {
          await clearGuestSession();
          setGuestSession(null);
        } else if (err instanceof ApiError) {
          setClaimError(err.message);
        }
      })
      .finally(() => {
        linkingInProgressRef.current = false;
      });
  }, [authInitialized, cloudAccessToken, guestSession]);

  useEffect(() => {
    const onHashChange = () => {
      const claimTok = extractAndStripClaimToken();
      if (claimTok) {
        setPendingClaimToken(claimTok);
        setRoute('agent');
        return;
      }
      const next = routeFromHash();
      if (next === 'reset-password') {
        setPasswordRecoveryMode(true);
        setRoute('agent');
      } else {
        setRoute(next);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const navigate = useCallback((nextRoute: AppRoute) => {
    const resolvedRoute: AppRoute = nextRoute === 'reset-password' ? 'agent' : nextRoute;
    if (nextRoute === 'reset-password') {
      setPasswordRecoveryMode(true);
    }
    setRoute(resolvedRoute);
    if (window.location.hash !== `#${resolvedRoute}`) {
      window.location.hash = resolvedRoute;
    }
    window.scrollTo({top: 0, behavior: 'smooth'});
  }, []);

  const handleStartDiagnosis = useCallback(
    (categoryId: string | null = null) => {
      setSelectedCategoryId(categoryId);
      navigate('diagnosis');
    },
    [navigate],
  );

  const effectiveRoute: AppRoute = route === 'reset-password' ? 'agent' : route;

  return (
    <div className="flex min-h-screen flex-col overflow-x-hidden bg-[#0A1120] text-[#F1F5F9]">
      <Navbar currentRoute={effectiveRoute} onNavigate={navigate} />

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10 lg:px-8">
        <Suspense fallback={<RouteLoadingFallback />}>
          {effectiveRoute === 'beranda' ? (
            <LandingPage
              categories={categories}
              categoriesLoading={categoriesLoading}
              categoriesError={categoriesError}
              onRetryCategories={() => void loadCategories()}
              onStartDiagnosis={handleStartDiagnosis}
              onOpenAgent={() => navigate('agent')}
              onOpenTools={() => navigate('alat')}
            />
          ) : null}

          {effectiveRoute === 'diagnosis' ? (
            <DiagnosisPage
              categories={categories}
              selectedCategoryId={selectedCategoryId}
              onSelectCategory={setSelectedCategoryId}
              onOpenTools={() => navigate('alat')}
            />
          ) : null}

          {effectiveRoute === 'agent' ? (
            <AgentPage
              onOpenTools={() => navigate('alat')}
              onOpenManualDiagnosis={() => handleStartDiagnosis(null)}
              cloudUser={cloudUser}
              cloudAccessToken={cloudAccessToken}
              guestSession={guestSession}
              claimingDevice={claimingDevice}
              claimNotice={claimNotice}
              claimError={claimError}
              cloudRefreshNonce={cloudRefreshNonce}
              onClearClaimFeedback={() => {
                setClaimNotice(null);
                setClaimError(null);
              }}
              onClearGuestSession={() => {
                void clearGuestSession();
                setGuestSession(null);
              }}
              onGuestSessionActivated={async (nextGuest) => {
                await saveGuestSession(nextGuest);
                setGuestSession(nextGuest);
              }}
              passwordRecoveryMode={passwordRecoveryMode}
              onClearPasswordRecovery={() => setPasswordRecoveryMode(false)}
              onCloudAuthenticated={(user, token) => {
                setCloudUser(user);
                setCloudAccessToken(token);
              }}
              onCloudLoggedOut={() => {
                setCloudUser(null);
                setCloudAccessToken(null);
                setPasswordRecoveryMode(false);
              }}
            />
          ) : null}

          {effectiveRoute === 'alat' ? <ToolsPage /> : null}

          {effectiveRoute === 'riwayat' ? (
            <HistoryPage
              onStartDiagnosis={() => handleStartDiagnosis(null)}
              onOpenTools={() => navigate('alat')}
              cloudUser={cloudUser}
              cloudAccessToken={cloudAccessToken}
              guestSession={guestSession}
              onClearGuestSession={() => {
                void clearGuestSession();
                setGuestSession(null);
              }}
              onOpenAgentHub={() => navigate('agent')}
            />
          ) : null}
        </Suspense>
      </main>

      <footer className="border-t border-[#263859] bg-[#0A1120] py-6">
        <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-4 px-4 text-xs text-[#94A3B8] sm:flex-row sm:items-center sm:px-6 lg:px-8">
          <p>FixIt · Sistem Pakar Diagnosis Komputer Berbasis Aturan IF-THEN (Forward Chaining)</p>
          <div className="flex flex-wrap items-center gap-5">
            <a
              href="#beranda"
              onClick={(e) => {
                e.preventDefault();
                navigate('beranda');
              }}
              className="hover:text-[#F8FAFC]"
            >
              Beranda
            </a>
            <a
              href="#diagnosis"
              onClick={(e) => {
                e.preventDefault();
                navigate('diagnosis');
              }}
              className="hover:text-[#F8FAFC]"
            >
              Diagnosis
            </a>
            <a
              href="#agent"
              onClick={(e) => {
                e.preventDefault();
                navigate('agent');
              }}
              className="hover:text-[#F8FAFC]"
            >
              Agent PC
            </a>
            <a
              href="#alat"
              onClick={(e) => {
                e.preventDefault();
                navigate('alat');
              }}
              className="hover:text-[#F8FAFC]"
            >
              Alat Bantu
            </a>
            <a
              href="#riwayat"
              onClick={(e) => {
                e.preventDefault();
                navigate('riwayat');
              }}
              className="hover:text-[#F8FAFC]"
            >
              Riwayat
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
