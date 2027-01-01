import Link from 'next/link';
import type { ReactNode } from 'react';

export function StationsLayout({ children, backHref }: { children: ReactNode; backHref?: string }) {
  return (
    <div className="stations-shell">
      <a className="stations-skip" href="#stations-main">跳到主要内容</a>
      <header className="stations-bar">
        <div className="stations-bar-content">
          <span className="stations-brand"><span aria-hidden="true" />Koko Station</span>
          <nav aria-label="Koko Station 小可工位">
            <Link href="/stations" prefetch={false} aria-current="page">工位概览</Link>
          </nav>
          {backHref && <Link className="stations-back" href={backHref}>返回小界工厂</Link>}
        </div>
      </header>
      <main id="stations-main" className="stations-main" tabIndex={-1}>{children}</main>
    </div>
  );
}
