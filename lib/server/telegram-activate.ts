import { timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/db/client";
import { getUserMedia, type InstagramMedia } from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import { generateReportShareSlug } from "@/lib/reports/share";
import { getApiSnapshot, setApiSnapshot } from "@/lib/server/api-snapshots";
import { invalidateCampaignsCache } from "@/lib/server/automations";
import { invalidateWorkspaceStats } from "@/lib/server/stats";
import { generateTrackedLinkSlug } from "@/lib/tracking/server";

export const LOCKED_KEYWORDS = ["LINK", "lnk", "links"] as const;

export const LOCKED_PUBLIC_REPLIES = [
  "Sent! Check your DMs 💌",
  "Just DM'd you the link! ✨",
  "Check your inbox — sent the link!",
  "Link bhej diya DM mein! ✨",
] as const;

export const LOCKED_OPENING_DM_MESSAGE =
  "Hey {username}! 👋 Thanks for stopping by. Tap below and I'll send you the outfit link ✨";
export const LOCKED_OPENING_DM_BUTTON = "Send me the link";
export const LOCKED_FOLLOW_BUTTON = "I'm following ✅";
export const LOCKED_MAIN_DM_MESSAGE =
  "Hi {username}! Glad you commented 🙌 Here's the link ⬇️\n{link}";

const QUEUE_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const QUEUE_SOURCE = "telegram:queue";
const MAX_QUEUE_ENTRIES = 100;

export interface QueuedProductLink {
  label: string;
  url: string;
  productTitle?: string;
}

export interface TelegramQueuedReel {
  reelId: string;
  subtitle?: string;
  campaignName: string;
  captionHashtags?: string[];
  items: QueuedProductLink[];
  queuedAt: string;
  status: "pending" | "activated";
  activatedAt?: string;
  postId?: string;
  postUrl?: string;
  campaignId?: string;
  campaignUrl?: string;
  syncedLocally?: boolean;
}

export type ParsedTelegramCommand =
  | { type: "activate"; reelId: string | null }
  | { type: "status" }
  | { type: "ignore" };

export type ActivateLatestResult =
  | {
      status: "activated";
      reelId: string;
      campaignId: string;
      campaignUrl: string;
      postId: string;
      postUrl: string | null;
      accountUsername: string;
      trackedLinks: { label: string; destinationUrl: string }[];
    }
  | {
      status: "already_activated";
      reelId: string;
      campaignId: string;
      campaignUrl: string;
      postId: string;
      postUrl: string | null;
      accountUsername: string;
    }
  | {
      status: "no_unused_reel";
      reelId: string;
      accountUsername: string;
      checkedMediaCount: number;
    }
  | {
      status: "not_queued";
      reelId: string | null;
      message: string;
    };

export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function isValidBearerSecret(
  authHeader: string | null,
  expectedSecret: string | undefined
): boolean {
  const secret = expectedSecret?.trim();
  if (!secret || !authHeader) return false;
  return constantTimeEqual(authHeader, `Bearer ${secret}`);
}

export function isValidTelegramSecret(
  headerValue: string | null,
  expectedSecret: string | undefined
): boolean {
  const secret = expectedSecret?.trim();
  if (!secret || !headerValue) return false;
  return constantTimeEqual(headerValue, secret);
}

export function normalizeReelId(raw: string): string {
  const match = raw.trim().match(/^p\s*0*(\d+)$/i);
  if (match) {
    return `P${String(Number.parseInt(match[1], 10)).padStart(3, "0")}`;
  }
  return raw.trim().toUpperCase();
}

export function parseTelegramCommand(text: string): ParsedTelegramCommand {
  const cleaned = text.trim();
  if (!cleaned) return { type: "ignore" };

  if (/^\/?(?:status|queue)\b/i.test(cleaned)) {
    return { type: "status" };
  }

  const patterns = [
    /\b(?:done|posted|live)\s*[-:#]?\s*(p\s*0*\d+)\b/i,
    /\b(p\s*0*\d+)\s*[-:#]?\s*(?:done|posted|live)\b/i,
  ];
  for (const pat of patterns) {
    const m = cleaned.match(pat);
    if (m?.[1]) {
      return { type: "activate", reelId: normalizeReelId(m[1]) };
    }
  }

  if (/^\s*(?:done|posted|uploaded|live)[!.\s]*$/i.test(cleaned)) {
    return { type: "activate", reelId: null };
  }

  return { type: "ignore" };
}

export function queueSnapshotKey(instagramAccountId: string): string {
  return `${QUEUE_SOURCE}:${instagramAccountId}`;
}

export function getAppBaseUrl(): string {
  return (
    process.env.NEXTAUTH_URL ||
    "https://openinstadm-swart.vercel.app"
  ).replace(/\/$/, "");
}

export async function getTelegramQueue(
  instagramAccountId: string
): Promise<TelegramQueuedReel[]> {
  const snap = await getApiSnapshot<TelegramQueuedReel[]>(
    queueSnapshotKey(instagramAccountId)
  );
  return Array.isArray(snap?.data) ? snap.data : [];
}

async function saveTelegramQueue(
  workspaceId: string,
  instagramAccountId: string,
  entries: TelegramQueuedReel[]
): Promise<void> {
  const trimmed = entries.slice(-MAX_QUEUE_ENTRIES);
  await setApiSnapshot(
    {
      workspaceId,
      instagramAccountId,
      key: queueSnapshotKey(instagramAccountId),
      source: QUEUE_SOURCE,
    },
    trimmed,
    QUEUE_TTL_MS
  );
}

export async function upsertTelegramQueueItem(params: {
  instagramAccountId: string;
  reelId: string;
  subtitle?: string;
  campaignName?: string;
  captionHashtags?: string[];
  items: QueuedProductLink[];
  forceReset?: boolean;
}): Promise<TelegramQueuedReel> {
  const account = await prisma.instagramAccount.findUnique({
    where: { id: params.instagramAccountId },
    select: { id: true, workspaceId: true },
  });
  if (!account) {
    throw new Error(`Instagram account not found: ${params.instagramAccountId}`);
  }

  const reelId = normalizeReelId(params.reelId);
  const sanitizedItems = params.items.slice(0, 2).map((item, idx) => ({
    label:
      item.label.trim().slice(0, 20) || (idx === 0 ? "Shop Look" : "Shop Item 2"),
    url: item.url.trim(),
    ...(item.productTitle?.trim()
      ? { productTitle: item.productTitle.trim().slice(0, 120) }
      : {}),
  }));

  const existingQueue = await getTelegramQueue(account.id);
  const idx = existingQueue.findIndex(
    (entry) => normalizeReelId(entry.reelId) === reelId
  );
  const previous = idx >= 0 ? existingQueue[idx] : null;
  const keepActivated = previous?.status === "activated" && !params.forceReset;

  const campaignName = (
    params.campaignName?.trim() ||
    `${reelId} — ${params.subtitle?.trim() || sanitizedItems[0]?.label || "Outfit"}`
  ).slice(0, 100);

  const nextEntry: TelegramQueuedReel = {
    reelId,
    ...(params.subtitle?.trim() ? { subtitle: params.subtitle.trim() } : {}),
    campaignName,
    ...(params.captionHashtags?.length
      ? {
          captionHashtags: params.captionHashtags
            .map((h) => h.trim().toLowerCase().replace(/^#/, ""))
            .filter(Boolean),
        }
      : {}),
    items: sanitizedItems,
    queuedAt: previous?.queuedAt ?? new Date().toISOString(),
    status: keepActivated ? "activated" : "pending",
    ...(keepActivated
      ? {
          activatedAt: previous.activatedAt,
          postId: previous.postId,
          postUrl: previous.postUrl,
          campaignId: previous.campaignId,
          campaignUrl: previous.campaignUrl,
          syncedLocally: previous.syncedLocally,
        }
      : {}),
  };

  const nextQueue = [...existingQueue];
  if (idx >= 0) nextQueue[idx] = nextEntry;
  else nextQueue.push(nextEntry);

  await saveTelegramQueue(account.workspaceId, account.id, nextQueue);
  return nextEntry;
}

export async function markTelegramQueueSynced(
  instagramAccountId: string,
  reelIds: string[]
): Promise<number> {
  const account = await prisma.instagramAccount.findUnique({
    where: { id: instagramAccountId },
    select: { id: true, workspaceId: true },
  });
  if (!account) {
    throw new Error(`Instagram account not found: ${instagramAccountId}`);
  }

  const targets = new Set(reelIds.map(normalizeReelId));
  const queue = await getTelegramQueue(account.id);
  let updated = 0;

  const nextQueue = queue.map((entry) => {
    if (targets.has(normalizeReelId(entry.reelId)) && !entry.syncedLocally) {
      updated += 1;
      return { ...entry, syncedLocally: true };
    }
    return entry;
  });

  if (updated > 0) {
    await saveTelegramQueue(account.workspaceId, account.id, nextQueue);
  }
  return updated;
}

export function isReelMedia(media: InstagramMedia): boolean {
  return (
    media.media_product_type === "REELS" || media.media_type === "VIDEO"
  );
}

export function pickUnusedReel(
  media: InstagramMedia[],
  usedPostIds: Set<string>,
  captionHashtags?: string[]
): InstagramMedia | null {
  const unused = media
    .filter((m) => isReelMedia(m) && !usedPostIds.has(m.id))
    .sort(
      (a, b) =>
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );

  if (unused.length === 0) return null;
  if (unused.length === 1 || !captionHashtags?.length) return unused[0];

  const normalizedTags = captionHashtags
    .map((t) => t.trim().toLowerCase().replace(/^#/, ""))
    .filter(Boolean);
  if (normalizedTags.length === 0) return unused[0];

  let best = unused[0];
  let bestScore = -1;
  for (const reel of unused) {
    const caption = (reel.caption ?? "").toLowerCase();
    const score = normalizedTags.reduce(
      (acc, tag) => acc + (caption.includes(`#${tag}`) || caption.includes(tag) ? 1 : 0),
      0
    );
    if (score > bestScore) {
      bestScore = score;
      best = reel;
    }
  }
  return best;
}

export async function activateLatestReelCampaign(params: {
  instagramAccountId: string;
  reelId?: string | null;
  override?: {
    campaignName?: string;
    subtitle?: string;
    captionHashtags?: string[];
    items: QueuedProductLink[];
  };
}): Promise<ActivateLatestResult> {
  const account = await prisma.instagramAccount.findUnique({
    where: { id: params.instagramAccountId },
  });
  if (!account) {
    throw new Error(`Instagram account not found: ${params.instagramAccountId}`);
  }
  if (!account.accessToken) {
    throw new Error(`Instagram account @${account.username} has no access token`);
  }

  const queue = await getTelegramQueue(account.id);
  const requestedId = params.reelId ? normalizeReelId(params.reelId) : null;

  let entry: TelegramQueuedReel | undefined;
  if (params.override) {
    const rid = requestedId ?? `REEL-${Date.now()}`;
    entry = await upsertTelegramQueueItem({
      instagramAccountId: account.id,
      reelId: rid,
      subtitle: params.override.subtitle,
      campaignName: params.override.campaignName,
      captionHashtags: params.override.captionHashtags,
      items: params.override.items,
    });
  } else if (requestedId) {
    entry = queue.find((e) => normalizeReelId(e.reelId) === requestedId);
    if (!entry) {
      return {
        status: "not_queued",
        reelId: requestedId,
        message: `${requestedId} is not queued in OpenInstaDM yet. Drop it via send_telegram.py first (or pass items directly).`,
      };
    }
  } else {
    entry = queue.find((e) => e.status === "pending");
    if (!entry) {
      return {
        status: "not_queued",
        reelId: null,
        message: "No pending reel is queued in OpenInstaDM right now.",
      };
    }
  }

  if (
    entry.status === "activated" &&
    entry.campaignId &&
    entry.campaignUrl &&
    entry.postId
  ) {
    return {
      status: "already_activated",
      reelId: entry.reelId,
      campaignId: entry.campaignId,
      campaignUrl: entry.campaignUrl,
      postId: entry.postId,
      postUrl: entry.postUrl ?? null,
      accountUsername: account.username,
    };
  }

  if (!entry.items.length) {
    return {
      status: "not_queued",
      reelId: entry.reelId,
      message: `${entry.reelId} has no product links configured.`,
    };
  }

  const token = decryptToken(account.accessToken);
  const [recentMedia, existingAutomations] = await Promise.all([
    getUserMedia(token, 25),
    prisma.automation.findMany({
      where: {
        instagramAccountId: account.id,
        postId: { not: null },
      },
      select: { postId: true },
    }),
  ]);

  const usedPostIds = new Set(
    existingAutomations
      .map((a) => a.postId)
      .filter((id): id is string => Boolean(id))
  );

  const chosenReel = pickUnusedReel(
    recentMedia,
    usedPostIds,
    entry.captionHashtags
  );
  if (!chosenReel) {
    return {
      status: "no_unused_reel",
      reelId: entry.reelId,
      accountUsername: account.username,
      checkedMediaCount: recentMedia.length,
    };
  }

  const primaryItem = entry.items[0];
  const secondaryItem = entry.items[1];
  const baseTime = new Date();

  // Explicit 2-second createdAt offset guarantees Primary is always index 0
  // and Secondary is always index 1 under `orderBy: { createdAt: "asc" }`.
  const linkCreates: {
    workspaceId: string;
    slug: string;
    label: string;
    destinationUrl: string;
    productTitle?: string;
    createdAt: Date;
  }[] = [
    {
      workspaceId: account.workspaceId,
      slug: generateTrackedLinkSlug(),
      label: "Primary campaign link",
      destinationUrl: primaryItem.url,
      productTitle: primaryItem.productTitle ?? primaryItem.label,
      createdAt: baseTime,
    },
  ];

  if (secondaryItem) {
    linkCreates.push({
      workspaceId: account.workspaceId,
      slug: generateTrackedLinkSlug(),
      label: secondaryItem.label.trim().slice(0, 20) || "Open link",
      destinationUrl: secondaryItem.url,
      productTitle: secondaryItem.productTitle ?? secondaryItem.label,
      createdAt: new Date(baseTime.getTime() + 2000),
    });
  }

  const followPromptMessage = `Hey {username}! 👀 Follow @${account.username} so I can send you the product link ✨`;

  const automation = await prisma.automation.create({
    data: {
      name: entry.campaignName.slice(0, 100),
      postId: chosenReel.id,
      postUrl: chosenReel.permalink ?? null,
      pendingNextReel: false,
      matchAnyPost: false,
      keywords: [...LOCKED_KEYWORDS],
      matchAnyWord: false,
      dmTriggerEnabled: false,
      dmMessage: LOCKED_MAIN_DM_MESSAGE,
      openingDmEnabled: true,
      openingDmMessage: LOCKED_OPENING_DM_MESSAGE,
      openingDmButtonLabel: LOCKED_OPENING_DM_BUTTON,
      linkButtonLabel: primaryItem.label.trim().slice(0, 20) || "Shop Look",
      requireFollow: true,
      followPromptMessage,
      followPromptButtonLabel: LOCKED_FOLLOW_BUTTON,
      followUpEnabled: false,
      followUpMessage: null,
      followUpDelayMinutes: 0,
      publicReplyEnabled: true,
      publicReplyMessages: [...LOCKED_PUBLIC_REPLIES],
      publicReplyMessage: LOCKED_PUBLIC_REPLIES[0],
      isActive: true,
      wholeWordMatch: true,
      workspaceId: account.workspaceId,
      instagramAccountId: account.id,
      reportShareSlug: generateReportShareSlug(),
      trackedLinks: { create: linkCreates },
    },
    include: {
      trackedLinks: {
        orderBy: { createdAt: "asc" },
      },
    },
  });

  invalidateWorkspaceStats(account.workspaceId);
  invalidateCampaignsCache(account.workspaceId);

  const campaignUrl = `${getAppBaseUrl()}/campaigns/${automation.id}`;
  const activatedAt = new Date().toISOString();

  const freshQueue = await getTelegramQueue(account.id);
  const updatedQueue = freshQueue.map((item) =>
    normalizeReelId(item.reelId) === normalizeReelId(entry.reelId)
      ? {
          ...item,
          status: "activated" as const,
          activatedAt,
          postId: chosenReel.id,
          postUrl: chosenReel.permalink ?? undefined,
          campaignId: automation.id,
          campaignUrl,
          syncedLocally: false,
        }
      : item
  );
  await saveTelegramQueue(account.workspaceId, account.id, updatedQueue);

  return {
    status: "activated",
    reelId: entry.reelId,
    campaignId: automation.id,
    campaignUrl,
    postId: chosenReel.id,
    postUrl: chosenReel.permalink ?? null,
    accountUsername: account.username,
    trackedLinks: [
      {
        label: primaryItem.label.trim().slice(0, 20),
        destinationUrl: primaryItem.url,
      },
      ...(secondaryItem
        ? [
            {
              label: secondaryItem.label.trim().slice(0, 20),
              destinationUrl: secondaryItem.url,
            },
          ]
        : []),
    ],
  };
}

export async function sendTelegramReply(
  chatId: string,
  text: string
): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) {
    throw new Error("TELEGRAM_BOT_TOKEN is not configured");
  }
  const response = await fetch(
    `https://api.telegram.org/bot${token}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      }),
    }
  );
  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(
      `Telegram sendMessage HTTP ${response.status}: ${errText.slice(0, 200)}`
    );
  }
}
