import type { Metadata } from 'next';
import type { ReactNode } from 'react';

export const metadata: Metadata = { title: 'Koko Station · 小可工位' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="zh-CN"><body style={{ margin: 0 }}>{children}</body></html>;
}
