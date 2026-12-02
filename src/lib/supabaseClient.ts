import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://znklwaezmonwyuozlmfs.supabase.co';

const defaultAnonKey = 'sb_publishable_NGSpNxdXyrGEOreUv8fODA_bHUsfMeE';

const supabaseKey =
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  defaultAnonKey;

export const supabase = createClient(supabaseUrl, supabaseKey);

// Server-side admin client dengan service_role key untuk menjamin persistensi data sistem (SYS_SCH, SYS_AUTH, SYS_SESS, dsb.) aman dari blokir RLS
const serviceRoleKey =
  typeof window === 'undefined'
    ? process.env.SUPABASE_SERVICE_ROLE_KEY || supabaseKey
    : '';

export const supabaseAdmin =
  typeof window === 'undefined'
    ? createClient(supabaseUrl, serviceRoleKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
    : supabase;
