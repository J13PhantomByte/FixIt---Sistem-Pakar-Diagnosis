import {useEffect, useRef, useState} from 'react';
import type {AppRoute} from '../types/fixit';

interface NavbarProps {
  currentRoute: AppRoute;
  onNavigate: (route: AppRoute) => void;
}

const NAV_ITEMS: {route: AppRoute; label: string}[] = [
  {route: 'beranda', label: 'Beranda'},
  {route: 'diagnosis', label: 'Diagnosis'},
  {route: 'agent', label: 'Agent PC'},
  {route: 'alat', label: 'Alat Bantu'},
  {route: 'riwayat', label: 'Riwayat'},
];

export function Navbar({currentRoute, onNavigate}: NavbarProps) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!mobileOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMobileOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    closeButtonRef.current?.focus();
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [mobileOpen]);

  const handleLinkClick = (
    event: React.MouseEvent<HTMLAnchorElement>,
    route: AppRoute,
  ) => {
    event.preventDefault();
    onNavigate(route);
    setMobileOpen(false);
  };

  return (
    <header className="sticky top-0 z-40 border-b border-[#263859] bg-[#0A1120]/95 backdrop-blur-sm">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-8 px-4 sm:px-6 lg:px-8">
        {/* Zone 1: Single clean wordmark */}
        <a
          href="#beranda"
          onClick={(e) => handleLinkClick(e, 'beranda')}
          className="inline-flex min-h-[44px] items-center gap-2.5 whitespace-nowrap shrink-0 text-lg font-bold tracking-tight text-[#F8FAFC] hover:text-[#22D3EE] transition-colors"
        >
          <svg
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="none"
            aria-hidden="true"
            className="text-[#14B8A6]"
          >
            <rect
              x="2.5"
              y="2.5"
              width="19"
              height="19"
              rx="4"
              stroke="currentColor"
              strokeWidth="1.75"
            />
            <path
              d="M7 9H12.5M7 15H10.5M14.5 9L17 11.5L14.5 14"
              stroke="#22D3EE"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span>FixIt</span>
        </a>

        {/* Zone 2: 4 concise single-line text nav links */}
        <nav
          aria-label="Navigasi utama"
          className="hidden md:flex items-center gap-6"
        >
          {NAV_ITEMS.map((item) => {
            const isActive = currentRoute === item.route;
            return (
              <a
                key={item.route}
                href={`#${item.route}`}
                onClick={(e) => handleLinkClick(e, item.route)}
                aria-current={isActive ? 'page' : undefined}
                className={`relative inline-flex min-h-[44px] items-center whitespace-nowrap shrink-0 text-sm font-medium transition-colors ${
                  isActive
                    ? 'text-[#22D3EE]'
                    : 'text-[#CBD5E1] hover:text-[#F8FAFC]'
                }`}
              >
                <span>{item.label}</span>
                {isActive ? (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-0 bottom-0 h-0.5 bg-[#22D3EE]"
                  />
                ) : null}
              </a>
            );
          })}
        </nav>

        {/* Zone 3: 1 primary CTA + mobile menu toggle */}
        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => {
              onNavigate('diagnosis');
              setMobileOpen(false);
            }}
            className="hidden sm:inline-flex min-h-[44px] items-center justify-center rounded-lg bg-[#06B6D4] px-4 py-2 text-sm font-semibold text-[#04121E] whitespace-nowrap shrink-0 transition-colors hover:bg-[#22D3EE] active:bg-[#0891B2]"
          >
            Mulai Diagnosis
          </button>

          <button
            type="button"
            onClick={() => setMobileOpen((prev) => !prev)}
            aria-expanded={mobileOpen}
            aria-controls="mobile-nav-drawer"
            aria-label={mobileOpen ? 'Tutup menu navigasi' : 'Buka menu navigasi'}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg border border-[#263859] bg-[#111C33] text-[#F1F5F9] hover:border-[#22D3EE] md:hidden"
          >
            {mobileOpen ? (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path
                  d="M6 6L18 18M6 18L18 6"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
              </svg>
            ) : (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path
                  d="M4 7H20M4 12H20M4 17H20"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
              </svg>
            )}
          </button>
        </div>
      </div>

      {/* Mobile navigation drawer */}
      {mobileOpen ? (
        <div
          id="mobile-nav-drawer"
          className="border-t border-[#263859] bg-[#0F172A] px-4 py-4 md:hidden"
        >
          <div className="flex items-center justify-between pb-2">
            <span className="text-xs font-medium text-[#94A3B8]">Menu Navigasi</span>
            <button
              ref={closeButtonRef}
              type="button"
              onClick={() => setMobileOpen(false)}
              aria-label="Tutup menu"
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-sm text-[#94A3B8] hover:text-[#F8FAFC]"
            >
              Tutup
            </button>
          </div>
          <nav aria-label="Navigasi mobile" className="flex flex-col gap-1">
            {NAV_ITEMS.map((item) => {
              const isActive = currentRoute === item.route;
              return (
                <a
                  key={item.route}
                  href={`#${item.route}`}
                  onClick={(e) => handleLinkClick(e, item.route)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`flex min-h-[44px] items-center rounded-lg px-3 text-sm font-medium transition-colors ${
                    isActive
                      ? 'bg-[#182642] text-[#22D3EE]'
                      : 'text-[#E2E8F0] hover:bg-[#111C33]'
                  }`}
                >
                  {item.label}
                </a>
              );
            })}
            <button
              type="button"
              onClick={() => {
                onNavigate('diagnosis');
                setMobileOpen(false);
              }}
              className="mt-2 inline-flex min-h-[44px] w-full items-center justify-center rounded-lg bg-[#06B6D4] px-4 py-2.5 text-sm font-semibold text-[#04121E] transition-colors hover:bg-[#22D3EE]"
            >
              Mulai Diagnosis
            </button>
          </nav>
        </div>
      ) : null}
    </header>
  );
}
