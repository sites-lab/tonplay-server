/**
 * TonPlay Automation Server
 * ─────────────────────────────────────────────────────────────────
 * Watches the TON blockchain for incoming transactions on your wallet,
 * then automatically:
 *   • Unlocks withdrawals (1 TON deposits with Telegram ID comment)
 *   • Activates Battle Passes (5 TON = Basic, 15 TON = Gold)
 *   • Processes withdrawal requests from Firestore
 *   • Sends Telegram notifications for every action
 * ─────────────────────────────────────────────────────────────────
 * Requirements:  node >= 18   |   npm install
 * Usage:         node server.js
 */

import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import fetch from "node-fetch";
import * as fs from "fs";

// ─── CONFIG ─────────────────────────────────────────────────────────────────
const CONFIG = {
  // Your TON wallet that receives payments
  YOUR_WALLET: "UQDx51qCUN_QsyPpwzYoUhPYlXcucLIjcjHetr2oYZVj7Zq6",

  // TON Center API (free — get key at https://toncenter.com/api/v2/)
  TONCENTER_API: "https://toncenter.com/api/v2",
  TONCENTER_KEY: process.env.TONCENTER_KEY || "", // put in .env

  // Telegram Bot
  TG_BOT_TOKEN: process.env.TG_BOT_TOKEN || "8681109703:AAEEPc3hw3iniKA7GH3uMk47l5ace__hxgU",
  TG_ADMIN_CHAT: process.env.TG_ADMIN_CHAT || "5222030484",

  // How often to check blockchain (ms)
  POLL_INTERVAL_MS: 30_000,

  // How often to process pending withdrawal requests (ms)
  WITHDRAW_INTERVAL_MS: 60_000,

  // Path to your Firebase service account JSON key
  FIREBASE_KEY_PATH: process.env.FIREBASE_KEY_PATH || "./serviceAccountKey.json",

  // Your sender wallet mnemonic (for auto-sending withdrawals)
  // LEAVE EMPTY if you want to approve withdrawals manually
  SENDER_MNEMONIC: process.env.SENDER_MNEMONIC || "",
};

// ─── FIREBASE INIT ────────────────────────────────────────────────────────────
let db;
function initFirebase() {
  let serviceAccount;
  if (process.env.FIREBASE_KEY_JSON) {
    serviceAccount = JSON.parse(process.env.FIREBASE_KEY_JSON);
    console.log("Firebase key loaded from environment (Fly.io)");
  } else if (fs.existsSync(CONFIG.FIREBASE_KEY_PATH)) {
    serviceAccount = JSON.parse(fs.readFileSync(CONFIG.FIREBASE_KEY_PATH, "utf8"));
    console.log("Firebase key loaded from local file");
  } else {
    console.error("Firebase key not found! Set FIREBASE_KEY_JSON env variable or place serviceAccountKey.json here.");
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
    console.warn("⚠️  TG notify failed:", e.message);
  }
}

// ─── TON CENTER API ───────────────────────────────────────────────────────────
async function getTransactions(limit = 20, lt = null, hash = null) {
  const params = new URLSearchParams({
    address: CONFIG.YOUR_WALLET,
    limit: String(limit),
    archival: "false",
  });
  if (CONFIG.TONCENTER_KEY) params.append("api_key", CONFIG.TONCENTER_KEY);
  if (lt && hash) {
    params.append("lt", lt);
    params.append("hash", hash);
  }

  const url = `${CONFIG.TONCENTER_API}/getTransactions?${params}`;
  const res = await fetch(url);
  const data = await res.json();
  if (!data.ok) throw new Error("TonCenter error: " + JSON.stringify(data));
  return data.result || [];
}

// Parse nano-TON to TON
function nanoToTon(nano) {
  return Number(nano) / 1e9;
}

// Extract comment from a TON transaction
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

// ─── LAST-PROCESSED TRACKER ──────────────────────────────────────────────────
// Stored in Firestore settings/automation so it survives restarts
async function getLastProcessedLt() {
  const snap = await db.doc("settings/automation").get();
  return snap.exists ? snap.data().lastLt || "0" : "0";
}
async function setLastProcessedLt(lt) {
  await db.doc("settings/automation").set({ lastLt: lt, updatedAt: Timestamp.now() }, { merge: true });
}

// ─── CORE: PROCESS ONE DEPOSIT TX ────────────────────────────────────────────
async function processDeposit(tx) {
  const amount = nanoToTon(tx.in_msg?.value || 0);
  const senderAddr = tx.in_msg?.source || "";
  const comment = extractComment(tx) || "";
  const txHash = tx.transaction_id?.hash || tx.hash || "unknown";

  // Comment should be the user's Telegram ID
  const userId = comment.replace(/\D/g, ""); // strip non-digits
  if (!userId) {
    console.log(`  ⚠️  No user ID in comment for tx ${txHash.slice(0, 8)}… (${amount} TON)`);
    return;
  }

  console.log(`\n💰 Deposit: ${amount} TON | User: ${userId} | Sender: ${senderAddr.slice(0, 20)}…`);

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

  // ── CASE 1: 1 TON → unlock withdrawals ───────────────────────────────────
  if (Math.abs(amount - 1) < 0.01) {
    if (user.withdrawUnlocked) {
      console.log(`  ℹ️  User ${userId} already unlocked`);
      return;
    }
    await userRef.set({ withdrawUnlocked: true, withdrawUnlockedAt: Timestamp.now(), userTonAddress: senderAddr }, { merge: true });
    // Mark any pending unlock notifications as done
    await markDepositNotificationsDone(userId, "withdraw_unlock");
    console.log(`  ✅ Withdraw unlocked for @${userName} (${userId})`);
    await tgSend(`🔓 *Withdrawals Auto-Unlocked!*\n\n👤 @${userName}\n🆔 \`${userId}\`\n💰 Sent: *1 TON*\n📤 From: \`${senderAddr}\`\n\n✅ Done automatically — no action needed.`);
  }

  // ── CASE 2: 5 TON → Basic Battle Pass ────────────────────────────────────
  else if (Math.abs(amount - 5) < 0.1) {
    if (currentPass === "basic" || currentPass === "gold") {
      console.log(`  ℹ️  User ${userId} already has a pass: ${currentPass}`);
      return;
    }
    await userRef.set({ battlePass: "basic", bpActivatedAt: Timestamp.now(), userTonAddress: senderAddr }, { merge: true });
    await markDepositNotificationsDone(userId, "pass_basic");
    console.log(`  ✅ Basic Pass activated for @${userName}`);
    await tgSend(`🥈 *Basic Pass Auto-Activated!*\n\n👤 @${userName}\n🆔 \`${userId}\`\n💰 Sent: *5 TON*\n\n✅ Pass is now active — no action needed.`);
  }

  // ── CASE 3: 15 TON → Gold Battle Pass ────────────────────────────────────
  else if (Math.abs(amount - 15) < 0.2) {
    if (currentPass === "gold") {
      console.log(`  ℹ️  User ${userId} already has Gold pass`);
      return;
    }
    await userRef.set({ battlePass: "gold", bpActivatedAt: Timestamp.now(), userTonAddress: senderAddr }, { merge: true });
    await markDepositNotificationsDone(userId, "pass_gold");
    console.log(`  ✅ Gold Pass activated for @${userName}`);
    await tgSend(`🥇 *Gold Pass Auto-Activated!*\n\n👤 @${userName}\n🆔 \`${userId}\`\n💰 Sent: *15 TON*\n\n✅ Pass is now active — no action needed.`);
  }

  // ── CASE 4: 10 TON → Basic→Gold upgrade ──────────────────────────────────
  else if (Math.abs(amount - 10) < 0.15 && currentPass === "basic") {
    await userRef.set({ battlePass: "gold", bpActivatedAt: Timestamp.now(), userTonAddress: senderAddr }, { merge: true });
    await markDepositNotificationsDone(userId, "pass_gold");
    console.log(`  ✅ Upgraded to Gold Pass for @${userName}`);
    await tgSend(`🥇 *Gold Pass Upgrade Auto-Activated!*\n\n👤 @${userName}\n🆔 \`${userId}\`\n💰 Sent: *10 TON* (upgrade)\n\n✅ Done automatically.`);
  }

  // ── CASE 5: Any other amount → log it ────────────────────────────────────
  else {
    console.log(`  📥 Unrecognized amount ${amount} TON from user ${userId}`);
    // Still credit to their balance if > 0
    if (amount > 0) {
      const newBalance = +(( user.balance || 0) + amount).toFixed(7);
      await userRef.set({ balance: newBalance }, { merge: true });
      await tgSend(`📥 *Custom Deposit Credited*\n\n👤 @${userName}\n🆔 \`${userId}\`\n💰 *+${amount} TON* added to balance\n\nReview if needed.`);
    }
  }
}

async function markDepositNotificationsDone(userId, type) {
  const q = db.collection("depositNotifications")
    .where("userId", "==", userId)
    .where("type", "==", type)
    .where("status", "==", "pending");
  const snaps = await q.get();
  for (const d of snaps.docs) {
    await d.ref.update({ status: "done", processedAt: Timestamp.now(), processedBy: "server" });
  }
}

// ─── WITHDRAWAL PROCESSOR ────────────────────────────────────────────────────
async function processWithdrawRequests() {
  const q = db.collection("withdrawRequests").where("status", "==", "pending");
  const snaps = await q.get();
  if (snaps.empty) return;

  console.log(`\n💸 Found ${snaps.size} pending withdrawal request(s)`);

  for (const doc of snaps.docs) {
    const req = doc.data();
    const { userId, userName, amount, tonAddress } = req;

    if (CONFIG.SENDER_MNEMONIC) {
      // ── AUTO MODE: actually send TON on-chain ───────────────────────────
      // (Requires @ton/ton library — see SETUP.md for full auto-send setup)
      console.log(`  🚀 Auto-sending ${amount} TON to ${tonAddress}…`);
      try {
        const txHash = await sendTon(tonAddress, amount, `Withdrawal for ${userId}`);
        await doc.ref.update({ status: "sent", txHash, processedAt: Timestamp.now(), processedBy: "server-auto" });
        await tgSend(`✅ *Auto Withdrawal Sent!*\n\n👤 @${userName}\n🆔 \`${userId}\`\n💰 *${amount} TON*\n📬 To: \`${tonAddress}\`\n🔗 TX: \`${txHash}\``);
      } catch (e) {
        console.error(`  ❌ Auto-send failed: ${e.message}`);
        await tgSend(`❌ *Auto Withdrawal FAILED*\n\n👤 @${userName}\n💰 ${amount} TON\nError: ${e.message}\n\n⚠️ Send manually!`);
      }
    } else {
      // ── MANUAL REMINDER MODE: notify admin ─────────────────────────────
      console.log(`  📢 Notifying admin about withdrawal for @${userName}`);
      await tgSend(`💸 *Pending Withdrawal Reminder*\n\n👤 @${userName}\n🆔 \`${userId}\`\n💰 *${amount.toFixed ? amount.toFixed(6) : amount} TON*\n📬 To: \`${tonAddress}\`\n\n👆 Send manually and mark done in Admin Panel.`);
      // Mark as "notified" so we don't spam
      await doc.ref.update({ status: "notified", notifiedAt: Timestamp.now() });
    }
  }
}

// ─── OPTIONAL AUTO-SEND (uses @ton/ton) ─────────────────────────────────────
// Uncomment and install: npm install @ton/ton @ton/crypto
async function sendTon(toAddress, amountTon, comment = "") {
  // Lazy import so server still starts without the library
  const { TonClient, WalletContractV4, internal } = await import("@ton/ton");
  const { mnemonicToPrivateKey } = await import("@ton/crypto");

  const client = new TonClient({ endpoint: "https://toncenter.com/api/v2/jsonRPC", apiKey: CONFIG.TONCENTER_KEY });
  const keyPair = await mnemonicToPrivateKey(CONFIG.SENDER_MNEMONIC.split(" "));
  const wallet = WalletContractV4.create({ publicKey: keyPair.publicKey, workchain: 0 });
  const contract = client.open(wallet);
  const seqno = await contract.getSeqno();

  await contract.sendTransfer({
    secretKey: keyPair.secretKey,
    seqno,
    messages: [
      internal({
        to: toAddress,
        value: BigInt(Math.round(amountTon * 1e9)).toString(),
        body: comment,
        bounce: false,
      }),
    ],
  });

  return `seqno_${seqno}`;
}

// ─── MAIN POLLING LOOP ────────────────────────────────────────────────────────
async function pollBlockchain() {
  try {
    const lastLt = await getLastProcessedLt();
    const txs = await getTransactions(50);

    // Filter only new incoming transactions
    const newTxs = txs.filter((tx) => {
      const lt = tx.transaction_id?.lt || "0";
      return BigInt(lt) > BigInt(lastLt) && Number(tx.in_msg?.value || 0) > 0;
    });

    if (newTxs.length === 0) {
      process.stdout.write(".");
      return;
    }

    console.log(`\n🔍 Found ${newTxs.length} new transaction(s)`);

    // Process oldest first
    newTxs.sort((a, b) => {
      const la = BigInt(a.transaction_id?.lt || "0");
      const lb = BigInt(b.transaction_id?.lt || "0");
      return la < lb ? -1 : la > lb ? 1 : 0;
    });

    for (const tx of newTxs) {
      await processDeposit(tx);
    }

    // Save the latest LT so we don't re-process
    const latestLt = txs[0]?.transaction_id?.lt || lastLt;
    await setLastProcessedLt(latestLt);
  } catch (e) {
    console.error("\n❌ Poll error:", e.message);
  }
}

// ─── START ────────────────────────────────────────────────────────────────────
async function main() {
  console.log("═══════════════════════════════════════════════");
  console.log("  TonPlay Automation Server  v1.0");
  console.log("═══════════════════════════════════════════════");

  initFirebase();

  await tgSend("🤖 *TonPlay Automation Server started!*\n\nNow watching for deposits automatically.");

  console.log(`\n🔗 Watching wallet: ${CONFIG.YOUR_WALLET}`);
  console.log(`⏱️  Polling every ${CONFIG.POLL_INTERVAL_MS / 1000}s`);
  console.log(`💸 Withdraw check every ${CONFIG.WITHDRAW_INTERVAL_MS / 1000}s\n`);

  // Initial run
  await pollBlockchain();
  await processWithdrawRequests();

  // Set up recurring intervals
  setInterval(pollBlockchain, CONFIG.POLL_INTERVAL_MS);
  setInterval(processWithdrawRequests, CONFIG.WITHDRAW_INTERVAL_MS);
}

// ─── MINIMAL HTTP HEALTH CHECK (required by Fly.io) ──────────────────────────
// This tiny server just responds "OK" so Fly.io knows the app is alive.
// It does NOT affect any game logic.
import { createServer } from "http";
createServer((req, res) => {
  res.writeHead(200);
  res.end("TonPlay Automation Server is running ✅");
}).listen(3000, () => console.log("🌐 Health check server on port 3000"));

main().catch((e) => {
  console.error("Fatal error:", e);
  process.exit(1);
});