import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

export type CultsVideo = { url: string; poster: string };

export type CultsModel = {
  slug: string;
  name: string;
  description: string;
  url: string;
  publishedAt: string;
  thumbnail: string;
  gallery: string[];
  videos: CultsVideo[];
  tags: string[];
  priceCents: number;
  priceFormatted: string;
  likesCount: number;
  downloadsCount: number;
};

type RawCreation = {
  slug?: string;
  name?: string;
  description?: string;
  url?: string;
  publishedAt?: string;
  illustrationImageUrl?: string;
  illustrations?: Array<{ imageUrl?: string }> | null;
  videos?: Array<{ url?: string; imageUrl?: string }> | null;
  tags?: string[] | null;
  price?: { cents?: number; formatted?: string } | null;
  likesCount?: number;
  downloadsCount?: number;
};


const GRAPHQL = "https://cults3d.com/graphql";

async function loadCreds(): Promise<{ user: string; pass: string } | null> {
  // Env-var override (read at request time), falls back to studio_settings.
  const envUser = process.env["CULTS_USERNAME"];
  const envPass = process.env["CULTS_API_KEY"];
  if (envUser && envPass) return { user: envUser, pass: envPass };

  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data } = await supabaseAdmin
    .from("studio_settings")
    .select("cults_username, cults_api_key")
    .eq("id", "singleton")
    .maybeSingle();
  if (!data?.cults_username || !data?.cults_api_key) return null;
  return { user: data.cults_username, pass: data.cults_api_key };
}

function authHeader(user: string, pass: string) {
  const token = Buffer.from(`${user}:${pass}`).toString("base64");
  return `Basic ${token}`;
}

const VIDEO_RE = /\.(mp4|webm|mov|m4v)(\?|$)/i;

function normalize(r: RawCreation): CultsModel {
  const tags = Array.isArray(r.tags) ? r.tags.filter((t): t is string => !!t) : [];
  const allIllustrations = Array.isArray(r.illustrations)
    ? r.illustrations.map((i) => i?.imageUrl).filter((u): u is string => !!u)
    : r.illustrationImageUrl
      ? [r.illustrationImageUrl]
      : [];
  const gallery = allIllustrations.filter((u) => !VIDEO_RE.test(u));
  const videos: CultsVideo[] = [
    ...allIllustrations
      .filter((u) => VIDEO_RE.test(u))
      .map((url) => ({ url, poster: "" })),
    ...(Array.isArray(r.videos)
      ? r.videos
          .map((v) => ({ url: v?.url ?? "", poster: v?.imageUrl ?? "" }))
          .filter((v) => !!v.url)
      : []),
  ].filter((v, i, arr) => arr.findIndex((x) => x.url === v.url) === i);

  return {
    slug: r.slug ?? "",
    name: r.name ?? "Untitled",
    description: (r.description ?? "").trim().replace(/\*\*/g, ""),
    url: r.url ?? "",
    publishedAt: r.publishedAt ?? "",
    thumbnail: r.illustrationImageUrl ?? gallery[0] ?? "",
    gallery,
    videos,
    tags,
    priceCents: r.price?.cents ?? 0,
    priceFormatted: r.price?.formatted ?? (r.price?.cents === 0 ? "Free" : ""),
    likesCount: r.likesCount ?? 0,
    downloadsCount: r.downloadsCount ?? 0,
  };
}


async function runQuery<T>(
  query: string,
  variables?: Record<string, unknown>,
): Promise<{ data: T | null; error: string | null }> {
  const creds = await loadCreds();
  if (!creds) {
    return { data: null, error: "Cults3D credentials not configured" };
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    const res = await fetch(GRAPHQL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "Siri3DCAD-Studio/1.0 (+https://siri-3d-cad-studio.lovable.app)",
        Authorization: authHeader(creds.user, creds.pass),
      },
      body: JSON.stringify({ query, variables: variables ?? {} }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      if (res.status === 401) {
        return {
          data: null,
          error:
            "Cults3D rejected the credentials (401). Update the username / API key in Admin → Settings.",
        };
      }
      return { data: null, error: `Cults3D HTTP ${res.status}` };
    }
    const json = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
    if (json.errors?.length) {
      return { data: null, error: json.errors.map((e) => e.message).join("; ") };
    }
    return { data: json.data ?? null, error: null };
  } catch (err) {
    console.error("Cults3D fetch failed", err);
    return { data: null, error: "Cults3D unreachable" };
  }
}

const LIST_FIELDS = `
  slug
  name
  description
  url
  publishedAt
  illustrationImageUrl
  illustrations { imageUrl }
  likesCount
  downloadsCount
  tags
  price { cents formatted }
  videos { url imageUrl }
`;

const DETAIL_FIELDS = `
  slug
  name
  description
  url
  publishedAt
  illustrationImageUrl
  illustrations { imageUrl }
  videos { url imageUrl }
  likesCount
  downloadsCount
  tags
  price { cents formatted }
`;


export const getCultsModels = createServerFn({ method: "GET" })
  .inputValidator(
    z.object({ count: z.number().min(1).max(100).default(50) }).optional(),
  )
  .handler(async ({ data }) => {
    const count = data?.count ?? 50;
    const creds = await loadCreds();
    if (!creds) return { models: [] as CultsModel[], error: "not_configured" as const };
    const query = `query ListCreations($nick: String!, $limit: Int!) {
      user(nick: $nick) {
        creations(limit: $limit) {
          ${LIST_FIELDS}
        }
      }
    }`;
    const res = await runQuery<{ user: { creations: RawCreation[] } | null }>(query, {
      nick: creds.user,
      limit: count,
    });
    if (res.error || !res.data?.user) {
      return { models: [] as CultsModel[], error: res.error ?? "no_user" };
    }
    const models = (res.data.user.creations ?? []).map(normalize).filter((m) => m.slug);
    return { models, error: null as string | null };
  });

export const getCultsModelBySlug = createServerFn({ method: "GET" })
  .inputValidator(z.object({ slug: z.string().min(1).max(255).regex(/^[a-zA-Z0-9_-]+$/) }))
  .handler(async ({ data }) => {
    const query = `query GetCreation($slug: String!) {
      creation(slug: $slug) {
        ${DETAIL_FIELDS}
      }
    }`;
    const res = await runQuery<{ creation: RawCreation | null }>(query, { slug: data.slug });
    if (res.error || !res.data?.creation) {
      return { model: null, error: res.error ?? "not_found" };
    }
    return { model: normalize(res.data.creation), error: null as string | null };
  });

// Admin-only: read/write studio settings
export const getStudioSettings = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const { data: roles } = await supabase
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .eq("role", "admin")
      .maybeSingle();
    if (!roles) throw new Error("Forbidden: admin only");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin
      .from("studio_settings")
      .select("cults_username, cults_api_key, updated_at")
      .eq("id", "singleton")
      .maybeSingle();
    if (error) throw new Error(error.message);
    return {
      username: data?.cults_username ?? "",
      hasApiKey: !!data?.cults_api_key,
      updatedAt: data?.updated_at ?? null,
    };
  });

export const updateStudioSettings = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    z.object({
      username: z.string().trim().min(1).max(120),
      apiKey: z.string().trim().min(1).max(512),
    }),
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { data: roles } = await supabase
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .eq("role", "admin")
      .maybeSingle();
    if (!roles) throw new Error("Forbidden: admin only");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin
      .from("studio_settings")
      .upsert({
        id: "singleton",
        cults_username: data.username,
        cults_api_key: data.apiKey,
        updated_at: new Date().toISOString(),
      });
    if (error) throw new Error(error.message);
    return { ok: true };
  });

export const testCultsConnection = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const { data: roles } = await supabase
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .eq("role", "admin")
      .maybeSingle();
    if (!roles) throw new Error("Forbidden: admin only");
    const res = await runQuery<{ user: { nick: string } | null }>(
      `query TestConn($nick: String!) { user(nick: $nick) { nick } }`,
      { nick: (await loadCreds())?.user ?? "" },
    );
    if (res.error) return { ok: false, error: res.error };
    if (!res.data?.user) return { ok: false, error: "User not found on Cults3D" };
    return { ok: true, nick: res.data.user.nick };
  });
