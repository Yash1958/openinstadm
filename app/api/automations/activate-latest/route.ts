import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  activateLatestReelCampaign,
  getTelegramQueue,
  isValidBearerSecret,
  markTelegramQueueSynced,
  upsertTelegramQueueItem,
} from "@/lib/server/telegram-activate";

const NO_STORE = { "Cache-Control": "no-store, must-revalidate" };

const productLinkSchema = z.object({
  label: z.string().min(1).max(20),
  url: z.string().url(),
  productTitle: z.string().max(120).optional(),
});

const queueUpsertSchema = z.object({
  instagramAccountId: z.string().min(1).optional(),
  reelId: z.string().min(1).max(32),
  subtitle: z.string().max(120).optional(),
  campaignName: z.string().min(1).max(100).optional(),
  captionHashtags: z.array(z.string().min(1).max(64)).max(15).optional(),
  items: z.array(productLinkSchema).min(1).max(2),
  forceReset: z.boolean().optional(),
});

const activateSchema = z.object({
  instagramAccountId: z.string().min(1).optional(),
  reelId: z.string().min(1).max(32).optional(),
  campaignName: z.string().min(1).max(100).optional(),
  subtitle: z.string().max(120).optional(),
  captionHashtags: z.array(z.string().min(1).max(64)).max(15).optional(),
  items: z.array(productLinkSchema).min(1).max(2).optional(),
});

const markSyncedSchema = z.object({
  instagramAccountId: z.string().min(1).optional(),
  reelIds: z.array(z.string().min(1).max(32)).min(1).max(50),
});

function unauthorized() {
  return NextResponse.json(
    { success: false, error: "Unauthorized" },
    { status: 401, headers: NO_STORE }
  );
}

function resolveAccountId(explicit?: string | null): string | null {
  const id = explicit?.trim() || process.env.TELEGRAM_INSTAGRAM_ACCOUNT_ID?.trim();
  return id || null;
}

function isAuthorized(request: NextRequest): boolean {
  const auth = request.headers.get("authorization");
  return (
    isValidBearerSecret(auth, process.env.OPENINSTADM_API_TOKEN) ||
    isValidBearerSecret(auth, process.env.CRON_SECRET)
  );
}

/**
 * GET /api/automations/activate-latest
 * Lists queued & activated reels for the target Instagram account.
 * Supports `?unsynced=true` for syncing Vercel-activated reels back to local logs.
 */
export async function GET(request: NextRequest) {
  if (!isAuthorized(request)) return unauthorized();

  const accountId = resolveAccountId(
    request.nextUrl.searchParams.get("instagramAccountId")
  );
  if (!accountId) {
    return NextResponse.json(
      { success: false, error: "Missing instagramAccountId" },
      { status: 400, headers: NO_STORE }
    );
  }

  const queue = await getTelegramQueue(accountId);
  const unsyncedOnly =
    request.nextUrl.searchParams.get("unsynced") === "true";
  const data = unsyncedOnly
    ? queue.filter((e) => e.status === "activated" && !e.syncedLocally)
    : queue;

  return NextResponse.json({ success: true, data }, { headers: NO_STORE });
}

/**
 * PUT /api/automations/activate-latest
 * Registers or updates a reel's product links & metadata in the queue before
 * the owner posts it from their phone (called by send_telegram.py).
 */
export async function PUT(request: NextRequest) {
  if (!isAuthorized(request)) return unauthorized();

  const body = await request.json().catch(() => null);
  const parsed = queueUpsertSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        success: false,
        error: "Invalid input",
        details: parsed.error.flatten(),
      },
      { status: 400, headers: NO_STORE }
    );
  }

  const accountId = resolveAccountId(parsed.data.instagramAccountId);
  if (!accountId) {
    return NextResponse.json(
      { success: false, error: "Missing instagramAccountId" },
      { status: 400, headers: NO_STORE }
    );
  }

  try {
    const entry = await upsertTelegramQueueItem({
      instagramAccountId: accountId,
      reelId: parsed.data.reelId,
      subtitle: parsed.data.subtitle,
      campaignName: parsed.data.campaignName,
      captionHashtags: parsed.data.captionHashtags,
      items: parsed.data.items,
      forceReset: parsed.data.forceReset,
    });
    return NextResponse.json({ success: true, data: entry }, { headers: NO_STORE });
  } catch (err) {
    console.error("[activate-latest PUT] Error:", err);
    return NextResponse.json(
      {
        success: false,
        error: err instanceof Error ? err.message : "Failed to queue reel",
      },
      { status: 500, headers: NO_STORE }
    );
  }
}

/**
 * POST /api/automations/activate-latest
 * Directly fetches the account's latest unused Instagram Reel and creates +
 * activates the locked 3-step Follow-Gate campaign LIVE.
 */
export async function POST(request: NextRequest) {
  if (!isAuthorized(request)) return unauthorized();

  const body = await request.json().catch(() => ({}));
  const parsed = activateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        success: false,
        error: "Invalid input",
        details: parsed.error.flatten(),
      },
      { status: 400, headers: NO_STORE }
    );
  }

  const accountId = resolveAccountId(parsed.data.instagramAccountId);
  if (!accountId) {
    return NextResponse.json(
      { success: false, error: "Missing instagramAccountId" },
      { status: 400, headers: NO_STORE }
    );
  }

  try {
    const result = await activateLatestReelCampaign({
      instagramAccountId: accountId,
      reelId: parsed.data.reelId ?? null,
      ...(parsed.data.items
        ? {
            override: {
              campaignName: parsed.data.campaignName,
              subtitle: parsed.data.subtitle,
              captionHashtags: parsed.data.captionHashtags,
              items: parsed.data.items,
            },
          }
        : {}),
    });

    const httpStatus =
      result.status === "activated"
        ? 201
        : result.status === "already_activated"
          ? 200
          : result.status === "no_unused_reel"
            ? 409
            : 404;

    return NextResponse.json(
      {
        success:
          result.status === "activated" ||
          result.status === "already_activated",
        data: result,
      },
      { status: httpStatus, headers: NO_STORE }
    );
  } catch (err) {
    console.error("[activate-latest POST] Error:", err);
    return NextResponse.json(
      {
        success: false,
        error:
          err instanceof Error ? err.message : "Failed to activate campaign",
      },
      { status: 500, headers: NO_STORE }
    );
  }
}

/**
 * PATCH /api/automations/activate-latest
 * Marks activated queue items as synced locally once written to local logs.
 */
export async function PATCH(request: NextRequest) {
  if (!isAuthorized(request)) return unauthorized();

  const body = await request.json().catch(() => null);
  const parsed = markSyncedSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        success: false,
        error: "Invalid input",
        details: parsed.error.flatten(),
      },
      { status: 400, headers: NO_STORE }
    );
  }

  const accountId = resolveAccountId(parsed.data.instagramAccountId);
  if (!accountId) {
    return NextResponse.json(
      { success: false, error: "Missing instagramAccountId" },
      { status: 400, headers: NO_STORE }
    );
  }

  try {
    const updated = await markTelegramQueueSynced(
      accountId,
      parsed.data.reelIds
    );
    return NextResponse.json(
      { success: true, data: { updated } },
      { headers: NO_STORE }
    );
  } catch (err) {
    console.error("[activate-latest PATCH] Error:", err);
    return NextResponse.json(
      {
        success: false,
        error: err instanceof Error ? err.message : "Failed to mark synced",
      },
      { status: 500, headers: NO_STORE }
    );
  }
}
