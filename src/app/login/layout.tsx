import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Masuk Portal | MAS Raudlatul Hidayah',
  robots: {
    index: false,
    follow: false,
  },
};

export default function LoginLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
