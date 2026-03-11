/**
 * TonPlay Automation Server
 * Watches TON blockchain for incoming transactions and automatically:
 *   • Unlocks withdrawals (any deposit >= 1 TON)
 *   • Activates Basic Pass (5 TON)
 *   • Activates Gold Pass (15 TON)
 *   • Upgrades Basic to Gold (10 TON)
 *   • Notifies admin for withdrawal requests
 */

import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import fetch from "node-fetch";
import * as fs from "fs";
import { createServer } from "http";

// ─── CONFIG ──────────────────────────────────────────────────────────────────
const CONFIG = {
  YOUR_WALLET: "UQDx51qCUN_QsyPpwzYoUhPYlXcucLIjcjHetr2oYZVj7Zq6",
  TONCENTER_API: "https://toncenter.com/api/v2",
  TONCENTER_KEY: process.env.TONCENTER_KEY || "",
  TG_BOT_TOKEN: process.env.TG_BOT_TOKEN || "8681109703:AAEEPc3hw3iniKA7GH3uMk47l5ace__hxgU",
  TG_ADMIN_CHAT: process.env.TG_ADMIN_CHAT || "5222030484",
  POLL_INTERVAL_MS: 30_000,
  WITHDRAW_INTERVAL_MS: 60_000,
  FIREBASE_KEY_PATH: process.env.FIREBASE_KEY_PATH || "./serviceAccountKey.json",
};

// ─── FIREBASE ────────────────────────────────────────────────────────────────
let db;
function initFirebase() {
  let serviceAccount;
  if (process.env.FIREBASE_KEY_JSON) {
    serviceAccount = JSON.parse(process.env.FIREBASE_KEY_JSON);
    console.log("Firebase key loaded from environment (Railway)");
  } else if (fs.existsSync(CONFIG.FIREBASE_KEY_PATH)) {
    serviceAccount = JSON.parse(fs.readFileSync(CONFIG.FIREBASE_KEY_PATH, "utf8"));
    console.log("Firebase key loaded from local file");
  } else {
    console.error("Firebase key not found! Set FIREBASE_KEY_JSON env variable.");
    process.exit(1);
  }
  initializeApp({ credential: cert(serviceAccount) });
  db = getFirestore();
  console.log("✅  Firebase connected");
}

// ─── TELEGRAM ────────────────────────────────────────────────────────────────
async function tgSend(text) {
  try {
    await fetch(`https://api.telegram.org/bot${CONFIG.TG_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: CONFIG.TG_ADMIN_CHAT,
        text,
        parse_mode: "Markdown",
      }),
    });
  } catch (e) {
    console.warn("TG notify failed:", e.message);
  }
}

// ─── TON CENTER API ───────────────────────────────────────────────────────────
async function getTransactions(limit = 50) {
  const params = new URLSearchParams({
    address: CONFIG.YOUR_WALLET,
    limit: String(limit),
    archival: "false",
  });
  if (CONFIG.TONCENTER_KEY) params.append("api_key", CONFIG.TONCENTER_KEY);
  const res = await fetch(`${CONFIG.TONCENTER_API}/getTransactions?${params}`);
  const data = await res.json();
  if (!data.ok) throw new Error("TonCenter error: " + JSON.stringify(data));
  return data.result || [];
}

function nanoToTon(nano) {
  return Number(nano) / 1e9;
}

function extractComment(tx) {
  try {
    const msg = tx.in_msg;
    if (!msg?.msg_data) return null;
    if (msg.msg_data["@type"] === "msg.dataText") {
      return Buffer.from(msg.msg_data.text, "base64").toString("utf8").trim();
    }
  } catch {}
  return null;
}

// ─── LAST PROCESSED TRACKER ──────────────────────────────────────────────────
async function getLastProcessedLt() {
  try {
    const snap = await db.doc("settings/automation").get();
    return snap.exists ? snap.data().lastLt || "0" : "0";
  } catch { return "0"; }
}

async function setLastProcessedLt(lt) {
  await db.doc("settings/automation").set({ lastLt: lt, updatedAt: Timestamp.now() }, { merge: true });
}

// ─── PROCESS ONE DEPOSIT ──────────────────────────────────────────────────────
async function processDeposit(tx) {
  const amount = nanoToTon(tx.in_msg?.value || 0);
  const senderAddr = tx.in_msg?.source || "";
  const comment = extractComment(tx) || "";
  const txHash = tx.transaction_id?.hash || "unknown";

  // Comment must be the user's Telegram ID
  const userId = comment.replace(/\D/g, "");
  if (!userId) {
    console.log(`  ⚠️  No user ID in comment for tx ${txHash.slice(0, 8)} (${amount} TON)`);
    return;
  }

  console.log(`\n💰 Deposit: ${amount} TON | User: ${userId} | From: ${senderAddr.slice(0, 20)}...`);

  const userRef = db.doc(`users/${userId}`);
  const userSnap = await userRef.get();

  if (!userSnap.exists) {
    console.log(`  ⚠️  User ${userId} not found in Firestore`);
    await tgSend(`⚠️ *Deposit from unknown user*\n\n💰 ${amount} TON\n🆔 Comment: \`${comment}\`\n📤 From: \`${senderAddr}\`\n\nUser not found in DB — check manually.`);
    return;
  }

  const user = userSnap.data();
  const userName = user.userName || "Unknown";
  const currentPass = user.battlePass || "none";

  // Always save sender address + unlock withdrawals for any deposit >= 1 TON
  const updates = { userTonAddress: senderAddr };
  let withdrawMsg = "";
  if (amount >= 1 && !user.withdrawUnlocked) {
    updates.withdrawUnlocked = true;
    updates.withdrawUnlockedAt = Timestamp.now();
    await markDepositNotificationsDone(userId, "withdraw_unlock");
    withdrawMsg = "\n🔓 Withdrawals unlocked!";
    console.log(`  🔓 Withdraw unlocked for @${userName}`);
  }

  // ── 5 TON → Basic Pass ───────────────────────────────────────────────────
  if (Math.abs(amount - 5) < 0.1) {
    if (currentPass === "basic" || currentPass === "gold") {
      console.log(`  ℹ️  Already has pass: ${currentPass}`);
      await userRef.set(updates, { merge: true });
      return;
    }
    updates.battlePass = "basic";
    updates.bpActivatedAt = Timestamp.now();
    await userRef.set(updates, { merge: true });
    await markDepositNotificationsDone(userId, "pass_basic");
    console.log(`  ✅ Basic Pass activated for @${userName}`);
    await tgSend(`🥈 *Basic Pass Auto-Activated!*\n\n👤 @${userName}\n🆔 \`${userId}\`\n💰 Sent: *5 TON*${withdrawMsg}\n\n✅ No action needed.`);
  }

  // ── 15 TON → Gold Pass ───────────────────────────────────────────────────
  else if (Math.abs(amount - 15) < 0.2) {
    if (currentPass === "gold") {
      console.log(`  ℹ️  Already has Gold pass`);
      await userRef.set(updates, { merge: true });
      return;
    }
    updates.battlePass = "gold";
    updates.bpActivatedAt = Timestamp.now();
    await userRef.set(updates, { merge: true });
    await markDepositNotificationsDone(userId, "pass_gold");
    console.log(`  ✅ Gold Pass activated for @${userName}`);
    await tgSend(`🥇 *Gold Pass Auto-Activated!*\n\n👤 @${userName}\n🆔 \`${userId}\`\n💰 Sent: *15 TON*${withdrawMsg}\n\n✅ No action needed.`);
  }

  // ── 10 TON → Upgrade Basic to Gold ──────────────────────────────────────
  else if (Math.abs(amount - 10) < 0.15 && currentPass === "basic") {
    updates.battlePass = "gold";
    updates.bpActivatedAt = Timestamp.now();
    await userRef.set(updates, { merge: true });
    await markDepositNotificationsDone(userId, "pass_gold");
    console.log(`  ✅ Upgraded to Gold for @${userName}`);
    await tgSend(`🥇 *Gold Pass Upgrade!*\n\n👤 @${userName}\n🆔 \`${userId}\`\n💰 Sent: *10 TON* (upgrade)${withdrawMsg}\n\n✅ No action needed.`);
  }

  // ── 1 TON → Unlock withdrawals only ─────────────────────────────────────
  else if (Math.abs(amount - 1) < 0.05) {
    await userRef.set(updates, { merge: true });
    console.log(`  ✅ Withdraw unlocked for @${userName}`);
    await tgSend(`🔓 *Withdrawals Unlocked!*\n\n👤 @${userName}\n🆔 \`${userId}\`\n💰 Sent: *1 TON*\n📤 From: \`${senderAddr}\`\n\n✅ No action needed.`);
  }

  // ── Any other amount → credit to balance ────────────────────────────────
  else {
    const newBalance = +((user.balance || 0) + amount).toFixed(7);
    updates.balance = newBalance;
    await userRef.set(updates, { merge: true });
    console.log(`  📥 ${amount} TON credited to @${userName}`);
    await tgSend(`📥 *Deposit Credited*\n\n👤 @${userName}\n🆔 \`${userId}\`\n💰 *+${amount} TON* added to balance${withdrawMsg}\n\nReview if needed.`);
  }
}

async function markDepositNotificationsDone(userId, type) {
  try {
    const q = db.collection("depositNotifications")
      .where("userId", "==", userId)
      .where("type", "==", type)
      .where("status", "==", "pending");
    const snaps = await q.get();
    for (const d of snaps.docs) {
      await d.ref.update({ status: "done", processedAt: Timestamp.now(), processedBy: "server" });
    }
  } catch (e) {
    console.warn("markDepositNotificationsDone error:", e.message);
  }
}

// ─── WITHDRAWAL PROCESSOR ────────────────────────────────────────────────────
async function processWithdrawRequests() {
  try {
    const q = db.collection("withdrawRequests").where("status", "==", "pending");
    const snaps = await q.get();
    if (snaps.empty) return;

    console.log(`\n💸 ${snaps.size} pending withdrawal(s)`);

    for (const docSnap of snaps.docs) {
      const req = docSnap.data();
      const { userId, userName, amount, tonAddress } = req;
      console.log(`  📢 Notifying admin: @${userName} wants ${amount} TON`);
      await tgSend(`💸 *Withdrawal Request*\n\n👤 @${userName}\n🆔 \`${userId}\`\n💰 *${typeof amount === "number" ? amount.toFixed(6) : amount} TON*\n📬 To: \`${tonAddress}\`\n\n⏰ ${new Date().toLocaleString()}\n\n👆 Send manually then mark done in Admin Panel.`);
      await docSnap.ref.update({ status: "notified", notifiedAt: Timestamp.now() });
    }
  } catch (e) {
    console.error("Withdraw processor error:", e.message);
  }
}

// ─── MAIN POLLING LOOP ────────────────────────────────────────────────────────
async function pollBlockchain() {
  try {
    const lastLt = await getLastProcessedLt();
    const txs = await getTransactions(50);

    const newTxs = txs.filter((tx) => {
      const lt = tx.transaction_id?.lt || "0";
      return BigInt(lt) > BigInt(lastLt) && Number(tx.in_msg?.value || 0) > 0;
    });

    if (newTxs.length === 0) {
      process.stdout.write(".");
      return;
    }

    console.log(`\n🔍 ${newTxs.length} new transaction(s)`);

    // Process oldest first
    newTxs.sort((a, b) => {
      const la = BigInt(a.transaction_id?.lt || "0");
      const lb = BigInt(b.transaction_id?.lt || "0");
      return la < lb ? -1 : la > lb ? 1 : 0;
    });

    for (const tx of newTxs) {
      await processDeposit(tx);
    }

    const latestLt = txs[0]?.transaction_id?.lt || lastLt;
    await setLastProcessedLt(latestLt);
  } catch (e) {
    console.error("\n❌ Poll error:", e.message);
  }
}

// ─── HEALTH CHECK (required by Railway/Fly.io) ───────────────────────────────
createServer((req, res) => {
  res.writeHead(200);
  res.end("TonPlay Automation Server is running ✅");
}).listen(3000, () => console.log("🌐 Health check server on port 3000"));

// ─── START ────────────────────────────────────────────────────────────────────
async function main() {
  console.log("═══════════════════════════════════════════════");
  console.log("  TonPlay Automation Server  v1.0");
  console.log("═══════════════════════════════════════════════");

  initFirebase();

  await tgSend("🤖 *TonPlay Automation Server started!*\n\nWatching for deposits automatically.");

  console.log(`\n🔗 Watching: ${CONFIG.YOUR_WALLET}`);
  console.log(`⏱️  Polling every ${CONFIG.POLL_INTERVAL_MS / 1000}s`);

  await pollBlockchain();
  await processWithdrawRequests();

  setInterval(pollBlockchain, CONFIG.POLL_INTERVAL_MS);
  setInterval(processWithdrawRequests, CONFIG.WITHDRAW_INTERVAL_MS);
}

main().catch((e) => {
  console.error("Fatal error:", e);
  process.exit(1);
});
