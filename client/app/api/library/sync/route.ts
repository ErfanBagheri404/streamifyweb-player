import { NextRequest, NextResponse } from "next/server";
import { requireStreamifyRequest } from "../../_lib/request-guard";
import { getSupabaseServerClient } from "../../../lib/supabase/server";

async function getAuthenticatedSupabase(request: NextRequest) {
  const blockedResponse = requireStreamifyRequest(request);
  if (blockedResponse) {
    return { response: blockedResponse, supabase: null };
  }

  try {
    const supabase = await getSupabaseServerClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return {
        response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
        supabase: null,
      };
    }

    return { response: null, supabase };
  } catch (error) {
    return {
      response: NextResponse.json(
        {
          error: error instanceof Error ? error.message : "Library sync failed",
        },
        { status: 500 },
      ),
      supabase: null,
    };
  }
}

function syncErrorResponse(error: unknown) {
  const message =
    error && typeof error === "object" && "message" in error
      ? String((error as { message?: unknown }).message ?? "")
      : "";
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  if (
    code === "PGRST202" ||
    code === "42883" ||
    (/sync_(push|pull)/i.test(message) && /could not find|does not exist/i.test(message))
  ) {
    return NextResponse.json(
      {
        error: "Library sync migration is not deployed on this server.",
        code: "LIBRARY_SYNC_MIGRATION_REQUIRED",
      },
      { status: 503 },
    );
  }
  return NextResponse.json(
    { error: message || "Library sync failed" },
    { status: 500 },
  );
}

export async function GET(request: NextRequest) {
  const { response, supabase } = await getAuthenticatedSupabase(request);
  if (response || !supabase) return response as NextResponse;

  const cursor = request.nextUrl.searchParams.get("cursor") ?? "0";
  if (!/^\d+$/.test(cursor)) {
    return NextResponse.json({ error: "Invalid cursor" }, { status: 400 });
  }

  const { data, error } = await supabase.rpc("sync_pull", {
    p_cursor: cursor,
  });
  if (error) return syncErrorResponse(error);
  return NextResponse.json(data, {
    headers: { "cache-control": "no-store" },
  });
}

export async function POST(request: NextRequest) {
  const { response, supabase } = await getAuthenticatedSupabase(request);
  if (response || !supabase) return response as NextResponse;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (body?.op !== "push" || !Array.isArray(body.mutations)) {
    return NextResponse.json(
      {
        error:
          "Legacy snapshot sync is disabled because it deletes and reinserts library rows. Update the app to operation sync.",
        code: "LIBRARY_SYNC_CLIENT_UPGRADE_REQUIRED",
      },
      { status: 426 },
    );
  }

  const deviceId =
    typeof body.deviceId === "string" ? body.deviceId.trim().slice(0, 191) : "";
  const mutations = body.mutations;
  if (!deviceId || mutations.length === 0 || mutations.length > 200) {
    return NextResponse.json(
      { error: "Invalid deviceId or mutation batch size" },
      { status: 400 },
    );
  }

  const { data, error } = await supabase.rpc("sync_push", {
    p_device_id: deviceId,
    p_mutations: mutations,
  });
  if (error) return syncErrorResponse(error);
  return NextResponse.json(data);
}
