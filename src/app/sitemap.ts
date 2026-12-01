import { MetadataRoute } from 'next';
import fs from 'fs';
import path from 'path';
import { supabase } from '@/lib/supabaseClient';
import { schoolData } from '@/data/mockSchoolData';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

interface SitemapArticle {
  slug: string;
  lastModified: string;
}

async function getPublishedArticleSlugs(): Promise<SitemapArticle[]> {
  const seen = new Set<string>();
  const results: SitemapArticle[] = [];

  // 1. Ambil artikel terbit dari Supabase sebagai sumber utama
  try {
    const { data, error } = await supabase
      .from('articles')
      .select('slug, updated_at, published_at, is_published')
      .order('published_at', { ascending: false });

    if (!error && Array.isArray(data) && data.length > 0) {
      for (const row of data) {
        if (!row?.slug || row.is_published === false) continue;
        const slug = String(row.slug).trim();
        if (!slug || seen.has(slug)) continue;
        seen.add(slug);
        const ts = row.updated_at || row.published_at || new Date().toISOString();
        results.push({
          slug,
          lastModified: new Date(ts).toISOString(),
        });
      }
      if (results.length > 0) return results;
    }
  } catch (err) {
    console.warn('[Sitemap] Gagal membaca artikel dari Supabase:', err);
  }

  // 2. Fallback ke src/data/articlesData.json
  try {
    const filePath = path.join(process.cwd(), 'src', 'data', 'articlesData.json');
    if (fs.existsSync(filePath)) {
      const list = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (Array.isArray(list)) {
        for (const item of list) {
          if (!item?.slug || item.is_published === false) continue;
          const slug = String(item.slug).trim();
          if (!slug || seen.has(slug)) continue;
          seen.add(slug);
          const ts = item.updated_at || item.created_at || new Date().toISOString();
          results.push({
            slug,
            lastModified: new Date(ts).toISOString(),
          });
        }
        if (results.length > 0) return results;
      }
    }
  } catch (err) {
    console.warn('[Sitemap] Gagal membaca fallback articlesData.json:', err);
  }

  // 3. Fallback ke data statis default
  for (const item of schoolData.news) {
    if (!item?.slug || seen.has(item.slug)) continue;
    seen.add(item.slug);
    results.push({
      slug: item.slug,
      lastModified: new Date().toISOString(),
    });
  }

  return results;
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const baseUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://www.masraudlatulhidayah.sch.id').replace(/\/$/, '');
  const nowIso = new Date().toISOString();

  // Hanya cantumkan halaman kanonik (hindari rute redirect seperti /profil, /akademik, /kesiswaan)
  const staticPages: Array<{
    path: string;
    changeFrequency: 'daily' | 'weekly' | 'monthly';
    priority: number;
  }> = [
    { path: '', changeFrequency: 'daily', priority: 1.0 },
    { path: '/profil/visi-misi', changeFrequency: 'weekly', priority: 0.9 },
    { path: '/profil/sejarah', changeFrequency: 'monthly', priority: 0.8 },
    { path: '/profil/fasilitas', changeFrequency: 'weekly', priority: 0.8 },
    { path: '/profil/guru-tendik', changeFrequency: 'weekly', priority: 0.8 },
    { path: '/akademik/ekstrakurikuler', changeFrequency: 'weekly', priority: 0.8 },
    { path: '/akademik/foto-juara', changeFrequency: 'weekly', priority: 0.7 },
    { path: '/prestasi', changeFrequency: 'weekly', priority: 0.8 },
    { path: '/warta', changeFrequency: 'daily', priority: 0.9 },
    { path: '/galeri', changeFrequency: 'weekly', priority: 0.7 },
    { path: '/kontak', changeFrequency: 'monthly', priority: 0.8 },
  ];

  const staticEntries: MetadataRoute.Sitemap = staticPages.map((page) => ({
    url: `${baseUrl}${page.path}`,
    lastModified: nowIso,
    changeFrequency: page.changeFrequency,
    priority: page.priority,
  }));

  const articles = await getPublishedArticleSlugs();
  const articleEntries: MetadataRoute.Sitemap = articles.map((art) => ({
    url: `${baseUrl}/warta/${encodeURIComponent(art.slug)}`,
    lastModified: art.lastModified,
    changeFrequency: 'weekly',
    priority: 0.7,
  }));

  return [...staticEntries, ...articleEntries];
}
