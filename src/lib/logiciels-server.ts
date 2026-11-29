import { unstable_cache } from 'next/cache';
import { getSupabaseServer, isBuildWithoutSupabase } from './supabase/server';
import type { Logiciel } from '@/types/logiciel';
import type { VoteCounts } from './verdict';
import { mapLogicielRow, type LogicielRow } from './logiciel-doc';
import { appliquerTraduction } from './traductions';
import { DEFAULT_LANG, type Lang } from './i18n/config';

// Lecture de toute la liste (133+ fiches et plus), utilisée par chaque page de
// fiche (navigation précédent/suivant), l'accueil, le sitemap et llms.txt.
// Mise en cache indépendamment de la revalidation propre à chaque page pour ne
// pas relire toute la table à chaque régénération de fiche. 1 h (comme les
// pages) : le quota de calcul Vercel est partagé avec un autre projet, donc on
// régénère rarement ; une fiche modifiée apparaît dans l'heure (ou au prochain
// déploiement).
// Pendant le build, plusieurs processus lisent la base en même temps : une lecture peut dépasser le
// délai du rôle public (code 57014, « statement timeout ») ou échouer sur le réseau, alors qu'elle
// réussit une seconde plus tard. On la retente quelques fois avant de faire échouer le build.
const ERREURS_PASSAGERES = /57014|statement timeout|fetch failed|ECONNRESET|ETIMEDOUT|upstream connect error|connection termination|502|503|504/i;

async function avecReprise<T>(
  lecture: () => PromiseLike<{ data: T; error: { code?: string; message?: string } | null }>,
  tentatives = 4,
): Promise<{ data: T; error: { code?: string; message?: string } | null }> {
  let dernier = await lecture();
  for (let i = 1; i < tentatives && dernier.error && ERREURS_PASSAGERES.test(`${dernier.error.code ?? ''} ${dernier.error.message ?? ''}`); i++) {
    await new Promise((r) => setTimeout(r, 800 * i));
    dernier = await lecture();
  }
  return dernier;
}

const getLogicielsCached = unstable_cache(
  async (): Promise<Logiciel[]> => {
    const { data, error } = await avecReprise(() => getSupabaseServer().from('logiciels').select('*').order('slug'));
    if (error) throw error;
    return (data as LogicielRow[]).map(mapLogicielRow);
  },
  ['logiciels-all'],
  { revalidate: 3600 },
);

// Le cas « build de CI sans variables » reste HORS du cache : sinon la liste vide qu'il
// produit serait mémorisée (cache de données de Next, persistant d'un build à l'autre) et
// resservie pendant une heure aux builds suivants, même une fois les variables posées.
// La liste en cache est toujours en français ; la traduction est appliquée en mémoire
// (src/content/en), sans lecture de base de plus.
export async function getLogiciels(lang: Lang = DEFAULT_LANG): Promise<Logiciel[]> {
  if (isBuildWithoutSupabase()) return [];
  const liste = await getLogicielsCached();
  return lang === DEFAULT_LANG ? liste : liste.map((l) => appliquerTraduction(l, lang));
}

export async function getLogicielBySlug(slug: string, lang: Lang = DEFAULT_LANG): Promise<Logiciel | null> {
  if (isBuildWithoutSupabase()) return null;
  const { data, error } = await avecReprise(() => getSupabaseServer().from('logiciels').select('*').eq('slug', slug).maybeSingle());
  if (error) throw error;
  return data ? appliquerTraduction(mapLogicielRow(data as LogicielRow), lang) : null;
}

export async function getVoteCounts(logicielId: string): Promise<VoteCounts> {
  if (isBuildWithoutSupabase()) return { remplace: 0, pasRemplacable: 0 };
  const { data, error } = await avecReprise(() => getSupabaseServer().rpc('vote_counts', { p_slug: logicielId }));
  if (error) throw error;
  const row = (data as { remplace: number; pas_remplacable: number }[] | null)?.[0];
  return { remplace: row?.remplace ?? 0, pasRemplacable: row?.pas_remplacable ?? 0 };
}

// Nombre de retours publiés « je l'ai construit » par fiche, en une seule lecture (la
// RLS ne laisse lire que les retours publiés). Une erreur donne simplement « aucun ».
export async function getNbConstruits(): Promise<Record<string, number>> {
  if (isBuildWithoutSupabase()) return {};
  try {
    const { data, error } = await getSupabaseServer().from('retours').select('logiciel_slug').eq('type', 'construit').limit(5000);
    if (error) throw error;
    const nb: Record<string, number> = {};
    for (const r of data as { logiciel_slug: string }[]) nb[r.logiciel_slug] = (nb[r.logiciel_slug] ?? 0) + 1;
    return nb;
  } catch (e) {
    console.error('getNbConstruits:', e);
    return {};
  }
}

export interface Retour {
  id: string;
  type: 'construit' | 'casse';
  texte: string;
  lien: string | null;
  langue: 'fr' | 'en';
  createdAt: number;
}

// Retours publiés d'une fiche (la RLS ne laisse lire que les publiés). Une erreur ne
// doit jamais casser la fiche : on affiche alors simplement « aucun retour ».
export async function getRetours(slug: string): Promise<Retour[]> {
  if (isBuildWithoutSupabase()) return [];
  try {
    const { data, error } = await getSupabaseServer()
      .from('retours')
      .select('id, type, texte, lien, langue, created_at')
      .eq('logiciel_slug', slug)
      .order('created_at', { ascending: false })
      .limit(20);
    if (error) throw error;
    return (data as { id: string; type: Retour['type']; texte: string; lien: string | null; langue: Retour['langue']; created_at: string }[]).map((r) => ({
      id: r.id,
      type: r.type,
      texte: r.texte,
      lien: r.lien,
      langue: r.langue,
      createdAt: new Date(r.created_at).getTime(),
    }));
  } catch (e) {
    console.error('getRetours:', e);
    return [];
  }
}
