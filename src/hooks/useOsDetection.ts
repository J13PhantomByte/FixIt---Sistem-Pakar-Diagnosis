import {useMemo} from 'react';
import type {OsFamily} from '../types/fixit';

interface NavigatorWithUAData extends Navigator {
  userAgentData?: {
    platform?: string;
  };
}

export function detectClientOs(): OsFamily | null {
  if (typeof navigator === 'undefined') {
    return null;
  }
  const nav = navigator as NavigatorWithUAData;
  const platformHint = (nav.userAgentData?.platform || navigator.userAgent || '').toLowerCase();

  if (platformHint.includes('win')) {
    return 'windows';
  }
  if (platformHint.includes('mac')) {
    return 'macos';
  }
  if (platformHint.includes('linux') && !platformHint.includes('android')) {
    return 'linux';
  }
  return null;
}

export function useOsDetection(): OsFamily | null {
  return useMemo(() => detectClientOs(), []);
}
