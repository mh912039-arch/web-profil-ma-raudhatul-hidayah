import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Portal Administrasi | MAS Raudlatul Hidayah',
  robots: {
    index: false,
    follow: false,
  },
};

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
