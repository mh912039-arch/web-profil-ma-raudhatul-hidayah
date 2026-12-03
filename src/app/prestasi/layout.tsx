import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Prestasi & Penghargaan | MAS Raudlatul Hidayah',
  description: 'Catatan prestasi akademik, kepramukaan, KSM, dan kejuaraan siswa MAS Raudlatul Hidayah.',
  alternates: {
    canonical: 'https://www.masraudlatulhidayah.sch.id/prestasi',
  },
  openGraph: {
    url: 'https://www.masraudlatulhidayah.sch.id/prestasi',
    title: 'Prestasi & Penghargaan | MAS Raudlatul Hidayah',
  },
};

export default function PrestasiLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
