import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockPrisma = vi.hoisted(() => ({
  instagramAccount: {
    findUnique: vi.fn(),
  },
  automation: {
    findMany: vi.fn(),
    create: vi.fn(),
  },
  apiSnapshot: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
}));

const mockGetUserMedia = vi.hoisted(() => vi.fn());
const mockDecryptToken = vi.hoisted(() => vi.fn((t: string) => `dec:${t}`));
const mockInvalidateCampaignsCache = vi.hoisted(() => vi.fn());
const mockInvalidateWorkspaceStats = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/meta/client", () => ({ getUserMedia: mockGetUserMedia }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: mockDecryptToken }));
vi.mock("@/lib/server/automations", () => ({
  invalidateCampaignsCache: mockInvalidateCampaignsCache,
}));
vi.mock("@/lib/server/stats", () => ({
  invalidateWorkspaceStats: mockInvalidateWorkspaceStats,
}));

import {
  activateLatestReelCampaign,
  isValidBearerSecret,
  isValidTelegramSecret,
  LOCKED_KEYWORDS,
  LOCKED_MAIN_DM_MESSAGE,
  LOCKED_PUBLIC_REPLIES,
  parseTelegramCommand,
  pickUnusedReel,
  type TelegramQueuedReel,
} from "@/lib/server/telegram-activate";
import { POST as telegramWebhookPOST } from "@/app/api/telegram/webhook/route";

describe("telegram-activate helpers", () => {
  it("parses done/live/status commands cleanly", () => {
    expect(parseTelegramCommand("done")).toEqual({ type: "activate", reelId: null });
    expect(parseTelegramCommand("P005 done")).toEqual({
      type: "activate",
      reelId: "P005",
    });
    expect(parseTelegramCommand("done p6")).toEqual({
      type: "activate",
      reelId: "P006",
    });
    expect(parseTelegramCommand("P007 live")).toEqual({
      type: "activate",
      reelId: "P007",
    });
    expect(parseTelegramCommand("/status")).toEqual({ type: "status" });
    expect(parseTelegramCommand("hello world")).toEqual({ type: "ignore" });
  });

  it("validates bearer and webhook secrets in constant time", () => {
    expect(isValidBearerSecret("Bearer secret123", "secret123")).toBe(true);
    expect(isValidBearerSecret("Bearer wrong", "secret123")).toBe(false);
    expect(isValidBearerSecret(null, "secret123")).toBe(false);
    expect(isValidBearerSecret("Bearer ", "")).toBe(false);

    expect(isValidTelegramSecret("hook-secret", "hook-secret")).toBe(true);
    expect(isValidTelegramSecret("other", "hook-secret")).toBe(false);
  });

  it("picks only unused reels and prefers hashtag match when multiple exist", () => {
    const media = [
      {
        id: "old-used",
        media_type: "VIDEO",
        media_product_type: "REELS",
        timestamp: "2026-12-06T01:00:00Z",
        caption: "#winteroutfit #fleecejacket",
        permalink: "https://www.instagram.com/reel/OLD/",
      },
      {
        id: "unused-1",
        media_type: "VIDEO",
        media_product_type: "REELS",
        timestamp: "2026-12-06T02:00:00Z",
        caption: "Comment for the link #winteroutfit #fleecejacket",
        permalink: "https://www.instagram.com/reel/P005/",
      },
      {
        id: "unused-2",
        media_type: "VIDEO",
        media_product_type: "REELS",
        timestamp: "2026-12-06T03:00:00Z",
        caption: "Comment for the link #kurtaset #festiveoutfit",
        permalink: "https://www.instagram.com/reel/P006/",
      },
    ];

    expect(
      pickUnusedReel(media, new Set(["old-used"]), ["fleecejacket", "winteroutfit"])?.id
    ).toBe("unused-1");

    expect(
      pickUnusedReel(media, new Set(["old-used", "unused-1", "unused-2"]))
    ).toBeNull();
  });
});

describe("activateLatestReelCampaign", () => {
  const account = {
    id: "cmwr157ps000407jpvgzgng6d",
    workspaceId: "ws-1",
    instagramId: "17841400001",
    username: "mmyra.finds",
    accessToken: "enc-token",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("NEXTAUTH_URL", "https://openinstadm-swart.vercel.app");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("creates a LIVE 3-step Follow-Gate campaign with 2s offset on 2-product links", async () => {
    const queued: TelegramQueuedReel[] = [
      {
        reelId: "P005",
        campaignName: "P005 — Beige Fleece Jacket + Light Blue Mom Jeans",
        captionHashtags: ["winteroutfit", "fleecejacket"],
        items: [
          {
            label: "Shop Fleece Jacket",
            url: "https://www.amazon.in/dp/B0CN3HST11?tag=mmyrafinds21-21",
          },
          {
            label: "Shop Mom Jeans",
            url: "https://www.amazon.in/dp/B0BP7FRH3R?tag=mmyrafinds21-21",
          },
        ],
        queuedAt: "2026-12-06T05:00:00Z",
        status: "pending",
      },
    ];

    mockPrisma.instagramAccount.findUnique.mockResolvedValue(account);
    mockPrisma.apiSnapshot.findUnique.mockResolvedValue({
      payload: queued,
      fetchedAt: new Date(),
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    mockPrisma.apiSnapshot.upsert.mockResolvedValue({});
    mockPrisma.automation.findMany.mockResolvedValue([{ postId: "used-1" }]);
    mockGetUserMedia.mockResolvedValue([
      {
        id: "used-1",
        media_type: "VIDEO",
        media_product_type: "REELS",
        timestamp: "2026-12-05T10:00:00Z",
        permalink: "https://www.instagram.com/reel/OLD/",
      },
      {
        id: "new-reel-p005",
        media_type: "VIDEO",
        media_product_type: "REELS",
        timestamp: "2026-12-06T06:00:00Z",
        caption: "Comment for the link #winteroutfit #fleecejacket",
        permalink: "https://www.instagram.com/reel/NEWP005/",
      },
    ]);
    mockPrisma.automation.create.mockResolvedValue({
      id: "camp-p005",
      trackedLinks: [],
    });

    const res = await activateLatestReelCampaign({
      instagramAccountId: account.id,
      reelId: "P005",
    });

    expect(res.status).toBe("activated");
    if (res.status === "activated") {
      expect(res.campaignId).toBe("camp-p005");
      expect(res.campaignUrl).toBe(
        "https://openinstadm-swart.vercel.app/campaigns/camp-p005"
      );
      expect(res.postUrl).toBe("https://www.instagram.com/reel/NEWP005/");
    }

    const createArg = mockPrisma.automation.create.mock.calls[0][0].data;
    expect(createArg.isActive).toBe(true);
    expect(createArg.wholeWordMatch).toBe(true);
    expect(createArg.keywords).toEqual([...LOCKED_KEYWORDS]);
    expect(createArg.publicReplyEnabled).toBe(true);
    expect(createArg.publicReplyMessages).toEqual([...LOCKED_PUBLIC_REPLIES]);
    expect(createArg.openingDmEnabled).toBe(true);
    expect(createArg.requireFollow).toBe(true);
    expect(createArg.followPromptMessage).toContain("@mmyra.finds");
    expect(createArg.dmMessage).toBe(LOCKED_MAIN_DM_MESSAGE);
    expect(createArg.dmMessage.toLowerCase()).not.toContain("affiliate");
    expect(createArg.dmMessage.toLowerCase()).not.toContain("commission");
    expect(createArg.linkButtonLabel).toBe("Shop Fleece Jacket");

    const links = createArg.trackedLinks.create;
    expect(links).toHaveLength(2);
    expect(links[0].label).toBe("Primary campaign link");
    expect(links[1].label).toBe("Shop Mom Jeans");
    expect(links[1].createdAt.getTime() - links[0].createdAt.getTime()).toBe(2000);
    expect(mockInvalidateWorkspaceStats).toHaveBeenCalledWith("ws-1");
    expect(mockInvalidateCampaignsCache).toHaveBeenCalledWith("ws-1");
  });

  it("never attaches to an older reel when no unused reel exists", async () => {
    const queued: TelegramQueuedReel[] = [
      {
        reelId: "P005",
        campaignName: "P005 — Winter Outfit",
        items: [
          {
            label: "Shop Jacket",
            url: "https://www.amazon.in/dp/B0CN3HST11?tag=mmyrafinds21-21",
          },
        ],
        queuedAt: "2026-12-06T05:00:00Z",
        status: "pending",
      },
    ];

    mockPrisma.instagramAccount.findUnique.mockResolvedValue(account);
    mockPrisma.apiSnapshot.findUnique.mockResolvedValue({
      payload: queued,
      fetchedAt: new Date(),
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    mockPrisma.automation.findMany.mockResolvedValue([{ postId: "used-1" }]);
    mockGetUserMedia.mockResolvedValue([
      {
        id: "used-1",
        media_type: "VIDEO",
        media_product_type: "REELS",
        timestamp: "2026-12-05T10:00:00Z",
        permalink: "https://www.instagram.com/reel/OLD/",
      },
    ]);

    const res = await activateLatestReelCampaign({
      instagramAccountId: account.id,
      reelId: "P005",
    });

    expect(res.status).toBe("no_unused_reel");
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("is idempotent when a reel was already activated", async () => {
    const queued: TelegramQueuedReel[] = [
      {
        reelId: "P005",
        campaignName: "P005",
        items: [{ label: "Shop Jacket", url: "https://www.amazon.in/dp/B0CN3HST11" }],
        queuedAt: "2026-12-06T05:00:00Z",
        status: "activated",
        campaignId: "camp-existing",
        campaignUrl: "https://openinstadm-swart.vercel.app/campaigns/camp-existing",
        postId: "post-1",
        postUrl: "https://www.instagram.com/reel/ABC/",
      },
    ];

    mockPrisma.instagramAccount.findUnique.mockResolvedValue(account);
    mockPrisma.apiSnapshot.findUnique.mockResolvedValue({
      payload: queued,
      fetchedAt: new Date(),
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    const res = await activateLatestReelCampaign({
      instagramAccountId: account.id,
      reelId: "P005",
    });

    expect(res.status).toBe("already_activated");
    expect(mockGetUserMedia).not.toHaveBeenCalled();
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });
});

describe("POST /api/telegram/webhook", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("TELEGRAM_WEBHOOK_SECRET", "super-secret");
    vi.stubEnv("TELEGRAM_CHAT_ID", "12345");
    vi.stubEnv("TELEGRAM_INSTAGRAM_ACCOUNT_ID", "cmwr157ps000407jpvgzgng6d");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "bot-token");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("rejects unauthorized secret header with 401", async () => {
    const req = new NextRequest("https://openinstadm-swart.vercel.app/api/telegram/webhook", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": "wrong" },
      body: JSON.stringify({ message: { chat: { id: 12345 }, text: "done" } }),
    });
    const res = await telegramWebhookPOST(req);
    expect(res.status).toBe(401);
  });

  it("ignores messages from non-owner chats", async () => {
    const req = new NextRequest("https://openinstadm-swart.vercel.app/api/telegram/webhook", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": "super-secret" },
      body: JSON.stringify({ message: { chat: { id: 99999 }, text: "done" } }),
    });
    const res = await telegramWebhookPOST(req);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ignored: true });
    expect(mockPrisma.instagramAccount.findUnique).not.toHaveBeenCalled();
  });
});
