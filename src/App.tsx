import {lazy, Suspense, useCallback, useEffect, useState} from 'react';
import {Navbar} from './components/Navbar';
import {LandingPage} from './pages/LandingPage';
import {ApiError, fetchCategories} from './services/api';
import {getActiveSupabaseSession, subscribeSupabaseAuth} from './services/authService';
import type {AppRoute, Category, CloudUser} from './types/fixit';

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

export default function App() {
  const [route, setRoute] = useState<AppRoute>(() => routeFromHash());
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);

  const [categories, setCategories] = useState<Category[]>([]);
  const [categoriesLoading, setCategoriesLoading] = useState<boolean>(true);
  const [categoriesError, setCategoriesError] = useState<string | null>(null);
  const [cloudUser, setCloudUser] = useState<CloudUser | null>(null);
  const [cloudAccessToken, setCloudAccessToken] = useState<string | null>(null);
  const [passwordRecoveryMode, setPasswordRecoveryMode] = useState<boolean>(
    () => routeFromHash() === 'reset-password',
  );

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
  }, [loadCategories]);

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
    });

    return () => {
      mounted = false;
      unsub();
    };
  }, []);

  useEffect(() => {
    const onHashChange = () => {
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
