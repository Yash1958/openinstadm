import { NextRequest, NextResponse } from "next/server";
import {
  activateLatestReelCampaign,
  getTelegramQueue,
  isValidTelegramSecret,
  parseTelegramCommand,
  sendTelegramReply,
} from "@/lib/server/telegram-activate";

const NO_STORE = { "Cache-Control": "no-store, must-revalidate" };

interface TelegramUpdate {
  update_id?: number;
  message?: {
    chat?: { id?: number | string };
    text?: string;
  };
}

/**
 * POST /api/telegram/webhook
 * Receives updates directly from Telegram's Bot API on Vercel so the owner can
 * post a Reel from their phone and reply "done" or "P005 done" without a
 * laptop, browser, or Hub window.
 */
export async function POST(request: NextRequest) {
  if (
    !isValidTelegramSecret(
      request.headers.get("x-telegram-bot-api-secret-token"),
      process.env.TELEGRAM_WEBHOOK_SECRET
    )
  ) {
    return NextResponse.json(
      { ok: false, error: "Unauthorized" },
      { status: 401, headers: NO_STORE }
    );
  }

  const ownerChatId = process.env.TELEGRAM_CHAT_ID?.trim();
  const accountId = process.env.TELEGRAM_INSTAGRAM_ACCOUNT_ID?.trim();
  if (!ownerChatId || !accountId) {
    console.error(
      "[telegram-webhook] Missing TELEGRAM_CHAT_ID or TELEGRAM_INSTAGRAM_ACCOUNT_ID"
    );
    return NextResponse.json(
      { ok: false, error: "Webhook not configured" },
      { status: 500, headers: NO_STORE }
    );
  }

  const update = (await request.json().catch(() => null)) as TelegramUpdate | null;
  const chatId = update?.message?.chat?.id;
  const text = update?.message?.text?.trim() ?? "";

  // Strictly ignore messages from any chat other than the verified owner.
  if (chatId === undefined || String(chatId) !== ownerChatId || !text) {
    return NextResponse.json({ ok: true, ignored: true }, { headers: NO_STORE });
  }

  const command = parseTelegramCommand(text);
  if (command.type === "ignore") {
    return NextResponse.json({ ok: true, ignored: true }, { headers: NO_STORE });
  }

  try {
    if (command.type === "status") {
      const queue = await getTelegramQueue(accountId);
      const pending = queue.filter((e) => e.status === "pending");
      const recentLive = queue
        .filter((e) => e.status === "activated")
        .slice(-5);

      const lines: string[] = [];
      if (pending.length) {
        lines.push("Pending reels ready to activate:");
        for (const p of pending) {
          const labels = p.items.map((i) => i.label).join(" + ");
          lines.push(`• ${p.reelId} (${labels})`);
        }
      } else {
        lines.push("No pending reels in queue.");
      }

      if (recentLive.length) {
        lines.push("", "Recent LIVE campaigns:");
        for (const r of recentLive) {
          lines.push(`• ${r.reelId}: ${r.campaignUrl ?? r.campaignId}`);
        }
      }

      await sendTelegramReply(ownerChatId, lines.join("\n"));
      return NextResponse.json({ ok: true, status: "sent" }, { headers: NO_STORE });
    }

    const result = await activateLatestReelCampaign({
      instagramAccountId: accountId,
      reelId: command.reelId,
    });

    if (result.status === "activated") {
      const btnSummary = result.trackedLinks.map((l) => l.label).join(" + ");
      const lines = [
        `Campaign done! ${result.reelId} is LIVE on @${result.accountUsername} (3-step Follow Gate active).`,
        `Buttons: ${btnSummary}`,
      ];
      if (result.postUrl) lines.push(`Reel: ${result.postUrl}`);
      lines.push(`OpenInstaDM: ${result.campaignUrl}`);
      await sendTelegramReply(ownerChatId, lines.join("\n"));
    } else if (result.status === "already_activated") {
      const lines = [
        `${result.reelId} is already LIVE on @${result.accountUsername} (no duplicate created).`,
      ];
      if (result.postUrl) lines.push(`Reel: ${result.postUrl}`);
      lines.push(`OpenInstaDM: ${result.campaignUrl}`);
      await sendTelegramReply(ownerChatId, lines.join("\n"));
    } else if (result.status === "no_unused_reel") {
      await sendTelegramReply(
        ownerChatId,
        `No new unused Reel found on @${result.accountUsername} yet for ${result.reelId}. Wait ~15s for Instagram to sync and reply "${result.reelId} done" again — I did NOT attach to any older reel.`
      );
    } else {
      await sendTelegramReply(ownerChatId, result.message);
    }

    return NextResponse.json(
      { ok: true, result: result.status },
      { headers: NO_STORE }
    );
  } catch (err) {
    console.error("[telegram-webhook] Activation error:", err);
    await sendTelegramReply(
      ownerChatId,
      `Failed to process ${
        command.type === "activate" ? (command.reelId ?? "next reel") : "status"
      } on OpenInstaDM: ${
        err instanceof Error ? err.message : "unexpected error"
      }`
    ).catch((replyErr) =>
      console.error("[telegram-webhook] Error reply failed:", replyErr)
    );
    // Always return 200 to Telegram once processed so it doesn't loop retries.
    return NextResponse.json(
      { ok: false, error: "activation_failed" },
      { headers: NO_STORE }
    );
  }
}
