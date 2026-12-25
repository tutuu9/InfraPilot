'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { ApiFailure } from '@/lib/api';

export function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 5_000,
            // An answer such as "not found" will not change by asking again; a lost connection may.
            retry: (count, error) => count < 2 && error instanceof ApiFailure && !(error.status in FINAL),
          },
        },
      }),
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const FINAL = { 400: true, 401: true, 403: true, 404: true };
