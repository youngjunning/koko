import type { ReactNode } from 'react';
import { StationsLayout } from '../../components/stations/stations-layout';
import '../../components/stations/stations.css';

export default function Layout({ children }: { children: ReactNode }) {
  return <StationsLayout>{children}</StationsLayout>;
}
